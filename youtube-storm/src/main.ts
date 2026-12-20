import { app, BrowserWindow, Tray, Menu, ipcMain, globalShortcut, shell, session, screen, nativeImage, dialog, protocol } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import { execFile } from 'child_process';
import { ThemeEngine } from './themeEngine';

// ---------------------------------------------------------------------------
// AMD RDNA 3 acceleration flags — must be appended BEFORE app is ready.
// ---------------------------------------------------------------------------
app.commandLine.appendSwitch('use-angle', 'd3d11');
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('enable-zero-copy');
app.commandLine.appendSwitch('ignore-gpu-blocklist');
// Google refuses sign-in in "automated" browsers. navigator.webdriver is set by
// the AutomationControlled Blink feature, so disabling it up front removes the
// tell before any page script runs.
app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');
// Windows reports our window as occluded whenever another window covers it, and
// Chromium then throttles painting to ~1 fps — which reads as a stutter the
// moment you alt-tab back. Skip that bookkeeping.
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

// ---------------------------------------------------------------------------
// local-video:// — serves the user's background clips to the page.
//
// A file:/// URL can never work here: the app's window is an https:// document,
// and Chromium refuses to let an https page load local files (the <video>
// element just reports MEDIA_ERR_SRC_NOT_SUPPORTED). A custom scheme registered
// as standard + secure + bypassCSP is treated like any other trustworthy origin,
// so <video src="local-video:///clip.mp4"> plays and survives YouTube's CSP.
// ---------------------------------------------------------------------------
// Official product name: drives app.getName(), the tray label and the userData
// folder (%APPDATA%\V), which is where backgrounds/ and themes/ live.
app.setName('V');

// One-time rename migration: older installs keep their clips, themes and
// settings in %APPDATA%\V audio. Move that folder once so nothing is
// orphaned; if anything fails, the app simply keeps using what exists.
{
  const oldDir = path.join(app.getPath('appData'), 'V audio');
  const newDir = path.join(app.getPath('appData'), 'V');
  try {
    if (fs.existsSync(oldDir) && !fs.existsSync(newDir)) {
      fs.renameSync(oldDir, newDir);
      console.log('[v-audio] migrated userData folder: "V audio" -> "V"');
    }
  } catch (e) {
    console.log('[v-audio] userData migration skipped:', (e as Error).message);
  }
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'local-video',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      bypassCSP: true,
      corsEnabled: true,
    },
  },
]);

const USER_DATA = app.getPath('userData');
const BACKGROUNDS_DIR = path.join(USER_DATA, 'backgrounds');
const THEMES_DIR = path.join(USER_DATA, 'themes');

// ---------------------------------------------------------------------------
// Portability. Nothing in the app may assume a particular user profile:
//  * everything the user owns (clips, themes, settings) lives in userData,
//  * everything we ship lives next to the executable and is resolved through
//    app.isPackaged — inside an asar build electron-builder copies those folders
//    to resources/, in a checkout they sit next to src/.
// ---------------------------------------------------------------------------
const RESOURCE_ROOT = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..');
const STARTER_BACKGROUNDS = path.join(RESOURCE_ROOT, 'starter', 'backgrounds');
const STARTER_THEMES = path.join(RESOURCE_ROOT, 'starter', 'themes');
const IMPORTER_SCRIPT = path.join(RESOURCE_ROOT, 'scripts', 'import-login.js');

// App settings are ours, not the page's: a file in userData survives a cleared
// web storage, and keeps the app free of a storage dependency (electron-store).
const SETTINGS_FILE = path.join(USER_DATA, 'v-audio-settings.json');

interface AppSettings {
  /** First-run welcome card already dismissed. */
  hasSeenWelcome?: boolean;
  /** Decode the looping clip, or stay on the cheap static frame. */
  videoMode?: boolean;
  /** Clip the backdrop should open with. */
  defaultClip?: string;
  /** Theme name the user picked. */
  theme?: string;
  /** Backdrop loop speed multiplier (0.25–2); 1 is normal speed. */
  bgRate?: number;
  /** Override where the Wireless Hub's pc_host.py lives (packaged builds ship it). */
  wirelessHostDir?: string;
}

let settings: AppSettings = {};

function loadSettings(): void {
  try {
    // Strip a leading BOM: Notepad and Windows PowerShell write one, and
    // JSON.parse rejects it — which would silently reset every preference
    // to defaults and re-show the first-run welcome card.
    const raw = fs.readFileSync(SETTINGS_FILE, 'utf8').replace(/^\uFEFF/, '');
    settings = JSON.parse(raw) as AppSettings;
  } catch {
    settings = {};
  }
}

function saveSettings(): void {
  try {
    fs.mkdirSync(USER_DATA, { recursive: true });
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2), 'utf8');
  } catch (e) {
    console.log('[v-audio] settings not saved:', (e as Error).message);
  }
}

function patchSettings(patch: AppSettings): AppSettings {
  settings = { ...settings, ...patch };
  saveSettings();
  return settings;
}

// Expanded app mode is our own glass player; the compact widget stays 520x210.
const FULL_SIZE = { width: 1500, height: 1000 };
const WIDGET_SIZE = { width: 520, height: 210 };

// YouTube Music is the *engine*: it owns playback, the signed-in library and
// search. The renderer hides it (display:none) and paints our own UI over the
// looping clips, so nothing browser-like is ever shown. See 'storm:login-mode'
// for the one case where the page is revealed — signing in.
const ENGINE_URL = 'https://music.youtube.com';
const SIGNIN_URL = 'https://music.youtube.com/signin?next=%2F';
const START_URL = ENGINE_URL;

// ---------------------------------------------------------------------------
// Chrome identity. Google's sign-in endpoint rejects requests whose User-Agent
// says Chrome while the Sec-CH-UA client hints (and navigator.userAgentData)
// say Chromium/Electron. Everything below makes all three agree on a genuine
// Windows Chrome 131.
// ---------------------------------------------------------------------------
const CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CHROME_BRANDS = '"Not(A:Brand";v="99", "Google Chrome";v="131", "Chromium";v="131"';

const GOOGLE_URL_FILTER = [
  '*://google.com/*',
  '*://*.google.com/*',
  '*://youtube.com/*',
  '*://*.youtube.com/*',
  '*://*.ytimg.com/*',
  '*://*.gstatic.com/*',
  '*://*.googleusercontent.com/*',
];

function isGoogleOrYouTubeUrl(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return (
      host === 'google.com' ||
      host.endsWith('.google.com') ||
      host === 'youtube.com' ||
      host.endsWith('.youtube.com')
    );
  } catch {
    return false;
  }
}

// Chromium hands us header names in its own casing ('User-Agent' vs
// 'sec-ch-ua'), so replace case-insensitively — otherwise we append a second,
// contradictory header.
function setHeader(h: Record<string, string>, name: string, value: string): void {
  for (const key of Object.keys(h)) {
    if (key.toLowerCase() === name.toLowerCase()) delete h[key];
  }
  h[name] = value;
}

// Session-wide: covers the main window and every OAuth popup it spawns.
function applyChromeIdentityToSession(): void {
  const ses = session.defaultSession;
  ses.setUserAgent(CHROME_UA);

  ses.webRequest.onBeforeSendHeaders({ urls: GOOGLE_URL_FILTER }, (details, callback) => {
    const h = details.requestHeaders;
    setHeader(h, 'User-Agent', CHROME_UA);
    setHeader(h, 'Sec-CH-UA', CHROME_BRANDS);
    setHeader(h, 'Sec-CH-UA-Mobile', '?0');
    setHeader(h, 'Sec-CH-UA-Platform', '"Windows"');
    // Electron-specific marker Google's anti-abuse hooks look for.
    delete h['X-Electron-Version'];
    callback({ cancel: false, requestHeaders: h });
  });
}

// Page-side counterpart: sign-in JS reads navigator.userAgentData directly,
// which header rewriting cannot touch.
const IDENTITY_PATCH = `(() => {
  try {
    const brands = [
      { brand: 'Not(A:Brand', version: '99' },
      { brand: 'Google Chrome', version: '131' },
      { brand: 'Chromium', version: '131' }
    ];
    const fvl = brands.map((b) => ({ brand: b.brand, version: b.version + '.0.0.0' }));
    const uad = {
      brands,
      fullVersionList: fvl,
      mobile: false,
      platform: 'Windows',
      platformVersion: '15.0.0',
      getHighEntropyValues: () => Promise.resolve({
        architecture: 'x86',
        model: '',
        platform: 'Windows',
        platformVersion: '15.0.0',
        uaFullVersion: '131.0.0.0',
        bitness: '64',
        fullVersionList: fvl
      })
    };
    Object.defineProperty(window.navigator, 'userAgentData', {
      configurable: true,
      value: uad
    });
  } catch (e) { /* page may lock this down; ignore */ }
})();`;

// dom-ready fires before the page's own load handlers, so the patch lands
// early enough for the sign-in flow to see it.
function applyChromeIdentityToWebContents(wc: Electron.WebContents): void {
  wc.setUserAgent(CHROME_UA);
  wc.on('dom-ready', () => {
    void wc.executeJavaScript(IDENTITY_PATCH).catch(() => undefined);
  });
}

let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let themes: ThemeEngine | null = null;
let widgetMode = false;

// ---------------------------------------------------------------------------
// Single instance — "V" owns the system audio capture device, registers the
// Control+Shift+W global shortcut and can start the pc_host wireless hub on
// fixed ports (dashboard 8765, control 9100). A second copy would fight the
// first over all of these, so only one instance may run: a later launch asks
// the running one to surface its window and then exits quietly.
// ---------------------------------------------------------------------------
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    } else {
      // The window had been sunk to the tray; bring it back.
      createWindow();
    }
  });
}

// 1x1 transparent PNG so the tray icon is never empty on Windows.
const TRAY_ICON =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function ensureDirs(): void {
  fs.mkdirSync(BACKGROUNDS_DIR, { recursive: true });
  fs.mkdirSync(THEMES_DIR, { recursive: true });
  // Default theme seeding is handled by ThemeEngine itself.
}

/**
 * First-run seeding: a brand-new install gets the full experience instead of an
 * empty folder. Files are copied into userData (never read from the read-only
 * install folder as the working copy), so the user can delete or replace them,
 * and an existing folder is left exactly as the user left it.
 */
function seedStarterAssets(): { backgrounds: number; themes: number } {
  const seeded = { backgrounds: 0, themes: 0 };
  const jobs: Array<[string, string, keyof typeof seeded]> = [
    [STARTER_BACKGROUNDS, BACKGROUNDS_DIR, 'backgrounds'],
    [STARTER_THEMES, THEMES_DIR, 'themes'],
  ];
  for (const [from, to, key] of jobs) {
    let files: string[] = [];
    try {
      files = fs.readdirSync(from);
    } catch {
      continue; // starter folder not shipped in this build
    }
    fs.mkdirSync(to, { recursive: true });
    const existing = new Set(fs.readdirSync(to).map((f) => f.toLowerCase()));
    // Only an empty folder gets the starter set. Once a person has put anything
    // in there, that folder is theirs and we never overwrite or pad it out.
    if (existing.size > 0) continue;
    for (const f of files) {
      try {
        fs.copyFileSync(path.join(from, f), path.join(to, f));
        seeded[key]++;
      } catch (e) {
        console.log(`[v-audio] could not seed ${f}:`, (e as Error).message);
      }
    }
  }
  if (seeded.backgrounds || seeded.themes) {
    console.log(
      `[v-audio] first-run assets seeded: ${seeded.backgrounds} background file(s), ${seeded.themes} theme(s)`
    );
  }
  return seeded;
}

// Clips may live in the writable userData folder or be shipped next to the app.
const BACKGROUND_ROOTS = [
  BACKGROUNDS_DIR,
  path.join(app.getAppPath(), 'backgrounds'),
  STARTER_BACKGROUNDS,
];

function listVideos(): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const root of BACKGROUND_ROOTS) {
    if (!fs.existsSync(root)) continue;
    for (const f of fs.readdirSync(root)) {
      if (!/\.(mp4|webm|ogg|mov)$/i.test(f)) continue;
      const key = f.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(f);
    }
  }
  return out.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

// Resolves a clip name to a real file inside one of the background roots.
// path.basename() kills any traversal attempt ("../../etc/passwd").
function resolveBackground(name: string): string | null {
  if (!name) return null;
  const base = path.basename(name);
  const lower = base.toLowerCase();
  for (const root of BACKGROUND_ROOTS) {
    const direct = path.join(root, base);
    if (fs.existsSync(direct)) return direct;
    try {
      const hit = fs.readdirSync(root).find((f) => f.toLowerCase() === lower);
      if (hit) return path.join(root, hit);
    } catch {
      /* root missing — ignore */
    }
  }
  return null;
}

function videoUrl(name: string): string | null {
  const file = resolveBackground(name);
  if (!file) return null;
  return 'local-video:///' + encodeURIComponent(path.basename(file));
}

// The same scheme carries the poster stills, so the static backdrop and the
// looping clip come from one place.
const MEDIA_MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.ogg': 'video/ogg',
  '.mov': 'video/quicktime',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

/**
 * Poster still for a clip: "aurora.mp4" is paired with "aurora.jpg" (also
 * .png/.webp) sitting beside it. The app opens on this still and only decodes
 * video when the user turns Video mode on — a 4K loop costs a decoder and a
 * few hundred MB of GPU memory for something nobody watches.
 */
function posterUrl(name: string): string | null {
  if (!name) return null;
  const stem = path.basename(name).replace(/\.[^.]+$/, '').toLowerCase();
  for (const root of BACKGROUND_ROOTS) {
    try {
      const hit = fs
        .readdirSync(root)
        .find((f) => /\.(jpe?g|png|webp)$/i.test(f) && f.replace(/\.[^.]+$/, '').toLowerCase() === stem);
      if (hit) return 'local-video:///' + encodeURIComponent(hit);
    } catch {
      /* root missing — ignore */
    }
  }
  return null;
}

// Serves local-video://<name>. Byte ranges are mandatory in practice: a <video>
// element asks for ranges, and a handler that ignores them cannot seek or, in
// some cases, start playback at all. Only the requested slice is read, so a
// multi-GB clip never lands in memory whole.
function registerBackgroundProtocol(): void {
  protocol.handle('local-video', (request) => {
    const url = new URL(request.url);
    const raw = url.hostname ? `${url.hostname}${url.pathname}` : url.pathname;
    const name = decodeURIComponent(raw.replace(/^\/+/, ''));
    const file = resolveBackground(name);
    if (!file) return new Response('not found', { status: 404 });

    let size: number;
    try {
      size = fs.statSync(file).size;
    } catch {
      return new Response('not found', { status: 404 });
    }

    const type = MEDIA_MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
    let start = 0;
    let end = size - 1;
    let partial = false;

    const match = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') ?? '');
    if (match) {
      partial = true;
      start = match[1] ? Number.parseInt(match[1], 10) : 0;
      end = match[2] ? Number.parseInt(match[2], 10) : size - 1;
      if (!Number.isFinite(start)) start = 0;
      if (!Number.isFinite(end) || end >= size) end = size - 1;
      if (start > end) {
        return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
      }
    }

    const length = end - start + 1;
    const buffer = Buffer.alloc(length);
    const fd = fs.openSync(file, 'r');
    try {
      fs.readSync(fd, buffer, 0, length, start);
    } finally {
      fs.closeSync(fd);
    }

    const headers: Record<string, string> = {
      'Content-Type': type,
      'Content-Length': String(length),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-cache',
      // Lets the renderer read a frame back off a <video> to build the poster
      // still; without it the canvas is tainted and toDataURL throws.
      'Access-Control-Allow-Origin': '*',
    };
    if (partial) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    return new Response(buffer, { status: partial ? 206 : 200, headers });
  });
}

function createWindow(): void {
  // Idempotent: a second instance launched during startup (or any double call)
  // must not stack a competing window on top of the one that already exists.
  if (win) return;
  win = new BrowserWindow({
    ...FULL_SIZE,
    frame: false,
    transparent: true,
    autoHideMenuBar: true,
    resizable: true,
    title: 'V',
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: false, // preload needs require() for audioEngine/themeEngine modules
      backgroundThrottling: false,
    },
  });
  win.removeMenu();

  // Google OAuth opens popups (accounts.google.com/AccountChooser, etc.).
  // Let those through as ordinary, fully framed windows carrying the exact same
  // spoofed Chrome identity — and keep our storm preload/UI out of Google pages.
  const popupHandler = (details: Electron.HandlerDetails): Electron.WindowOpenHandlerResponse => {
    const url = details.url;
    if (!isGoogleOrYouTubeUrl(url)) {
      void shell.openExternal(url);
      return { action: 'deny' };
    }
    return {
      action: 'allow',
      outlivesOpener: true,
      overrideBrowserWindowOptions: {
        width: 900,
        height: 700,
        frame: true,
        transparent: false,
        backgroundColor: '#ffffff',
        autoHideMenuBar: true,
        title: 'Google Account',
        webPreferences: {
          // Empty preload: the child would otherwise inherit the storm preload
          // and get our glass UI injected into Google's sign-in page.
          preload: path.join(__dirname, 'noopPreload.js'),
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: false,
          backgroundThrottling: false,
        },
      },
    };
  };

  win.webContents.setWindowOpenHandler(popupHandler);
  // Same identity (UA + client-hint patch) and popup policy for the OAuth window.
  win.webContents.on('did-create-window', (child) => {
    applyChromeIdentityToWebContents(child.webContents);
    child.webContents.setWindowOpenHandler(popupHandler);
    child.removeMenu();
  });

  applyChromeIdentityToWebContents(win.webContents);

  // The page is YouTube Music, but the window (taskbar, window switcher) is V.
  win.on('page-title-updated', (event) => {
    event.preventDefault();
  });

  // YouTube shelf links can point at www.youtube.com. If a full navigation ever
  // lands outside the Music app, snap back so playback and the shell survive.
  win.webContents.on('did-navigate', (_event, url) => {
    if (url.startsWith(ENGINE_URL) || url.startsWith(SIGNIN_URL)) return;
    if (url.includes('youtube.com')) {
      win?.loadURL(ENGINE_URL);
    }
  });

  win.loadURL(START_URL);
  win.on('closed', () => {
    win = null;
  });
}

function toggleWidget(): void {
  if (!win) return;
  widgetMode = !widgetMode;
  if (widgetMode) {
    win.setAlwaysOnTop(true, 'screen-saver');
    const wa = screen.getPrimaryDisplay().workAreaSize;
    win.setSize(WIDGET_SIZE.width, WIDGET_SIZE.height);
    win.setPosition(
      Math.round((wa.width - WIDGET_SIZE.width) / 2),
      Math.round((wa.height - WIDGET_SIZE.height) / 2)
    );
    win.webContents.send('storm:mode', 'widget');
  } else {
    win.setAlwaysOnTop(false);
    win.setSize(FULL_SIZE.width, FULL_SIZE.height);
    const wa = screen.getPrimaryDisplay().workAreaSize;
    win.setPosition(
      Math.round((wa.width - FULL_SIZE.width) / 2),
      Math.round((wa.height - FULL_SIZE.height) / 2)
    );
    win.webContents.send('storm:mode', 'full');
  }
}

// ---------------------------------------------------------------------------
// Login handoff from Microsoft Edge.
// Google blocks sign-in inside embedded Chromium ("may not be secure"), so
// instead we import the user's YouTube/Google session cookies from Edge
// (scripts/import-login.js) and inject them into this app's session.
// Requires Edge to be closed (its cookie DB is locked while running).
// ---------------------------------------------------------------------------
interface ImportResult {
  ok: boolean;
  error?: string;
  browser?: string;
  detail?: string;
  count?: number;
  youtubeCookies?: number;
  cookies?: Array<{
    domain: string;
    path: string;
    name: string;
    value: string;
    secure: boolean;
    httpOnly: boolean;
    sameSite: 'lax' | 'strict' | 'unspecified' | 'no_restriction';
    expires?: number;
  }>;
}

/**
 * The importer is a plain Node script because it has to read another browser's
 * cookie database. To stay installable on a machine with nothing installed, the
 * runtime that ships with this app is tried first (ELECTRON_RUN_AS_NODE), then a
 * system Node if the bundled one is too old for node:sqlite. If neither works
 * the app still signs in through its own Google window, so this is never fatal.
 */
function importLoginFromBrowser(): Promise<ImportResult> {
  if (!fs.existsSync(IMPORTER_SCRIPT)) {
    return Promise.resolve({ ok: false, error: 'importer-unavailable' });
  }
  const attempts: Array<{ exe: string; env: NodeJS.ProcessEnv; label: string }> = [
    { exe: process.execPath, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, label: 'bundled runtime' },
    { exe: 'node', env: process.env, label: 'system Node.js' },
  ];
  return tryImport(attempts, 0);
}

function tryImport(attempts: Array<{ exe: string; env: NodeJS.ProcessEnv; label: string }>, i: number): Promise<ImportResult> {
  const attempt = attempts[i];
  if (!attempt) return Promise.resolve({ ok: false, error: 'importer-unavailable' });
  return new Promise((resolve) => {
    execFile(
      attempt.exe,
      [IMPORTER_SCRIPT],
      { timeout: 30000, env: attempt.env, windowsHide: true },
      (err, stdout) => {
        void err;
        const text = (stdout || '').trim();
        try {
          resolve(JSON.parse(text) as ImportResult);
        } catch {
          console.log(`[v-audio] login import via ${attempt.label} produced nothing usable — trying the next runtime`);
          void tryImport(attempts, i + 1).then(resolve);
        }
      }
    );
  });
}

// The cookies that actually carry the Google/YouTube session.
const AUTH_COOKIE_NAMES = new Set([
  'LOGIN_INFO',
  '__Secure-LOGIN_INFO',
  'SAPISID',
  '__Secure-1PSID',
  '__Secure-1PSIDTS',
  '__Secure-3PSID',
  'SSID',
  'HSID',
  'APISID',
]);

async function applyImportedCookies(result: ImportResult): Promise<void> {
  if (!result.ok || !result.cookies) return;
  let set = 0;
  let skipped = 0;
  const authSet: string[] = [];
  const failures = new Map<string, string[]>();

  for (const c of result.cookies) {
    // Chromium's cookie parser refuses any CTL character outright, and browser
    // stores do carry a few (OTZ/OSID style tokens). They are not needed for a
    // YouTube session, so drop them instead of poisoning the whole import.
    if (/[\x00-\x1f\x7f]/.test(c.value)) {
      skipped++;
      continue;
    }
    const host = c.domain.replace(/^\./, '');
    const details: Electron.CookiesSetDetails = {
      url: `https://${host}/`,
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path || '/',
      httpOnly: c.httpOnly,
      secure: c.secure,
      sameSite: c.sameSite,
    };
    // Only carry an expiry when it is still in the future: a past one makes
    // Chromium reject the cookie instead of storing it.
    if (c.expires && c.expires > Date.now() / 1000) details.expirationDate = c.expires;

    // Cookie prefixes carry strict requirements. __Host- names must be
    // host-only (no Domain attribute), Secure, and Path=/; sending a Domain is
    // what made Chromium reject them.
    if (c.name.startsWith('__Host-')) {
      details.domain = undefined;
      details.path = '/';
      details.secure = true;
    } else if (c.name.startsWith('__Secure-')) {
      details.secure = true;
    }

    try {
      await session.defaultSession.cookies.set(details);
      set++;
      if (AUTH_COOKIE_NAMES.has(c.name)) authSet.push(`${c.name}@${c.domain}`);
    } catch (e) {
      const msg = (e as Error).message;
      const seen = failures.get(msg) ?? [];
      seen.push(`${c.name}@${c.domain}`);
      failures.set(msg, seen);
    }
  }

  for (const [msg, who] of failures) {
    console.log(
      `[youtube-storm] cookie set failed x${who.length}: ${msg} (e.g. ${who.slice(0, 4).join(', ')})`
    );
  }
  console.log(
    `[youtube-storm] imported ${set}/${result.cookies.length} cookies from ${result.browser ?? 'browser'}` +
      `${skipped ? ` (skipped ${skipped} with unusable characters)` : ''}; ` +
      `session cookies: ${authSet.length ? authSet.join(', ') : 'NONE — will not appear logged in'}`
  );
}

async function importAndReload(): Promise<void> {
  const result = await importLoginFromBrowser();
  if (result.ok && (result.count ?? 0) > 0) {
    await applyImportedCookies(result);
    await win?.loadURL(START_URL);
    console.log(`[youtube-storm] login imported from ${result.browser ?? 'browser'} — reloaded`);
  } else {
    const who = result.browser ?? 'Brave';
    const why =
      result.error === 'browser-running'
        ? `${who} must be closed completely — its cookie database is locked while the browser runs, so the session cannot be read.`
        : result.error === 'not-logged-in'
          ? `No YouTube session found in ${who}. Sign in at youtube.com there, close ${who}, then try again.`
          : result.error === 'key-decrypt-failed'
            ? `Could not unlock ${who}'s cookie key (${result.detail ?? 'DPAPI refused'}). Close ${who} and try again.`
            : result.error === 'importer-unavailable'
              ? 'This build could not run the browser-session importer. Use "Sign in with Google" in Settings instead — it opens a normal Google window and needs nothing from another browser.'
              : `Import failed (${result.error ?? 'unknown'}).`;
    dialog.showMessageBox({
      type: 'info',
      title: 'V — browser login import',
      message: why,
    });
  }
}

// ---------------------------------------------------------------------------
// Login mode. The engine page is hidden at all times; this is the one case
// where it is revealed, because Google's sign-in has to be typed by a human.
// ---------------------------------------------------------------------------
async function beginLogin(): Promise<void> {
  if (!win) return;
  // Always honour the request. A stale session can leave YouTube Music hiding
  // the library while our cookies still look fine, and a sign-in button that
  // answers "already signed in" is exactly how people get stuck.
  const pageSignedIn = await win.webContents
    .executeJavaScript(`!!document.querySelector('ytmusic-avatar, #avatar-btn')`)
    .catch(() => false);
  if (pageSignedIn && (await signedIn())) {
    win.webContents.send('storm:toast', 'Session looks live — signing in again will refresh it.');
  }
  if (widgetMode) toggleWidget(); // Google's form needs room
  win.webContents.send('storm:login-mode', true);
  if (!win.webContents.getURL().startsWith(SIGNIN_URL)) {
    void win.webContents
      .executeJavaScript(`location.assign(${JSON.stringify(SIGNIN_URL)})`)
      .catch(() => undefined);
  }
}

function endLogin(): void {
  if (!win) return;
  win.webContents.send('storm:login-mode', false);
  void flushSession();
  void win.webContents
    .executeJavaScript(`location.assign(${JSON.stringify(ENGINE_URL)})`)
    .catch(() => undefined);
}

async function signedIn(): Promise<boolean> {
  // The real account cookies. SID is issued to signed-out visitors and
  // LOGIN_INFO can linger after the account cookie is gone — both used to make
  // us claim "signed in" while YouTube Music was hiding the library.
  const names = ['__Secure-1PSID', '__Secure-3PSID'];
  for (const name of names) {
    const cookies = await session.defaultSession.cookies.get({ name });
    if (cookies.length > 0) return true;
  }
  return false;
}

/**
 * Chromium writes cookies to disk lazily. If the app is killed before that
 * write lands, the account cookie is lost and YouTube Music comes back signed
 * out — so flush on the way out and whenever the session changes.
 */
async function flushSession(): Promise<void> {
  try {
    await session.defaultSession.cookies.flushStore();
  } catch {
    /* best effort */
  }
}

function createTray(): void {
  // Our own mark in the notification area; the 1x1 placeholder only appears if
  // the asset is missing, which would leave an invisible tray icon.
  const file = path.join(__dirname, 'icon.png');
  const icon = fs.existsSync(file)
    ? nativeImage.createFromPath(file).resize({ width: 16, height: 16 })
    : nativeImage.createFromDataURL(TRAY_ICON);
  tray = new Tray(icon);
  tray.setToolTip('V');
  const menu = Menu.buildFromTemplate([
    { label: 'Play/Pause', click: () => win?.webContents.send('storm:command', 'toggle') },
    { label: 'Next Track', click: () => win?.webContents.send('storm:command', 'next') },
    { label: 'Previous Track', click: () => win?.webContents.send('storm:command', 'prev') },
    { label: 'Next Theme', click: () => themes?.next() },
    { type: 'separator' },
    {
      label: 'Import Login (close Brave first)',
      click: () => void importAndReload(),
    },
    {
      label: 'Sign in with Google',
      click: () => beginLogin(),
    },
    {
      label: 'Open Backgrounds Folder',
      click: () => {
        ensureDirs();
        shell.openPath(BACKGROUNDS_DIR);
      },
    },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]);
  tray.setContextMenu(menu);
  tray.on('click', () => toggleWidget());
}

/**
 * Graceful rendering fallback. The DirectX 11 path above is what we want on
 * AMD, NVIDIA and Intel alike, but a flaky driver shows up as the GPU process
 * exiting. Rather than keep pushing video frames at it, we tell the renderer to
 * sit on the static poster — the app keeps working, just cheaper.
 */
let gpuTrouble = false;

function watchGpu(): void {
  app.on('child-process-gone', (_details, details2) => {
    const details = details2 as { type?: string; reason?: string };
    if (details.type !== 'GPU') return;
    if (!gpuTrouble) {
      gpuTrouble = true;
      console.log(`[v-audio] GPU process exited (${details.reason ?? 'unknown'}) — holding the static backdrop`);
    }
    win?.webContents.send('storm:gpu-lost');
  });
}

app.whenReady().then(async () => {
  // A losing second instance is already quitting (see the single-instance lock
  // above): skip window/tray/shortcut setup so nothing spawns just to die.
  if (!gotTheLock) return;
  // Must be registered before any page loads: this is what lets the https
  // YouTube document play the user's local clips at all.
  registerBackgroundProtocol();
  // Identity first: applies to the default session, so the main window and any
  // Google OAuth popup are both covered from their very first request.
  applyChromeIdentityToSession();
  loadSettings();
  ensureDirs();
  // A brand-new install gets the shipped backdrop + starter themes immediately.
  const seeded = seedStarterAssets();
  if (seeded.backgrounds > 0 && settings.defaultClip === undefined) {
    const shipped = listVideos().find((f) => /arora/i.test(f));
    if (shipped) settings.defaultClip = shipped;
  }
  themes = new ThemeEngine(THEMES_DIR, () => win);
  if (settings.theme) themes.select(settings.theme);
  watchGpu();
  // Best-effort login handoff before the first load (Edge must be closed).
  const handed = await importLoginFromBrowser();
  if (handed.ok && (handed.count ?? 0) > 0) await applyImportedCookies(handed);
  else console.log('[youtube-storm] login import skipped:', handed.error ?? 'none');
  createWindow();
  createTray();
  // Push the active theme to the renderer once the page is up.
  win?.webContents.once('did-finish-load', () => themes?.applyCurrent());
  globalShortcut.register('Control+Shift+W', toggleWidget);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// Tray-app behaviour: closing the window sinks it; quit only from the tray.
app.on('window-all-closed', () => {
  if (process.platform !== 'win32') app.quit();
});

app.on('before-quit', () => void flushSession());

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  void flushSession();
});

// Chromium persists cookies lazily, so a killed or crashed process can lose the
// account cookie and YouTube Music comes back signed out. A cheap periodic
// flush keeps the session on disk no matter how the app goes away.
setInterval(() => void flushSession(), 3 * 60 * 1000);

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------
ipcMain.handle('bg:list', () => listVideos());
ipcMain.handle('bg:open', (_e, name: string) => videoUrl(name));
ipcMain.handle('bg:poster', (_e, name: string) => posterUrl(name));
// The renderer grabs a frame from a clip that is already decoding and hands it
// back here, so a user's own clip also gets a cheap static backdrop.
ipcMain.handle('bg:savePoster', (_e, payload: { name?: string; dataUrl?: string }) => {
  const match = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(payload?.dataUrl ?? '');
  const name = payload?.name ? path.basename(payload.name) : '';
  if (!match || !name) return false;
  try {
    ensureDirs();
    fs.writeFileSync(
      path.join(BACKGROUNDS_DIR, `${name.replace(/\.[^.]+$/, '')}.jpg`),
      Buffer.from(match[1], 'base64')
    );
    return true;
  } catch {
    return false;
  }
});
ipcMain.handle('bg:setDefault', (_e, name: string) => {
  patchSettings({ defaultClip: path.basename(String(name ?? '')) });
  return true;
});
ipcMain.handle('bg:folder', () => {
  ensureDirs();
  return BACKGROUNDS_DIR;
});
ipcMain.on('bg:openFolder', () => {
  ensureDirs();
  void shell.openPath(BACKGROUNDS_DIR);
});
ipcMain.handle('app:paths', () => ({
  backgrounds: BACKGROUNDS_DIR,
  themes: THEMES_DIR,
  starter: STARTER_BACKGROUNDS,
  settings: SETTINGS_FILE,
}));
ipcMain.handle('app:settings', () => settings);
ipcMain.handle('app:setting', (_e, patch: AppSettings) => patchSettings(patch));
ipcMain.handle('app:gpu-trouble', () => gpuTrouble);
ipcMain.handle('theme:list', () => themes?.names() ?? []);
ipcMain.handle('theme:current', () => themes?.currentName() ?? null);
ipcMain.handle('theme:set', (_e, name: string) => {
  const ok = themes?.select(name) ?? false;
  if (ok) patchSettings({ theme: name });
  return ok;
});
ipcMain.on('theme:openFolder', () => {
  ensureDirs();
  void shell.openPath(THEMES_DIR);
});
ipcMain.on('theme:next', () => {
  themes?.next();
  // Persist the cycled selection too, or a restart snaps back to the old theme.
  const name = themes?.currentName();
  if (name) patchSettings({ theme: name });
});

// Login handoff for the Settings modal's "Google Sign-In" button.
ipcMain.on('auth:login', () => beginLogin());
ipcMain.on('auth:done', () => endLogin());
ipcMain.handle('auth:status', () => signedIn());
ipcMain.on('auth:import', () => void importAndReload());
ipcMain.on('auth:reload-engine', () => {
  if (!win) return;
  win.webContents.send('storm:login-mode', false);
  void win.webContents.loadURL(ENGINE_URL);
});
ipcMain.on('storm:toggle-widget', () => toggleWidget());

ipcMain.on('win:minimize', () => win?.minimize());
ipcMain.on('win:maximize', () => {
  if (!win) return;
  win.isMaximized() ? win.unmaximize() : win.maximize();
});
ipcMain.on('win:close', () => win?.hide()); // X sinks to tray
ipcMain.on('app:quit', () => app.quit());

// ---------------------------------------------------------------------------
// Phone bridge — pc_host (the Python wireless host) polls %APPDATA%\V\bridge.json
// and relays it to the V audio phone app; commands from the phone arrive as
// cmd.json and are polled here, then pushed into the renderer. File-based on
// purpose: no extra port, no CORS, and the link survives either side restarting.
// ---------------------------------------------------------------------------
const BRIDGE_DIR = path.join(app.getPath('appData'), 'V');
const BRIDGE_FILE = path.join(BRIDGE_DIR, 'bridge.json');
const CMD_FILE = path.join(BRIDGE_DIR, 'cmd.json');

function writeBridgeFileAtomic(file: string, data: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, 'utf8');
  fs.renameSync(tmp, file);
}

ipcMain.on('bridge:state', (_e, state: unknown) => {
  try {
    writeBridgeFileAtomic(BRIDGE_FILE, JSON.stringify(state));
  } catch (err) {
    console.warn('[v-audio] bridge state write failed:', err);
  }
});

// Only commands newer than the last one we ran (or than whatever a previous
// session left in the file) are executed — a stale cmd.json must never fire.
let lastBridgeCmdTs = 0;
try {
  const stale = JSON.parse(fs.readFileSync(CMD_FILE, 'utf8')) as { ts?: number };
  if (typeof stale.ts === 'number') lastBridgeCmdTs = stale.ts;
} catch {
  lastBridgeCmdTs = 0;
}

setInterval(() => {
  try {
    const cmd = JSON.parse(fs.readFileSync(CMD_FILE, 'utf8')) as { ts?: number; action?: string };
    if (typeof cmd.ts === 'number' && cmd.ts > lastBridgeCmdTs) {
      lastBridgeCmdTs = cmd.ts;
      win?.webContents.send('bridge:cmd', cmd);
    }
  } catch {
    /* no command file yet — normal */
  }
}, 1000);

// ---------------------------------------------------------------------------
// Wireless Hub — the pc_host Python audio server, start/stoppable straight
// from the Settings modal so the phone app never needs its own launcher.
// Same contract as wpaudio_launcher.py: dashboard on :8765, control on :9100,
// POST /api/quit stops a host started elsewhere.
// ---------------------------------------------------------------------------
const HUB_DASHBOARD_PORT = 8765;
const HUB_CONTROL_PORT = 9100;
const HUB_DASHBOARD_URL = `http://127.0.0.1:${HUB_DASHBOARD_PORT}/`;
let hubProc: import('child_process').ChildProcess | null = null;

function hubDir(): string | null {
  const candidates = [
    settings.wirelessHostDir,
    path.join(process.resourcesPath ?? '', 'pc_host'),
    path.resolve(__dirname, '..', '..', 'pc_host'),
    path.resolve(__dirname, '..', '..', '..', 'pc_host'),
  ];
  return candidates.find((d) => !!d && fs.existsSync(path.join(d, 'pc_host.py'))) ?? null;
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const net = require('net') as typeof import('net');
    const sock = net.connect({ host: '127.0.0.1', port });
    const done = (v: boolean) => {
      sock.destroy();
      resolve(v);
    };
    sock.setTimeout(600, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

function hubStatus(): Promise<{ running: boolean; dashboardUrl: string; dir: string | null; error: string }> {
  return portOpen(HUB_CONTROL_PORT).then((running) => {
    const dir = hubDir();
    return {
      running,
      dashboardUrl: HUB_DASHBOARD_URL,
      dir,
      error: running ? '' : dir ? '' : 'pc_host folder not found',
    };
  });
}

ipcMain.handle('hub:status', () => hubStatus());
ipcMain.handle('hub:open', () => shell.openExternal(HUB_DASHBOARD_URL));

ipcMain.handle('hub:start', async () => {
  const dir = hubDir();
  if (!dir) return { ok: false, error: 'pc_host folder not found' };
  if (await portOpen(HUB_CONTROL_PORT)) return { ok: true, already: true };
  const { spawn } = require('child_process') as typeof import('child_process');
  const trySpawn = (exe: string, args: string[]): Promise<boolean> =>
    new Promise((resolve) => {
      let proc: import('child_process').ChildProcess;
      try {
        proc = spawn(exe, args, {
          cwd: dir,
          detached: true,
          windowsHide: true,
          stdio: 'ignore',
        });
      } catch {
        resolve(false);
        return;
      }
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };
      proc.once('error', () => finish(false));
      proc.once('spawn', () => {
        hubProc = proc;
        proc.unref();
        finish(true);
      });
      // spawn resolves before the child is really alive; give it a beat.
      setTimeout(() => finish(true), 1200);
    });
  if (!(await trySpawn('pythonw.exe', ['pc_host.py']))) {
    // py.exe (the Python launcher) resolves to the real installation even when
    // the WindowsApps python.exe stub shadows it on PATH.
    if (!(await trySpawn('py.exe', ['-3', 'pc_host.py']))) {
      await trySpawn('python.exe', ['pc_host.py']);
    }
  }
  for (let i = 0; i < 20 && !(await portOpen(HUB_CONTROL_PORT)); i++) {
    await new Promise((r) => setTimeout(r, 500));
  }
  const running = await portOpen(HUB_CONTROL_PORT);
  return { ok: running, error: running ? '' : 'host did not come up — is Python installed?' };
});

ipcMain.handle('hub:stop', () => {
  if (hubProc && hubProc.exitCode === null) {
    hubProc.kill();
    hubProc = null;
    return Promise.resolve({ ok: true });
  }
  hubProc = null;
  // Host started outside the app (launcher or a console window): ask it to
  // quit over its own HTTP API, exactly like wpaudio_launcher.py does.
  const http = require('http') as typeof import('http');
  return new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port: HUB_DASHBOARD_PORT, path: '/api/quit', method: 'POST', timeout: 1500 },
      (res) => {
        res.resume();
        resolve({ ok: res.statusCode === 200 });
      }
    );
    req.on('error', () => resolve({ ok: false, error: 'host not running' }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, error: 'host not responding' });
    });
    req.end();
  });
});