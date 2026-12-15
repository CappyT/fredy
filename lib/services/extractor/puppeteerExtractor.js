/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import path from 'node:path';
import { randomUUID } from 'crypto';
import puppeteer from 'puppeteer-core';
import { serve, download as resolveClearcoteBinary, engineSupportsSwitch, toProxySpec } from 'clearcote';
import { botDetected, debug } from './utils.js';
import { getPreLaunchConfig } from './botPrevention.js';
import { validateRemoteCdpUrl } from './remoteCdpUrl.js';
import { randomSessionId, readIproyalOptions, writeIproyalOptions } from '../proxy/iproyal.js';
import logger from '../logger.js';
import { trackPoi } from '../tracking/Tracker.js';
import { TRACKING_POIS } from '../../TRACKING_POIS.js';

/**
 * The proxy each browser was launched through: its url, its host and port, and the credentials its
 * pages have to send.
 *
 * Italy fork: the credentials never reach the engine. Clearcote's `serve()` would move them from the
 * proxy url to the engine's own `--proxy-auth` switch, which answers the proxy with the launch
 * password for every context, so a rotated password could not reach the proxy. The launch gets the
 * host and port only, and every page and context answers the proxy with `page.authenticate`, which
 * is how {@link newIsolatedPage} steers the exit node (see {@link rotatedExit}).
 *
 * @type {WeakMap<import('puppeteer-core').Browser, {url: string, server: string, auth: {username: string, password: string}|null}>}
 */
const proxyByBrowser = new WeakMap();

/**
 * Disk cache slots in use, one per running browser.
 *
 * The residential proxy is billed per byte, and a portal's scripts and stylesheets are the same on
 * every run. A persistent `--disk-cache-dir` keeps them across runs while the profile, and with it
 * the cookies, stays throwaway. Two Chromium processes must not share one cache directory, so each
 * running browser takes a slot of its own.
 *
 * @type {Set<number>}
 */
const cacheSlotsInUse = new Set();

/** @type {WeakMap<import('puppeteer-core').Browser, number>} */
const cacheSlotByBrowser = new WeakMap();

const CACHE_SIZE_BYTES = 200 * 1024 * 1024;

function takeCacheSlot() {
  let slot = 0;
  while (cacheSlotsInUse.has(slot)) slot++;
  cacheSlotsInUse.add(slot);
  return slot;
}

/** @param {import('puppeteer-core').Browser} browser */
function releaseCacheSlot(browser) {
  const slot = cacheSlotByBrowser.get(browser);
  if (slot == null) return;
  cacheSlotByBrowser.delete(browser);
  cacheSlotsInUse.delete(slot);
}

/**
 * Remember what a browser has to say to its proxy, for the contexts {@link newIsolatedPage} opens.
 *
 * @param {import('puppeteer-core').Browser} browser
 * @param {string|undefined} proxyUrl The proxy url the browser was launched with.
 * @returns {void}
 */
function rememberProxy(browser, proxyUrl) {
  if (!proxyUrl) return;
  try {
    const { server, username, password } = toProxySpec(proxyUrl);
    proxyByBrowser.set(browser, {
      url: proxyUrl,
      server,
      auth: username ? { username, password: password ?? '' } : null,
    });
  } catch {
    // An unusable proxy url is the launch's problem to report, not this one's.
  }
}

/**
 * The credentials that ask the proxy for an exit node it has not used yet.
 *
 * IPRoyal carries a sticky session in the password (`..._session-<id>_lifetime-5m`), and a session
 * id it has not seen starts a new session on a new exit node, so there is no lifetime to wait out.
 * A password with no session segment rotates on every request, so a fresh context already leaves
 * from a new address and the password stays as it is. Any other proxy, or none at all, cannot be
 * steered, which is why the answer says whether the address really changes.
 *
 * @param {import('puppeteer-core').Browser} browser
 * @returns {{auth: {username: string, password: string}|null, rotated: boolean}} the credentials to
 *   use instead of the remembered ones, and whether the exit node really changes
 */
function rotatedExit(browser) {
  const proxy = proxyByBrowser.get(browser);
  const options = proxy == null ? null : readIproyalOptions(proxy.url);
  if (options == null) return { auth: null, rotated: false };
  if (!options.sticky) return { auth: null, rotated: true };

  const { username, password } = new URL(writeIproyalOptions(proxy.url, { ...options, sessionId: randomSessionId() }));
  return {
    auth: { username: decodeURIComponent(username), password: decodeURIComponent(password) },
    rotated: true,
  };
}

/**
 * Open a page in a browser context of its own, able to talk to the proxy.
 *
 * A context of its own is what keeps one read from carrying another's cookies - a portal that
 * refuses one page can otherwise refuse every later one on the same context - and the
 * authentication is what {@link proxyByBrowser} exists for.
 *
 * The caller closes both, the page first.
 *
 * @param {import('puppeteer-core').Browser} browser The shared browser of the current job run.
 * @param {object} [options]
 * @param {boolean} [options.freshExit] Ask the proxy for an exit node it has not used yet, for a
 *   read that was refused because of the address it came from.
 * @param {{username: string, password: string}|null} [options.auth] Credentials an earlier call
 *   answered with, so this context leaves from the same address as that one did.
 * @returns {Promise<{page: import('puppeteer-core').Page, context: any,
 *   auth: {username: string, password: string}|null, exitRotated: boolean}>} the page and its
 *   context, the credentials they were authenticated with, and whether `freshExit` changed the exit.
 */
export async function newIsolatedPage(browser, { freshExit = false, auth = null } = {}) {
  const rotation = freshExit && auth == null ? rotatedExit(browser) : null;
  const credentials = auth ?? rotation?.auth ?? proxyByBrowser.get(browser)?.auth ?? null;

  // A local browser carries the proxy in its launch args. A remote CDP browser does not, so its
  // contexts name the proxy themselves.
  const proxy = proxyByBrowser.get(browser);
  const context = await browser.createBrowserContext(
    remoteBrowsers.has(browser) && proxy != null ? { proxyServer: proxy.server } : undefined,
  );
  const page = await context.newPage();
  if (credentials != null) await page.authenticate(credentials);
  return { page, context, auth: credentials, exitRotated: rotation?.rotated ?? false };
}

/**
 * The Clearcote server behind each browser {@link launchBrowser} connected to, so
 * {@link closeBrowser} can stop it. Keyed by the browser, so concurrent runs never share an entry.
 *
 * @type {WeakMap<import('puppeteer-core').Browser, import('clearcote').Server>}
 */
const clearcoteServers = new WeakMap();

/**
 * Isolated incognito context opened on a remote CDP browser (`browserCdpUrl`), keyed by the
 * browser handle so {@link closeBrowser} closes the context and disconnects without stopping the
 * remote browser process.
 *
 * @type {WeakMap<import('puppeteer-core').Browser, import('puppeteer-core').BrowserContext>}
 */
const remoteContexts = new WeakMap();

/** Remote CDP browser handles, retained across repeated {@link closeBrowser} calls so a second call never falls through to `browser.close()`. */
const remoteBrowsers = new WeakSet();

/** Connect timeout for `browserCdpUrl` so an offline remote host falls back quickly. */
const REMOTE_CDP_CONNECT_TIMEOUT_MS = 3_000;

/**
 * Launch the stealth Chromium (Clearcote's open build) and return a Puppeteer browser for it, or
 * connect to a configured remote CDP endpoint (`options.browserCdpUrl`) with automatic fallback to
 * local Clearcote when the remote browser is unreachable.
 *
 * Local Clearcote launches take their machine from {@link persona} (a fresh seed per launch, except
 * on Linux arm64) and apply locale, timezone and window size from {@link getPreLaunchConfig}. On the remote CDP path none of those launch
 * switches are sent because the remote browser process is already running: `createBrowserContext()`
 * isolates cookies and storage per run, but every job, the alive-checker and the price tracker share
 * the remote process's fixed fingerprint and persona. Start the remote browser with `de-DE` /
 * `Europe/Berlin` and expect one shared fingerprint across runs.
 *
 * Clearcote patches the fingerprint (canvas, WebGL, audio, WebRTC, navigator.*, automation signals)
 * in the browser's C++ source, so nothing is overridden over CDP here (setUserAgent,
 * setExtraHTTPHeaders, evaluateOnNewDocument): that would add detectable inconsistencies on top.
 *
 * @param {string} url - Initial URL (used to derive locale/timezone hints).
 * @param {object} [options]
 * @param {boolean} [options.puppeteerHeadless]
 * @param {number}  [options.puppeteerTimeout]
 * @param {string}  [options.proxyUrl]
 * @param {string}  [options.browserCdpUrl]
 * @param {string}  [options.timezone]
 * @param {string}  [options.acceptLanguage]
 * @param {object}  [options.viewport]
 * @returns {Promise<import('puppeteer-core').Browser>}
 */
export async function launchBrowser(url, options) {
  const proxyUrl = typeof options?.proxyUrl === 'string' ? options.proxyUrl.trim() : '';
  const remoteCdpUrl = typeof options?.browserCdpUrl === 'string' ? options.browserCdpUrl.trim() : '';
  if (remoteCdpUrl) {
    const browser = await tryConnectRemoteCdp(remoteCdpUrl, proxyUrl || undefined);
    if (browser) {
      rememberProxy(browser, proxyUrl || undefined);
      return browser;
    }
  }

  const preCfg = getPreLaunchConfig(url, options || {});
  const cacheSlot = takeCacheSlot();
  const headless = options?.puppeteerHeadless ?? true;

  // Docker requires --no-sandbox. --ignore-certificate-errors keeps the browser working behind
  // proxies or interceptors of the host environment whose CA it does not trust.
  const args = [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    '--ignore-certificate-errors',
    // Disables the zygote process model. Required in some container environments
    // (e.g. limited kernel namespaces) where the zygote cannot acquire the
    // locks it needs and exits with "Invalid file descriptor to ICU data received".
    '--no-zygote',
    // No listing is read from its pictures, and every byte through the proxy is billed.
    '--blink-settings=imagesEnabled=false',
    `--disk-cache-dir=${path.join(process.cwd(), 'db', 'browser-cache', String(cacheSlot))}`,
    `--disk-cache-size=${CACHE_SIZE_BYTES}`,
  ];

  let browser;
  try {
    browser = await launchClearcote(preCfg, args, headless, proxyUrl || undefined);
  } catch (error) {
    cacheSlotsInUse.delete(cacheSlot);
    throw error;
  }
  cacheSlotByBrowser.set(browser, cacheSlot);
  rememberProxy(browser, proxyUrl || undefined);
  return browser;
}

/**
 * Strip credentials, query tokens and fragment before logging a user-supplied URL.
 *
 * @param {string} raw
 * @returns {string}
 */
function redactUrl(raw) {
  try {
    const parsed = new URL(raw);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return '<invalid url>';
  }
}

/**
 * Redact any URLs (and credentials/query tokens) embedded inside an error message so secrets in
 * Puppeteer or WebSocket failures never reach console logs or the exported debug bundle.
 *
 * @param {unknown} error
 * @returns {string}
 */
function sanitizeErrorMessage(error) {
  const message = String(error instanceof Error ? error.message : (error?.message ?? error ?? 'unknown error'));
  return message
    .replace(/\b(?:https?|wss?):\/\/\S+/gi, (match) => {
      const trailing = match.match(/[:,.;]+$/)?.[0] ?? '';
      const candidate = trailing ? match.slice(0, -trailing.length) : match;
      return `${redactUrl(candidate)}${trailing}`;
    })
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^/\s]*@/gi, '<redacted url>@');
}

/**
 * Connect Puppeteer to a remote CDP endpoint with a bounded timeout, disconnecting cleanly if the
 * underlying connect resolves after timing out.
 *
 * @param {import('puppeteer-core').ConnectOptions} connectOptions
 * @param {number} [timeoutMs]
 * @returns {Promise<import('puppeteer-core').Browser>}
 */
function connectWithTimeout(connectOptions, timeoutMs = REMOTE_CDP_CONNECT_TIMEOUT_MS) {
  let timedOut = false;
  let timer;
  const pending = puppeteer.connect(connectOptions).then(
    (browser) => {
      if (!timedOut) return browser;
      browser.disconnect?.().catch(() => {});
      return null;
    },
    (error) => {
      if (timedOut) return null;
      throw error;
    },
  );
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error(`Timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
  });
  return Promise.race([pending, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Validate config and attempt to connect to a remote CDP browser. Returns `null` (after logging
 * why) so {@link launchBrowser} can fall back to local Clearcote.
 *
 * Config problems (invalid URL, credentials on `http(s)://`, SOCKS5 proxy with login) are checked
 * before opening any network connection and logged as configuration issues rather than outages.
 *
 * @param {string} cdpUrl
 * @param {string} [proxyUrl]
 * @returns {Promise<import('puppeteer-core').Browser | null>}
 */
async function tryConnectRemoteCdp(cdpUrl, proxyUrl) {
  const urlError = validateRemoteCdpUrl(cdpUrl);
  if (urlError) {
    logger.warn(`Ignoring invalid remote browser URL: ${urlError} Falling back to Clearcote.`);
    return null;
  }

  const proxySpec = proxyUrl ? toProxySpec(proxyUrl) : null;
  if (proxySpec && /^socks/i.test(proxySpec.server) && (proxySpec.username || proxySpec.password)) {
    logger.warn(
      'Remote CDP browser cannot log in to a SOCKS5 proxy (use an HTTP proxy, or a SOCKS5 proxy without credentials); falling back to Clearcote.',
    );
    return null;
  }

  try {
    return await connectRemoteCdp(cdpUrl, proxySpec);
  } catch (error) {
    logger.warn(
      `Remote CDP browser at ${redactUrl(cdpUrl)} unavailable (${sanitizeErrorMessage(error)}); falling back to Clearcote.`,
    );
    return null;
  }
}

/**
 * Connect to a validated remote CDP browser and give this run its own isolated BrowserContext so
 * concurrent Fredy jobs do not share cookies or close the shared remote browser.
 *
 * Note: `createBrowserContext()` separates cookies and site storage, not the browser process's
 * fingerprint, locale, timezone or window size. All runs share the remote browser's persona.
 *
 * @param {string} cdpUrl Validated HTTP(S) or WS(S) CDP endpoint
 * @param {ReturnType<typeof toProxySpec> | null} proxySpec
 * @returns {Promise<import('puppeteer-core').Browser>}
 */
async function connectRemoteCdp(cdpUrl, proxySpec) {
  const connectOptions = /^wss?:\/\//i.test(cdpUrl)
    ? { browserWSEndpoint: cdpUrl, defaultViewport: null }
    : { browserURL: cdpUrl, defaultViewport: null };
  const browser = await connectWithTimeout(connectOptions);
  let context = null;
  try {
    context = await browser.createBrowserContext(proxySpec ? { proxyServer: proxySpec.server } : undefined);
    browser.newPage = () => context.newPage();
    if (proxySpec && (proxySpec.username || proxySpec.password)) {
      answerProxyLoginOnEveryPage(browser, { username: proxySpec.username || '', password: proxySpec.password || '' });
    }
    remoteContexts.set(browser, context);
    remoteBrowsers.add(browser);
    logger.info(`Connected to remote CDP browser at ${redactUrl(cdpUrl)}.`);
    return browser;
  } catch (error) {
    await context?.close?.().catch(() => {});
    await browser.disconnect?.().catch(() => {});
    throw error;
  }
}

/**
 * Engine label for log lines so {@link execute} names whichever browser actually ran.
 *
 * @param {import('puppeteer-core').Browser | null | undefined} browser
 * @returns {'remote CDP browser' | 'Clearcote'}
 */
function browserEngineLabel(browser) {
  return browser && remoteBrowsers.has(browser) ? 'remote CDP browser' : 'Clearcote';
}

/**
 * Start Clearcote's open build as a CDP endpoint and connect Puppeteer to it.
 *
 * `serve()` starts the binary itself rather than through Puppeteer, so `--enable-automation` never
 * reaches the command line, and it adds the persona switches the SDK keeps coherent with each
 * other. Without a licence key the SDK contacts none of Clearcote's services.
 *
 * @param {ReturnType<typeof getPreLaunchConfig>} preCfg
 * @param {string[]} args
 * @param {boolean} headless
 * @param {string} [proxyUrl]
 * @returns {Promise<import('puppeteer-core').Browser>}
 */
async function launchClearcote(preCfg, args, headless, proxyUrl) {
  // Italy fork: an HTTP(S) login never goes to the engine. The launch gets the proxy as host and port,
  // and every page answers the login itself, so the credentials newIsolatedPage rotates are the ones
  // the proxy sees. A SOCKS5 login stays with upstream's rule: the engine takes it, or the launch
  // fails here instead of on every request.
  const { server: proxyServer = '', username = '', password = '' } = proxyUrl ? toProxySpec(proxyUrl) : {};
  const socksLogin = /^socks/i.test(proxyServer) && (username || password);
  const httpLogin = username || password ? { username, password } : null;
  const proxyLogin = socksLogin ? await proxyLoginLeftToPuppeteer(proxyUrl) : httpLogin;
  const server = await serve({
    ...persona(),
    acceptLanguage: preCfg.acceptLanguage,
    timezone: preCfg.timezone,
    // Fredy sets language and timezone itself. Left on, the SDK looks up the public IP with a
    // third-party service on every launch to derive them.
    geoip: false,
    headless,
    windowSize: { width: preCfg.viewport.width, height: preCfg.viewport.height },
    args,
    // Clearcote takes the proxy as an object. A plain string is dropped without a warning, and the
    // browser then connects directly. serve() moves credentials in the URL to the engine's own
    // switches, which not every engine has (see proxyLoginLeftToPuppeteer()). The url keeps its
    // credentials only for a SOCKS5 login, see above.
    ...(proxyUrl ? { proxy: { server: socksLogin ? proxyUrl : proxyServer } } : {}),
    // Otherwise every launch prints the endpoint and the SDK's usage notes. index.js already
    // fetched the binary at startup, which is where its download progress belongs.
    quiet: true,
  });

  try {
    // viewport null: pages take the window's size, which serve() fitted to the persona's screen.
    const browser = await puppeteer.connect({ browserURL: server.cdpUrl, defaultViewport: null });
    if (proxyLogin) answerProxyLoginOnEveryPage(browser, proxyLogin);
    clearcoteServers.set(browser, server);
    return browser;
  } catch (error) {
    await server.close().catch(() => {});
    throw error;
  }
}

/**
 * The machine the browser presents: the persona part of the options for `serve()`.
 *
 * Everywhere but Linux arm64 that is a new machine per launch, from a fresh seed. Without one every
 * Fredy installation would present the very same machine. On a Linux host it is an honest Linux
 * persona, never a Windows one: a Linux box (Docker above all) has none of the fonts every Windows
 * install carries (Segoe UI, Calibri, Consolas), and we cannot ship them. DataDome sees through that
 * mismatch: immowelt challenged the warm-up and answered every search with 403, while the same
 * container posing as Linux got through.
 *
 * On Linux arm64 the browser runs without a persona (`'off'`, the SDK's pass-through) and presents
 * the machine as it is. For every seeded launch the SDK adds `--fingerprint-platform`, and its Linux
 * persona is an x86 machine. On an ARM CPU the float math gives that away (the sign bit of a NaN,
 * for one), and DataDome refused it on immowelt and SeLoger every time. Pass-through got
 * through on both from the same host and IP (issue 552). The price: every run of an installation is
 * the same device, instead of a new one per launch.
 *
 * @param {NodeJS.Platform} [platform] defaults to `process.platform`
 * @param {string} [arch] defaults to `process.arch`
 * @returns {{fingerprint: string, platform?: 'linux'}}
 */
function persona(platform = process.platform, arch = process.arch) {
  if (platform === 'linux' && arch === 'arm64') return { fingerprint: 'off' };
  return { fingerprint: randomUUID(), ...(platform === 'linux' ? { platform: 'linux' } : {}) };
}

/**
 * The proxy login Puppeteer has to answer, for an engine that cannot log in to the proxy itself.
 *
 * serve() takes the credentials out of the proxy URL and hands them to the engine: `--proxy-auth`
 * for an HTTP(S) proxy, `--socks5-credentials` for SOCKS5. The open build for Linux and Windows
 * (v0.1.0-pre.25) has both, the macOS build (v0.1.0-pre.24) neither. There serve() drops the
 * credentials without a warning, and every request fails with ERR_INVALID_AUTH_CREDENTIALS. An
 * HTTP(S) proxy can still be answered from Puppeteer. Chromium cannot log in to a SOCKS5 proxy at
 * all, so that one is refused with a reason.
 *
 * @param {string} proxyUrl
 * @returns {Promise<{username: string, password: string} | null>} null when there is nothing to answer
 */
async function proxyLoginLeftToPuppeteer(proxyUrl) {
  const { server, username = '', password = '' } = toProxySpec(proxyUrl);
  if (!username && !password) return null;

  const socks = /^socks/i.test(server);
  // The binary serve() is about to start. index.js put it in the cache at startup, so
  // this only looks it up.
  const binary = await resolveClearcoteBinary({ quiet: true });
  if (engineSupportsSwitch(binary, socks ? 'socks5-credentials' : 'proxy-auth')) return null;
  if (socks) {
    throw new Error(
      'The browser engine on this platform cannot log in to a SOCKS5 proxy. Use an HTTP proxy, or a SOCKS5 proxy without username and password.',
    );
  }
  return { username, password };
}

/**
 * Let every page of this browser answer the proxy's login challenge. Each page Fredy opens comes from
 * browser.newPage(). page.authenticate() switches on request interception for its page, which is why
 * this is only done where the engine leaves no other way.
 *
 * @param {import('puppeteer-core').Browser} browser
 * @param {{username: string, password: string}} login
 */
function answerProxyLoginOnEveryPage(browser, login) {
  const newPage = browser.newPage.bind(browser);
  browser.newPage = async (...args) => {
    const page = await newPage(...args);
    await page.authenticate(login);
    return page;
  };
}

/**
 * Close a browser instance returned by {@link launchBrowser}.
 *
 * The browser is only connected to, so Puppeteer holds no process for it. The Clearcote server
 * behind it owns the process and stops it. `browser.close()` on its own is not enough: when the CDP
 * connection is already gone (renderer crash, OOM kill, a provider page that took the tab down) it
 * rejects and would leave the process behind, so the server is stopped either way.
 *
 * @param {import('puppeteer-core').Browser | null} browser
 * @returns {Promise<void>}
 */
export async function closeBrowser(browser) {
  if (!browser) return;
  if (remoteBrowsers.has(browser)) {
    const context = remoteContexts.get(browser);
    remoteContexts.delete(browser);
    if (context != null) {
      try {
        await context.close();
      } catch {
        // ignore - the remote browser may have dropped the connection already
      }
    }
    try {
      await browser.disconnect();
    } catch {
      // ignore - already disconnected
    }
    return;
  }
  const server = clearcoteServers.get(browser);
  if (server == null) return;
  clearcoteServers.delete(browser);
  try {
    await browser.close();
  } catch {
    // ignore - the server below stops the process either way
  }
  try {
    // Waits for the browser to exit (SIGTERM, then SIGKILL after 10 s) and removes the
    // temporary profile serve() created.
    await server.close();
  } catch {
    // ignore - nothing left to stop
  }
  // Freed only after the process is gone: the cache directory is Chromium's until then.
  releaseCacheSlot(browser);
}

/**
 * Open a page in a (possibly reused) browser, navigate to `url`, and return the HTML source.
 * Returns `null` when a bot-detection page is encountered or on timeout.
 *
 * @param {string} url
 * @param {string | null} waitForSelector
 * @param {object} [options]
 * @returns {Promise<string | null>}
 */
export default async function execute(url, waitForSelector, options) {
  let browser = options?.browser;
  let isExternalBrowser = !!browser;
  let page;
  let result;
  try {
    if (!isExternalBrowser) {
      browser = await launchBrowser(url, options);
    }

    debug(`Sending request to ${url} using ${browserEngineLabel(browser)}.`);

    page = await browser.newPage();

    if (Array.isArray(options?.cookies) && options.cookies.length > 0) {
      await page.setCookie(...options.cookies);
    }

    // Warm-up navigation: visit a trusted page first so the site sees an
    // established session before the actual target URL. Silently ignored on
    // failure so it never blocks the main request.
    if (options?.preNavigateUrl) {
      try {
        await page.goto(options.preNavigateUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        await new Promise((r) => setTimeout(r, 1500 + Math.random() * 2000));
      } catch {
        // ignore
      }
    }

    const response = await page.goto(url, {
      waitUntil: options?.waitUntil || 'domcontentloaded',
      timeout: options?.puppeteerTimeout || 60000,
    });

    // Optional second idle wait: useful for React SPAs that trigger API calls
    // after domcontentloaded. Times out silently so we use whatever is rendered.
    if (options?.waitForNetworkIdle) {
      try {
        await page.waitForNetworkIdle({ timeout: options?.waitForNetworkIdleTimeout ?? 60_000 });
      } catch {
        // ignore - we proceed with whatever the DOM contains at this point
      }
    }

    let pageSource;
    if (waitForSelector != null) {
      const selectorTimeout = options?.puppeteerSelectorTimeout ?? options?.puppeteerTimeout ?? 30_000;
      await page.waitForSelector(waitForSelector, { timeout: selectorTimeout });
      pageSource = await page.evaluate((selector) => {
        const el = document.querySelector(selector);
        return el ? el.innerHTML : '';
      }, waitForSelector);
    } else {
      pageSource = await page.content();
    }

    const statusCode = response?.status?.() ?? 200;

    if (botDetected(pageSource, statusCode)) {
      logger.warn('We have been detected as a bot :-/ Tried url: => ', url);

      if (options != null && options.name != null) {
        await trackPoi(TRACKING_POIS.DETECTED_AS_BOT + '_' + options.name);
      } else {
        await trackPoi(TRACKING_POIS.DETECTED_AS_BOT);
      }

      result = null;
    } else {
      result = pageSource || (await page.content());
    }
  } catch (error) {
    const engine = browserEngineLabel(browser);
    if (error?.name?.includes('Timeout')) {
      logger.debug(`Error executing with ${engine}`, error);
    } else {
      logger.warn(`Error executing with ${engine}`, error);
    }
    result = null;
  } finally {
    try {
      if (page) {
        await page.close();
      }
    } catch {
      // ignore
    }
    if (browser != null && !isExternalBrowser) {
      await closeBrowser(browser);
    }
  }
  return result;
}
