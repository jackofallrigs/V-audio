// ---------------------------------------------------------------------------
// engine.ts — bridge to the hidden YouTube Music page.
//
// YouTube Music is never shown (widget.css keeps ytmusic-app display:none).
// It still runs, still plays, still renders its DOM — so this module reads the
// DOM for metadata/search/library and drives playback by clicking the very same
// elements the hidden UI would have clicked. HTMLElement.click() works on
// display:none nodes, which is what makes the "invisible browser" trick safe.
// ---------------------------------------------------------------------------

export const ENGINE_BASE = 'https://music.youtube.com';

export interface TrackMeta {
  title: string;
  artist: string;
  album: string;
  art: string;
  playing: boolean;
  now: number;
  dur: number;
  key: string;
}

export interface Card {
  kind: 'song' | 'playlist' | 'album';
  title: string;
  sub: string;
  meta: string;
  art: string;
  href: string;
  node: Element | null;
}

export const ROW_SELECTOR = [
  'ytmusic-song-renderer',
  'ytmusic-responsive-list-item-renderer',
  'ytmusic-data-bound-list-item-renderer',
].join(', ');

const CARD_SELECTOR = [
  'ytmusic-two-row-item-renderer',
  'ytmusic-responsive-grid-item-renderer',
  'ytmusic-playlist-shelf-renderer a',
  'a[href*="playlist?list="]',
  'a[href*="/browse/"]',
].join(', ');

/** Exposed so the shell can wait for the same nodes it is about to scrape. */
export const CARD_SELECTOR_EXPORT = CARD_SELECTOR;

/** YouTube emits some hrefs without a leading slash; make them routable. */
export function normalizeHref(href: string): string {
  if (!href || href.startsWith('javascript:') || href.startsWith('#')) return '';
  if (href.startsWith('/')) return href;
  if (href.startsWith('http')) {
    // Shelf items on Home sometimes link to www.youtube.com. Following those
    // would reload the page and cut playback off, so only the path is kept and
    // YouTube Music's own router resolves it.
    try {
      const url = new URL(href);
      return url.pathname + url.search;
    } catch {
      return '';
    }
  }
  return `/${href}`;
}

function text(node: Element | null | undefined, ...selectors: string[]): string {
  if (!node) return '';
  for (const s of selectors) {
    const hit = node.querySelector(s);
    const t = hit?.textContent?.trim();
    if (t) return t;
  }
  return '';
}

function imgSrc(node: Element | null): string {
  if (!node) return '';
  for (const img of Array.from(node.querySelectorAll('img'))) {
    const direct = img.getAttribute('src') ?? '';
    if (direct && !direct.startsWith('data:')) return upgradeArt(direct);
    const lazy = img.getAttribute('data-src') ?? img.getAttribute('data-url') ?? '';
    if (lazy && !lazy.startsWith('data:')) return upgradeArt(lazy);
  }
  // Some renderers paint the thumbnail as a background image instead.
  for (const el of Array.from(node.querySelectorAll('[style*="background-image"]')) as HTMLElement[]) {
    const m = /url\((['"]?)(.*?)\1\)/.exec(el.getAttribute('style') ?? '');
    if (m && m[2] && !m[2].startsWith('data:')) return upgradeArt(m[2]);
  }
  return '';
}

/** Public alias: lets the shell re-read a thumbnail after YouTube swaps it in. */
export function thumbnail(node: Element | null): string {
  return imgSrc(node);
}

// ---------------------------------------------------------------------------
// What is actually on screen.
//
// YouTube Music does not remove the page you left: it keeps it mounted inside
// the same #browse-page wrapper with display:none. A plain querySelectorAll
// therefore returns the previous playlist's rows and shelf cards mixed in with
// the new one's — which is exactly "I tapped X and got Y". Anything we scrape or
// wait for has to be rendered, not merely present in the document.
// ---------------------------------------------------------------------------

/** True while the engine page is laid out (it is never display:none for us). */
function engineVisible(): boolean {
  const root = document.querySelector('ytmusic-app');
  return !root || root.getClientRects().length > 0;
}

/** Rendered nodes only; if the whole engine is hidden this test means nothing. */
function rendered<T extends Element>(nodes: T[]): T[] {
  if (!engineVisible()) return nodes;
  return nodes.filter((n) => n.getClientRects().length > 0);
}

/** Row nodes the user can actually see on the engine's current page. */
export function liveRows(): Element[] {
  return rendered(Array.from(document.querySelectorAll(ROW_SELECTOR)));
}

/**
 * Rows that belong to YouTube's own up-next/queue surface rather than the page
 * we are painting. They carry the same tags, so without this they can leak into
 * a scraped list.
 */
export function isQueueRow(node: Element): boolean {
  return !!node.closest('ytmusic-player-queue, ytmusic-player-page #queue, [aria-label="Queue"]');
}

/** Visible rows of the current page, queue surface excluded. */
export function pageRows(): Element[] {
  return liveRows().filter((n) => !isQueueRow(n));
}

/** Cover art can always be rebuilt from the video id in a row's link. */
export function artFromHref(href: string): string {
  const m = /[?&]v=([A-Za-z0-9_-]{11})/.exec(href);
  return m ? `https://i.ytimg.com/vi/${m[1]}/hqdefault.jpg` : '';
}

// --- playback --------------------------------------------------------------
/**
 * Picks the media element that is actually carrying the music. YouTube Music
 * keeps more than one around (a splash video in #player, the watch player, etc.)
 * and swaps them between sessions, so "first match" is not good enough. Scoped
 * to ytmusic-app so our own background clips can never be mistaken for audio.
 */
export function media(): HTMLMediaElement | null {
  const scope = document.querySelector('ytmusic-app') ?? document;
  const candidates = Array.from(scope.querySelectorAll('video, audio')).filter(
    (el) => !el.id.startsWith('bg-video')
  ) as HTMLMediaElement[];
  if (candidates.length === 0) return null;
  const score = (m: HTMLMediaElement): number =>
    (m.currentSrc ? 1 : 0) + (m.duration > 0 ? 2 : 0) + (!m.paused ? 4 : 0) + (m.currentTime > 0 ? 1 : 0);
  let best = candidates[0];
  for (const c of candidates) if (score(c) > score(best)) best = c;
  return best;
}

export function playerBar(): Element | null {
  // Order matters: the big #player container also matches a generic query and
  // carries no title, so the bar has to win.
  return document.querySelector('ytmusic-player-bar') ?? document.querySelector('#player');
}

function realArt(bar: Element): string {
  for (const img of Array.from(bar.querySelectorAll('img'))) {
    const src = img.getAttribute('src') ?? '';
    if (!src.startsWith('http')) continue; // skip 1x1 tracking placeholders
    if (img.naturalWidth && img.naturalWidth <= 2) continue;
    return src;
  }
  return '';
}

let artCacheKey = '';
let artCacheValue = '';
let artCacheAt = 0;
// YouTube swaps the title in the player bar before the player page renders the
// new cover. A bestArt() sample taken the instant the track changes can still
// show the previous song's art, so keep re-reading for a few seconds and let
// the correct cover replace a stale first guess.
const ART_SETTLE_MS = 12_000;

export function meta(): TrackMeta | null {
  const bar = playerBar();
  if (!bar) return null;
  const title = text(bar, '.title', '#information .title', 'yt-formatted-string[data-title]');
  // The byline is "Artist • Album • Year" — split it rather than dumping it raw.
  const parts = text(bar, '.byline', '.subtitle', '#information .byline')
    .split('•')
    .map((s) => s.trim())
    .filter(Boolean);
  const img = bar.querySelector('img') as HTMLImageElement | null;
  const m = media();
  if (!title && !m) return null;
  const key = `${title}|${parts[0] ?? ''}`;
  notePlayOrder();
  // bestArt() walks the player page, bar and queue header. That runs once a
  // second, so only redo it when the track changes, while the art is still
  // settling after a change, or while it has not landed at all.
  if (key !== artCacheKey) {
    artCacheKey = key;
    artCacheValue = '';
    artCacheAt = Date.now();
  }
  if (!artCacheValue || Date.now() - artCacheAt < ART_SETTLE_MS) {
    const fresh = bestArt() || upgradeArt(realArt(bar) || (img?.src ?? ''));
    if (fresh) artCacheValue = fresh;
  }
  return {
    title: title || 'Not playing',
    artist: parts[0] ?? '',
    album: parts[1] ?? '',
    art: artCacheValue,
    playing: !!m && !m.paused,
    now: m?.currentTime ?? 0,
    dur: m?.duration ?? 0,
    key,
  };
}

// Play order, so Previous can step back: YouTube's own button only restarts.
const playedIds: string[] = [];
let playCursor = -1;
let lastSeenId = '';

function notePlayOrder(): void {
  const id = currentVideoId();
  if (!id || id === lastSeenId) return;
  lastSeenId = id;
  if (playCursor >= 0 && playedIds[playCursor] === id) return;
  if (playCursor >= 0) playedIds.splice(playCursor + 1); // a new branch: forget the tail
  if (playedIds[playedIds.length - 1] !== id) playedIds.push(id);
  if (playedIds.length > 40) playedIds.shift();
  playCursor = playedIds.length - 1;
}

/** True when Previous would step to the earlier song instead of restarting. */
export function canStepBack(): boolean {
  return (media()?.currentTime ?? 0) <= 5 && playCursor > 0;
}

/** Replays the id before the current one, when this page links to it. */
function stepBack(): boolean {
  if (playCursor <= 0) return false;
  const id = playedIds[playCursor - 1];
  if (!id || !playVideoId(id)) return false;
  playCursor -= 1;
  return true;
}

/**
 * The engine's own previous/next controls. Selectors are tried in order: a
 * comma-joined querySelector returns the first node in *document* order, and
 * YouTube puts the −10s/+30s buttons before real previous/next, which made our
 * transport skip time instead of changing track.
 */
function buttonMatching(kind: 'prev' | 'next'): HTMLElement | null {
  const bar = playerBar();
  if (!bar) return null;
  const selectors =
    kind === 'prev'
      ? ['.previous-button button', 'button[aria-label="Previous"]', 'button[aria-label*="previous" i]', '.rewind-button button']
      : ['.next-button button', 'button[aria-label="Next"]', 'button[aria-label*="next" i]', '.fast-forward-button button'];
  for (const selector of selectors) {
    const hit = bar.querySelector(selector) as HTMLElement | null;
    if (hit) return hit;
  }
  return null;
}

export function command(cmd: 'toggle' | 'prev' | 'next'): boolean {
  if (cmd === 'toggle') {
    const m = media();
    if (!m) return false;
    if (m.paused) void m.play().catch(() => undefined);
    else m.pause();
    return true;
  }
  if (cmd === 'prev' && stepBack()) return true;
  const btn = buttonMatching(cmd);
  if (btn) btn.click();
  return !!btn;
}

/** The video YouTube is playing right now, read from its own watch URL. */
export function currentVideoId(): string {
  const fromUrl = videoIdOf(location.pathname + location.search);
  if (fromUrl) return fromUrl;
  const anchor = playerBar()?.querySelector('a[href*="v="]') as HTMLAnchorElement | null;
  return videoIdOf(anchor?.getAttribute('href') ?? '');
}

/**
 * Starts a track by id when the page we are on links to it. Used for stepping
 * back: YouTube's own "previous" only restarts the current song.
 */
export function playVideoId(id: string): boolean {
  if (!id) return false;
  const anchor = document.querySelector(
    `ytmusic-app a.yt-simple-endpoint[href*="v=${id}"]`
  ) as HTMLAnchorElement | null;
  if (!anchor) return false;
  anchor.click();
  return true;
}

/** Seeks the engine's media element (our own scrubber drives it). */
export function seek(fraction: number): boolean {
  const m = media();
  if (!m || !m.duration) return false;
  m.currentTime = Math.max(0, Math.min(1, fraction)) * m.duration;
  return true;
}

// --- volume / like / shuffle / repeat --------------------------------------
export function volume(): number {
  const m = media();
  return m ? m.volume : 1;
}

export function setVolume(level: number): boolean {
  const m = media();
  if (!m) return false;
  m.volume = Math.max(0, Math.min(1, level));
  m.muted = level <= 0.001;
  return true;
}

function barButton(selector: string): HTMLElement | null {
  const bar = playerBar();
  if (!bar) return null;
  return bar.querySelector(selector);
}

/** Thumbs-up on the track. Returns false if there is nothing playing. */
export function toggleLike(): boolean {
  const btn =
    barButton('#like-button-renderer like-button, #like-button-renderer button') ||
    barButton('button[aria-label="Like"]');
  if (!btn) return false;
  btn.click();
  return true;
}

export function liked(): boolean {
  const bar = playerBar();
  if (!bar) return false;
  // YouTube keeps the state in an attribute, not a class.
  const status = (bar.querySelector('#like-button-renderer')?.getAttribute('like-status') ?? '').toUpperCase();
  if (status) return status === 'LIKE' || status === 'LIKED';
  const like = bar.querySelector('button[aria-label="Like"]');
  const pressed = like?.getAttribute('aria-pressed');
  if (pressed !== null && pressed !== undefined) return pressed === 'true';
  // Newest builds mark the accent-filled variant of the button instead.
  const cls = typeof like?.className === 'string' ? like.className : '';
  return cls.includes('call-to-action');
}

export function toggleShuffle(): boolean {
  const btn = barButton('.shuffle button, #expand-shuffle button, yt-icon-button.shuffle');
  if (!btn) return false;
  btn.click();
  return true;
}

export function cycleRepeat(): boolean {
  const btn = barButton('.repeat button, #expand-repeat button, yt-icon-button.repeat');
  if (!btn) return false;
  btn.click();
  return true;
}

/** 'repeat off' | 'repeat all' | 'repeat one' — read straight from the engine. */
export function repeatMode(): string {
  const btn = barButton('.repeat button, #expand-repeat button');
  return (btn?.getAttribute('aria-label') ?? '').toLowerCase();
}

/** 'on' | 'off' | 'unknown' — shuffle toggle state from the player bar. */
export function shuffleState(): string {
  const btn = barButton('.shuffle button, #expand-shuffle button, yt-icon-button.shuffle');
  if (!btn) return 'unknown';
  const hay = ((btn.getAttribute('aria-label') ?? '') + ' ' + (btn.getAttribute('title') ?? '')).toLowerCase();
  if (/shuffle on/.test(hay) || btn.getAttribute('aria-pressed') === 'true') return 'on';
  const cls = typeof btn.className === 'string' ? btn.className : '';
  if (/\bselected\b|\bactive\b/.test(cls)) return 'on';
  return 'off';
}

/**
 * YouTube serves artwork at whatever size the row needs, and the size token is
 * whatever follows '=' (=w60-h60, =s160-c-kc-no, ...). Rewrite it so we always
 * request the large square cover.
 */
export function upgradeArt(url: string): string {
  if (!url) return '';
  if (/googleusercontent\.com/.test(url)) {
    return url.includes('=') ? url.replace(/=[^/]*$/, '=w544-h544-no') : `${url}=w544-h544-no`;
  }
  if (/i[yt]img\.com|ytimg\.com/.test(url)) {
    return url
      .replace(/\/(mqdefault|sddefault|default|1)\.jpg/, '/hqdefault.jpg')
      .replace(/=s\d{2,4}(-[a-z0-9]+)?$/, '=s600-no');
  }
  return url;
}

/** Nominal width of an artwork URL, from its size token or filename. */
function declaredSize(url: string): number {
  const token = /=w(\d{2,4})/.exec(url);
  if (token) return Number(token[1]);
  const named = /\/(maxresdefault|sddefault|hqdefault|mqdefault|oar2)\.jpg/.exec(url);
  if (!named) return 0;
  const table: Record<string, number> = {
    maxresdefault: 1200,
    sddefault: 640,
    hqdefault: 480,
    mqdefault: 320,
    oar2: 720,
  };
  return table[named[1]] ?? 0;
}

/**
 * Highest-resolution artwork for the current track. The player bar keeps only a
 * 60px chip, while the (invisible) player page renders the real 544x544 cover —
 * so scan both and keep the largest.
 */
export function bestArt(): string {
  let best = '';
  let bestSize = 0;
  for (const scope of ['ytmusic-player-page', 'ytmusic-player-bar', 'ytmusic-queue-header']) {
    const root = document.querySelector(scope);
    if (!root) continue;
    for (const img of Array.from(root.querySelectorAll('img'))) {
      const url = img.currentSrc || img.src || img.getAttribute('data-src') || '';
      if (!url || url.startsWith('data:')) continue;
      const size = Math.max(img.naturalWidth || 0, declaredSize(url));
      if (size > bestSize) {
        bestSize = size;
        best = url;
      }
    }
  }
  return best ? upgradeArt(best) : '';
}

// --- navigation -----------------------------------------------------------
/** True when YouTube itself is asking the visitor to sign in again. */
export function signedOutUi(): boolean {
  if (document.querySelector('ytmusic-signin-button, #sign-in-button')) return true;
  if (document.querySelector('ytmusic-avatar, #avatar-btn')) return false;
  const text = (document.querySelector('ytmusic-browse-response, ytmusic-app-layout')?.textContent ?? '').replace(/\s+/g, ' ');
  return /sign in to access|sign in to continue|explore your favorites/i.test(text);
}

export function isReady(): boolean {
  return location.hostname.endsWith('youtube.com') && !!document.querySelector('ytmusic-app');
}

/**
 * Client-side navigation through YouTube Music's own router.
 *
 * Their navigation manager only intercepts YouTube's *own* UI — the
 * `a.yt-simple-endpoint` anchors and the `ytmusic-guide-entry-renderer` rows in
 * the sidebar. A synthetic anchor or a location change counts as a real link and
 * reloads the whole page: playback stops and our shell is wiped, which is
 * exactly the "nothing responds, and the video restarted" feeling. So we find a
 * real route for the destination and click it, otherwise navigation is refused.
 */
const GUIDE_LABELS: Record<string, string[]> = {
  '/': ['Home'],
  '/library': ['Library'],
  '/library/playlists': ['Library'],
  '/library/albums': ['Library'],
  '/library/artists': ['Library'],
  '/history': ['History'],
  '/download': ['Downloads'],
  '/playlists': ['Your Playlists'],
};

export function goto(pathOrUrl: string): boolean {
  const path = normalizeHref(pathOrUrl);
  if (!path) return false;
  if (path === location.pathname + location.search) return true;
  const target = findEndpoint(path) ?? findGuideEntry(path);
  if (!target) return false;
  target.click();
  return true;
}

/**
 * A real YouTube anchor that routes to `path` — the only reload-free way in.
 *
 * A playlist's identity is its `list=` id, nothing else: the same playlist is
 * linked as /playlist?list=X, /playlist?list=X&pp=… and /playlist?list=X&play=…,
 * so exact-string matching finds nothing while "any /playlist anchor" happily
 * opens a different one. Compare the id when the request has one.
 */
function findEndpoint(path: string): HTMLElement | null {
  const wanted = path.split('?')[0];
  const wantedList = listIdOf(path);
  let samePath: HTMLAnchorElement | null = null;
  for (const a of Array.from(document.querySelectorAll('a.yt-simple-endpoint[href]')) as HTMLAnchorElement[]) {
    const href = normalizeHref(a.getAttribute('href') ?? '');
    if (!href) continue;
    if (href === path) return a;
    if (wantedList) {
      if (href.split('?')[0] === wanted && listIdOf(href) === wantedList) return a;
      continue;
    }
    // Only fall back to "any anchor on this path" when the request identifies
    // no particular playlist.
    if (!samePath && path === wanted && href.split('?')[0] === wanted) samePath = a;
  }
  return samePath;
}

/**
 * Opens a scraped card through the anchor YouTube built for it. Matching on the
 * href string instead is how the wrong playlist could open: the card's element
 * and its destination are the same thing, so use them.
 */
export function openCard(card: Card): boolean {
  const src = card.node as HTMLElement | null;
  if (src && src.isConnected) {
    const anchor = pickAnchor(src, card);
    if (anchor) {
      anchor.click();
      return true;
    }
    // The element is there but carries no anchor that matches the card's own
    // identity. Clicking a random anchor inside it is exactly how one playlist
    // opens under another playlist's name, so refuse and let the caller route.
    if (listIdOf(card.href)) return false;
    (src as HTMLElement).click();
    return true;
  }
  return goto(card.href);
}

/** The anchor inside a card that really leads where the card says it does. */
function pickAnchor(src: HTMLElement, card: Card): HTMLAnchorElement | null {
  const anchors =
    src.tagName === 'A'
      ? [src as HTMLAnchorElement]
      : (Array.from(src.querySelectorAll('a.yt-simple-endpoint[href], a[href]')) as HTMLAnchorElement[]);
  if (anchors.length === 0) return null;
  const listId = listIdOf(card.href);
  if (listId) {
    return anchors.find((a) => listIdOf(normalizeHref(a.getAttribute('href') ?? '')) === listId) ?? null;
  }
  const vid = videoIdOf(card.href);
  if (vid) {
    const hit = anchors.find((a) => (a.getAttribute('href') ?? '').includes(`v=${vid}`));
    if (hit) return hit;
  }
  return anchors[0];
}

/** The `list=` id inside an href — the identity of a playlist. */
export function listIdOf(href: string): string {
  const path = normalizeHref(href);
  if (!path) return '';
  try {
    return new URL(path, location.origin).searchParams.get('list') ?? '';
  } catch {
    return /list=([\w-]+)/.exec(path)?.[1] ?? '';
  }
}

/** Where the page was before a route change, so stale rows can be spotted. */
export interface PageSnap {
  url: string;
  rows: Set<Element>;
  /** First few visible track names — the page's content fingerprint. */
  titles: string;
}

function rowTitles(nodes: Element[]): string {
  return nodes
    .slice(0, 4)
    .map((n) => text(n, '.title', 'yt-formatted-string[data-title]'))
    .join('|');
}

export function pageSnapshot(): PageSnap {
  const rows = pageRows();
  return { url: location.pathname + location.search, rows: new Set(rows), titles: rowTitles(rows) };
}

/** True when the engine is already sitting on this exact page/playlist. */
export function onPage(path: string, listId: string): boolean {
  return location.pathname.startsWith(path) && (!listId || listIdOf(location.href) === listId);
}

/**
 * Waits until the engine page really is the one we asked for.
 *
 * YouTube changes the address first and swaps the content in a beat later, and
 * on a playlist → playlist jump the old rows are still mounted the whole time.
 * Scraping during that window shows the previous playlist's songs under the new
 * playlist's title, which reads as "it opened the wrong playlist". So: right
 * address, right `list=` id, and rows that are not the ones captured before the
 * click.
 */
export async function waitForPage(
  path: string,
  listId: string,
  snap: PageSnap,
  timeoutMs = 9000,
  requireFreshRows = true
): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  // The router needs a moment to move the address; while it has not moved we
  // cannot tell "same page" from "slow page" yet.
  const samePageOkAt = Date.now() + 900;
  const identicalIsFineAt = Date.now() + Math.round(timeoutMs * 0.7);
  for (;;) {
    if (location.pathname + location.search === snap.url) {
      if (Date.now() > samePageOkAt && liveRows().length > 0) return true;
    } else if (onPage(path, listId)) {
      // Only rows YouTube is actually showing count: the page we left is still
      // in the document, just hidden, and scraping it is the whole bug.
      const rows = pageRows();
      if (rows.length > 0) {
        const reused = rows.some((r) => snap.rows.has(r));
        // When the page type does not change (search → search) YouTube reuses
        // the very same row elements and only rebinds their data, so node
        // identity is not enough — the content on screen has to have changed.
        if (!reused || rowTitles(rows) !== snap.titles) return true;
        // Same content after most of the budget means the pages really are
        // identical; showing it beats stalling forever.
        if (Date.now() > identicalIsFineAt) return true;
      }
      // Artist / browse pages can be shelves with no track rows at all.
      if (!requireFreshRows && (rows.length > 0 || rendered(Array.from(document.querySelectorAll(CARD_SELECTOR_EXPORT))).length > 0)) return true;
    }
    if (Date.now() > until) return false;
    // Deliberately tight: this loop decides how long after YouTube commits a
    // route the new list appears, and the user feels every tick of it.
    await sleep(60);
  }
}

/** The heading YouTube itself shows for the loaded page, if it has one yet. */
export function pageHeading(): string {
  const candidates = rendered(
    Array.from(document.querySelectorAll('#heading, ytmusic-browse-response h1, ytmusic-playlist-detail-response h1, h1'))
  );
  for (const node of candidates) {
    const t = (node.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (t && t.length > 1 && t.length < 120) return t;
  }
  return '';
}

/** Matches one of YouTube's own sidebar rows ("Home", "Library", "History"). */
function findGuideEntry(path: string): HTMLElement | null {
  const base = `/${path.split('?')[0].replace(/^\/+/, '')}`;
  const labels = GUIDE_LABELS[base] ?? GUIDE_LABELS[base.replace(/\/[^/]+$/, '')];
  if (!labels) return null;
  const entries = Array.from(document.querySelectorAll('ytmusic-guide-entry-renderer')) as HTMLElement[];
  for (const entry of entries) {
    const text = (entry.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (labels.some((label) => text.toLowerCase() === label.toLowerCase())) {
      return (entry.querySelector('tp-yt-paper-item') as HTMLElement) ?? entry;
    }
  }
  return null;
}

/** The router-visible path of an href ("/playlist", no query). */
export function pathOf(href: string): string {
  const path = normalizeHref(href);
  if (!path) return '';
  try {
    return new URL(path, location.origin).pathname;
  } catch {
    return path.split('?')[0];
  }
}

/** Steps back through YouTube's SPA history without reloading. */
export function goBack(): boolean {
  if (history.length < 2) return false;
  history.back();
  return true;
}

export function waitFor(selector: string, timeoutMs = 6000): Promise<Element | null> {
  const found = document.querySelector(selector);
  if (found) return Promise.resolve(found);
  return new Promise((resolve) => {
    const stopAt = Date.now() + timeoutMs;
    const timer = window.setInterval(() => {
      const node = document.querySelector(selector);
      if (node) {
        window.clearInterval(timer);
        resolve(node);
      } else if (Date.now() > stopAt) {
        window.clearInterval(timer);
        resolve(null);
      }
    }, 250);
  });
}

/** Waits until the single-page router reaches `prefix` (avoids scraping a stale page). */
export function waitForPath(prefix: string, timeoutMs = 8000, exact = false): Promise<boolean> {
  const match = () => (exact ? location.pathname === prefix : location.pathname.startsWith(prefix));
  if (match()) return Promise.resolve(true);
  return new Promise((resolve) => {
    const stopAt = Date.now() + timeoutMs;
    const timer = window.setInterval(() => {
      if (match()) {
        window.clearInterval(timer);
        resolve(true);
      } else if (Date.now() > stopAt) {
        window.clearInterval(timer);
        resolve(false);
      }
    }, 200);
  });
}

/** The library landing page groups everything: ask for the Playlists tab. */
export async function showPlaylistsTab(timeoutMs = 4000): Promise<void> {
  if (document.querySelector('a[href*="playlist?list="]')) return;
  const stopAt = Date.now() + timeoutMs;
  while (Date.now() < stopAt) {
    const chip = Array.from(
      document.querySelectorAll('ytmusic-chip-cloud-chip-renderer, #chips ytmusic-toggle-button-renderer, tp-yt-paper-tab')
    ).find((c) => /^playlists$/i.test((c.textContent ?? '').trim()));
    if (chip) {
      const inner = chip.querySelector('button, a') as HTMLElement | null;
      const target = (inner ?? chip) as HTMLElement;
      target.click();
      await sleep(900);
      return;
    }
    await sleep(400);
  }
}

/**
 * Types into YouTube Music's own search box and presses Enter. Polymer binds the
 * input's value through a property setter, so a plain assignment is ignored —
 * the native setter has to be called for the component to notice the query.
 */
export function search(query: string): boolean {
  const box = document.querySelector('ytmusic-search-box');
  const input = (box?.querySelector('#input, #search, input') ?? document.querySelector('input#search')) as
    | HTMLInputElement
    | null;
  if (!input) return false;
  input.focus();
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
  if (setter) setter.call(input, query);
  else input.value = query;
  input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  const key = {
    key: 'Enter',
    code: 'Enter',
    keyCode: 13,
    which: 13,
    bubbles: true,
    composed: true,
    cancelable: true,
  } as KeyboardEventInit;
  input.dispatchEvent(new KeyboardEvent('keydown', key));
  input.dispatchEvent(new KeyboardEvent('keypress', key));
  input.dispatchEvent(new KeyboardEvent('keyup', key));
  return true;
}

// --- scraping -------------------------------------------------------------
/** Song rows on the currently loaded engine page (search, playlist, home). */
export function scrapeSongs(): Card[] {
  const nodes = pageRows();
  const out: Card[] = [];
  for (const node of nodes) {
    const title = text(node, '.title', 'yt-formatted-string[data-title]', '.data__title--regular');
    if (!title) continue;
    out.push({
      kind: 'song',
      title,
      sub: text(node, '.subtitle', '.byline', '.data__subtitle', 'yt-formatted-string.subtitle'),
      meta:
        text(node, '#duration', 'span[aria-label="Duration"]', '.track-duration', '.second-line') ||
        text(node, '.data') ||
        text(node, '.index'),
      art: imgSrc(node),
      href: normalizeHref(node.querySelector('a[href]')?.getAttribute('href') ?? ''),
      node,
    });
  }
  return out;
}

/**
 * Up-next queue rows (YouTube's own queue surface), mapped exactly like
 * scrapeSongs so the phone bridge can show the real queue the PC is playing
 * from. Empty when the queue panel has never been opened — YouTube only
 * mounts `ytmusic-player-queue` lazily.
 */
export function queueSongs(): Card[] {
  const out: Card[] = [];
  for (const node of liveRows().filter(isQueueRow)) {
    const title = text(node, '.title', 'yt-formatted-string[data-title]', '.data__title--regular');
    if (!title) continue;
    out.push({
      kind: 'song',
      title,
      sub: text(node, '.subtitle', '.byline', '.data__subtitle', 'yt-formatted-string.subtitle'),
      meta:
        text(node, '#duration', 'span[aria-label="Duration"]', '.track-duration', '.second-line') ||
        text(node, '.data') ||
        text(node, '.index'),
      art: imgSrc(node) || artFromHref(normalizeHref(node.querySelector('a[href]')?.getAttribute('href') ?? '')),
      href: normalizeHref(node.querySelector('a[href]')?.getAttribute('href') ?? ''),
      node,
    });
  }
  return out;
}

/** A card flattened for the phone bridge — everything except the live DOM node. */
export interface BridgeCard {
  kind: string;
  title: string;
  sub: string;
  meta: string;
  art: string;
  href: string;
}

export interface BridgeState {
  ts: number;
  view: string;
  now: TrackMeta | null;
  playlists: BridgeCard[];
  shelves: BridgeCard[];
  queue: BridgeCard[];
  rows: BridgeCard[];
  /** Shuffle / repeat state so the phone can mirror the PC's toggles. */
  shuffleOn: boolean;
  repeat: string;
}

function flattenCard(c: Card): BridgeCard {
  return { kind: c.kind, title: c.title, sub: c.sub, meta: c.meta, art: c.art, href: c.href };
}

/**
 * Full snapshot for the phone bridge (pc_host reads it from a file the main
 * process writes and relays it to the phone). Every scrape is isolated: a
 * half-loaded page must never break the whole frame, so each part degrades to
 * an empty list on its own.
 */
export function bridgeState(): BridgeState {
  const safe = (fn: () => Card[], cap: number): BridgeCard[] => {
    try {
      return fn().slice(0, cap).map(flattenCard);
    } catch {
      return [];
    }
  };
  let now: TrackMeta | null = null;
  try {
    now = meta();
  } catch {
    now = null;
  }
  let shuffleOn = false;
  let repeat = 'off';
  try {
    shuffleOn = shuffleState() === 'on';
  } catch {
    /* player bar mid-render */
  }
  try {
    repeat = repeatMode().replace('repeat ', '') || 'off';
  } catch {
    /* player bar mid-render */
  }
  return {
    ts: Date.now(),
    view: location.pathname + location.search,
    now,
    playlists: safe(() => scrapeLibraryLinks(), 120),
    shelves: safe(() => scrapeShelves().filter((c) => c.kind !== 'song'), 48),
    queue: safe(() => queueSongs(), 60),
    rows: safe(() => scrapeSongs(), 80),
    shuffleOn,
    repeat,
  };
}

/** Playlist / album / browse cards (used for the sidebar and Home shelves). */
export function scrapeShelves(): Card[] {
  const out: Card[] = [];
  const seen = new Set<string>();
  for (const node of rendered(Array.from(document.querySelectorAll(CARD_SELECTOR)))) {
    const anchors = Array.from(node.querySelectorAll('a[href]')) as HTMLAnchorElement[];
    const anchor = node.tagName === 'A' ? (node as HTMLAnchorElement) : anchors[0];
    const href = normalizeHref(anchor?.getAttribute('href') ?? '');
    if (!href) continue;
    if (!(href.includes('playlist') || href.includes('/browse') || href.includes('/search'))) continue;
    const anchorText = anchors
      .map((a) => (a.textContent ?? '').trim())
      .filter(Boolean)
      .join(' · ');
    const title = text(node, '.title', 'yt-formatted-string', 'span') || anchorText;
    if (!title || title.length < 2) continue;
    const key = href + '|' + title;
    if (seen.has(key)) continue;
    seen.add(key);
    // Card art often lives one level up (the shelf item wraps the anchor).
    const artUrl =
      imgSrc(node) ||
      imgSrc(node.parentElement) ||
      imgSrc(anchor?.parentElement ?? null) ||
      artFromHref(href);
    out.push({
      kind: href.includes('playlist') ? 'playlist' : 'album',
      title,
      sub: text(node, '.subtitle', '.byline', 'span[data-type]'),
      meta: text(node, '.data', '.second-line'),
      art: artUrl,
      href,
      node,
    });
  }
  return out;
}

/** Sidebar/library links: playlists the account actually owns or saved. */
export function scrapeLibraryLinks(): Card[] {
  const scope = document.querySelector(
    'ytmusic-navigation-option-renderer, #navigation-options, ytmusic-multi-page-navigation-drawer'
  );
  const roots = scope
    ? Array.from(scope.querySelectorAll('a[href]'))
    : Array.from(document.querySelectorAll('a[href*="playlist"]'));
  const out: Card[] = [];
  const seen = new Set<string>();
  for (const a of roots as HTMLAnchorElement[]) {
    const href = normalizeHref(a.getAttribute('href') ?? '');
    if (!href.includes('playlist') && !href.includes('/library')) continue;
    const title = (a.querySelector('span, yt-formatted-string')?.textContent ?? a.textContent ?? '').trim();
    if (!title) continue;
    if (seen.has(href)) continue;
    seen.add(href);
    out.push({ kind: 'playlist', title, sub: '', meta: '', art: imgSrc(a), href, node: a });
  }
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Opens YouTube Music's own "Save to playlist" dialog for the current track:
 * player-bar Action menu → "Save to playlist". Returns the dialog element.
 */
async function openSaveDialog(): Promise<Element | null> {
  const trigger =
    barButton('button[aria-label="Action menu"]') ||
    barButton('#menu-button button') ||
    barButton('ytmusic-menu-button-renderer button');
  if (!trigger) return null;
  trigger.click();
  if (!(await waitFor('ytmusic-menu-popup-renderer [role="menuitem"]', 2000))) return null;
  const item = Array.from(document.querySelectorAll('ytmusic-menu-popup-renderer [role="menuitem"]')).find((i) =>
    /save to playlist/i.test((i.getAttribute('aria-label') ?? '') + (i.textContent ?? ''))
  ) as HTMLElement | undefined;
  if (!item) {
    document.body.click();
    return null;
  }
  item.click();
  const option = await waitFor('tp-yt-paper-dialog ytmusic-playlist-add-to-option-renderer', 3500);
  return option?.closest('tp-yt-paper-dialog') ?? null;
}

function closeSaveDialog(dialog: Element | null): void {
  if (!dialog?.isConnected) return;
  const dismiss = Array.from(dialog.querySelectorAll('button')).find((b) =>
    /dismiss|close|done/i.test((b.getAttribute('aria-label') ?? '') + (b.textContent ?? ''))
  ) as HTMLElement | undefined;
  if (dismiss) dismiss.click();
  else document.body.click();
}

/** Dialog rows announce themselves as "Leanin' 81 tracks" — keep the name. */
function playlistNameOf(option: Element): string {
  const label = (option.getAttribute('aria-label') ?? option.textContent ?? '').replace(/\s+/g, ' ').trim();
  return label.replace(/\s+\d+\s+(songs|tracks|items|videos)$/i, '').trim();
}

/**
 * The account's playlists. The save dialog lists them all, so when something is
 * loaded we read them there — no navigation, no interruption. Otherwise the
 * library page is nudged open (SPA navigation, playback keeps running).
 */
export async function listPlaylists(): Promise<Array<{ id: string; title: string }>> {
  const dialog = await openSaveDialog();
  if (dialog) {
    const out: Array<{ id: string; title: string }> = [];
    for (const option of Array.from(dialog.querySelectorAll('ytmusic-playlist-add-to-option-renderer'))) {
      const title = playlistNameOf(option);
      if (title) out.push({ id: title, title });
    }
    closeSaveDialog(dialog);
    if (out.length) return out;
  }

  const back = location.pathname + location.search;
  if (!location.pathname.startsWith('/library')) {
    goto('/library/playlists');
    await waitForPath('/library', 6000);
    await showPlaylistsTab();
    await waitFor(CARD_SELECTOR, 6000);
    await sleep(700);
  }
  const out: Array<{ id: string; title: string }> = [];
  const seen = new Set<string>();
  for (const node of Array.from(document.querySelectorAll(CARD_SELECTOR))) {
    const anchors = Array.from(node.querySelectorAll('a[href]')) as HTMLAnchorElement[];
    const anchor = node.tagName === 'A' ? (node as HTMLAnchorElement) : anchors[0];
    const match = /[?&]list=([A-Za-z0-9_-]{10,})/.exec(anchor?.getAttribute('href') ?? '');
    if (!match) continue;
    const title =
      text(node, '.title', 'yt-formatted-string', 'span') ||
      anchors.map((a) => (a.textContent ?? '').trim()).filter(Boolean).join(' · ');
    if (!title || seen.has(match[1])) continue;
    seen.add(match[1]);
    out.push({ id: match[1], title });
  }
  if (back !== location.pathname + location.search) goto(back);
  return out;
}

/**
 * Adds the track YouTube Music is currently playing to a playlist by driving the
 * engine's own Save-to-playlist dialog. Everything happens in the hidden page,
 * so our glass confirmation is the only thing the user sees.
 */
export async function saveToPlaylist(playlistTitle: string): Promise<boolean> {
  const want = playlistTitle.trim().toLowerCase();
  if (!want) return false;
  const dialog = await openSaveDialog();
  if (!dialog) return false;

  const options = Array.from(dialog.querySelectorAll('ytmusic-playlist-add-to-option-renderer'));
  const row =
    options.find((o) => playlistNameOf(o).toLowerCase() === want) ??
    options.find((o) => playlistNameOf(o).toLowerCase().includes(want));
  if (!row) {
    closeSaveDialog(dialog);
    return false;
  }

  const clickable = (
    row.matches('button, a, [role="checkbox"], [role="menuitem"]')
      ? row
      : row.querySelector('button, a, [role="checkbox"], [role="menuitem"]') ?? row
  ) as HTMLElement;
  clickable.click();
  await sleep(450);
  closeSaveDialog(dialog);
  // The row re-renders when the save lands, so the click itself is the signal.
  return true;
}

/** 11-character video id out of a watch href (relative or absolute). */
export function videoIdOf(href: string): string {
  const m = /[?&]v=([A-Za-z0-9_-]{11})/.exec(href ?? '');
  return m ? m[1] : '';
}

/**
 * Can this card start right now? A cached row from a list that has not been
 * loaded into the engine yet has no live anchor, and clicking it would fall
 * through to a URL navigation (which reloads the page and stops the music).
 */
export function canPlayNow(card: Card): boolean {
  const id = videoIdOf(card.href);
  if (id && document.querySelector(`ytmusic-app a.yt-simple-endpoint[href*="v=${id}"]`)) return true;
  const node = card.node;
  return !!node && node.isConnected && !!node.querySelector('a.yt-simple-endpoint[href*="watch"]');
}

/**
 * Plays a scraped card.
 *
 * Songs start by clicking the engine's own endpoint anchor for that exact video:
 * YouTube Music intercepts those clicks, queues the right track and stays on the
 * page. Clicking a row container instead plays the shelf's first track, and
 * driving the URL ourselves would reload the document (which restarts the
 * backdrop and costs a second), so the live anchor is always preferred.
 */
export function playCard(card: Card): boolean {
  if (card.kind === 'song') {
    const id = videoIdOf(card.href);
    if (id) {
      const live = document.querySelector(
        `ytmusic-app a.yt-simple-endpoint[href*="v=${id}"]`
      ) as HTMLAnchorElement | null;
      if (live) {
        live.click();
        return true;
      }
    }
    const inNode = card.node?.querySelector?.('a.yt-simple-endpoint[href*="watch"]') as HTMLElement | null;
    if (inNode) {
      inNode.click();
      return true;
    }
    // Nothing on the page matches any more: route through the app as a last resort.
    const href = normalizeHref(card.href);
    if (href.includes('v=')) {
      goto(href);
      return true;
    }
    return false;
  }

  if (!card.node) return false;
  const play = card.node.querySelector(
    'ytmusic-play-button-renderer, #play-button, button[aria-label^="Play"]'
  ) as HTMLElement | null;
  (play ?? (card.node as HTMLElement)).click();
  return true;
}

// ---------------------------------------------------------------------------
// Per-row actions — what the right-click menu drives.
//
// There is no supported API for "play next" or "add to queue" in this page, and
// inventing one (calling into YouTube's internals, or re-issuing a watch URL)
// either breaks on their next deploy or reloads the document and stops the
// music. So the shell presses exactly the buttons a person would press: the
// row's own Action menu, in the hidden engine page. Labels are matched rather
// than assumed, because YouTube renames these entries between releases.
// ---------------------------------------------------------------------------

export interface RowActionResult {
  ok: boolean;
  message: string;
}

/** The row on the engine page for this card; cached cards can be detached. */
function liveRowFor(card: Card): Element | null {
  const id = videoIdOf(card.href);
  if (id) {
    const match = (r: Element) => r.matches(`a[href*="v=${id}"]`) || !!r.querySelector(`a[href*="v=${id}"]`);
    // Queue rows are included here on purpose: a queued track is only reachable
    // through the up-next surface, which pageRows() deliberately hides.
    const row = [...pageRows(), ...liveRows().filter(isQueueRow)].find(match);
    if (row) return row;
  }
  const node = card.node;
  return node && node.isConnected && rendered([node]).length > 0 ? node : null;
}

/** Opens a row's own Action menu. True when a menu is actually on screen. */
async function openRowMenu(row: Element): Promise<boolean> {
  const trigger = (row.querySelector('button[aria-label="Action menu"]') ??
    row.querySelector('ytmusic-menu-button-renderer button, #menu-button button, #button') ??
    row.querySelector('ytmusic-menu-renderer button, ytmusic-menu-button-renderer')) as HTMLElement | null;
  if (!trigger) return false;
  trigger.click();
  // Poll for a *visible* popup: the popup from a previous action often stays in
  // the document, hidden, and a single querySelector would find that one.
  const until = Date.now() + 2000;
  for (;;) {
    if (menuEntries().length > 0) return true;
    if (Date.now() > until) return false;
    await sleep(80);
  }
}

/** Menu entries on screen right now (a previous popup can linger in the DOM). */
function menuEntries(): Element[] {
  return rendered(Array.from(document.querySelectorAll('ytmusic-menu-popup-renderer [role="menuitem"]')));
}

function closeMenus(): void {
  try {
    document.body.click();
  } catch {
    /* page is mid-navigation; the popup closes itself */
  }
}

/** Clicks the first visible menu entry matching, and returns its label. */
async function clickMenuEntry(pattern: RegExp, timeoutMs = 1500): Promise<string> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const hit = menuEntries().find((i) => pattern.test(`${i.getAttribute('aria-label') ?? ''} ${i.textContent ?? ''}`));
    if (hit) {
      const label = `${i2s(hit.getAttribute('aria-label'))} ${i2s(hit.textContent)}`.replace(/\s+/g, ' ').trim();
      (hit as HTMLElement).click();
      return label;
    }
    if (Date.now() > until) return '';
    await sleep(90);
  }
}

function i2s(value: string | null | undefined): string {
  return value ?? '';
}

/**
 * "Play next" / "Add to queue" for one specific row.
 */
export async function rowQueueAction(card: Card, action: 'play-next' | 'add-to-queue'): Promise<RowActionResult> {
  const nice = action === 'play-next' ? 'Play next' : 'Add to queue';
  const row = liveRowFor(card);
  if (!row) return { ok: false, message: `"${card.title}" is not on the page any more.` };
  if (!(await openRowMenu(row))) return { ok: false, message: 'That row has no menu.' };
  const label = await clickMenuEntry(action === 'play-next' ? /play next/i : /add to queue/i);
  if (!label) {
    closeMenus();
    return { ok: false, message: `YouTube does not offer "${nice}" for that row.` };
  }
  await sleep(320);
  return { ok: true, message: action === 'play-next' ? `Playing "${card.title}" next` : `Queued "${card.title}"` };
}

/**
 * "Remove from queue". YouTube only offers this entry on rows that are actually
 * sitting in the up-next queue, so that is the only label we will ever click:
 * the neighbouring "Remove from playlist" deletes a track out of someone's
 * library, and one probe clicked it by accident. Being precise here is the whole
 * safety property of this action.
 *
 * Verified against the live page (scripts/probe-queue*.js, probe-cleanup3): this
 * build of YouTube Music keeps ytmusic-player-queue#queue empty and renders no
 * queue rows even on /watch, so the entry usually is not offered at all. That is
 * YouTube's, not something to work around by clicking the playlist entry — a
 * wrong click there destroys library data, so we say what happened instead.
 */
export async function removeFromQueue(card: Card): Promise<RowActionResult> {
  const id = videoIdOf(card.href);
  const title = card.title.trim().toLowerCase();
  const candidates: Element[] = [];
  // 1. anything sitting in the up-next surface,
  candidates.push(
    ...Array.from(
      document.querySelectorAll(
        'ytmusic-player-queue ytmusic-responsive-list-item-renderer, ytmusic-player-queue ytmusic-data-bound-list-item-renderer, ytmusic-player-queue ytmusic-song-renderer'
      )
    )
  );
  // 2. then the same video on the page we are looking at.
  if (id) {
    candidates.push(
      ...pageRows().filter((r) => r.matches(`a[href*="v=${id}"]`) || !!r.querySelector(`a[href*="v=${id}"]`))
    );
  }
  candidates.push(...pageRows().filter((r) => (text(r, '.title', 'yt-formatted-string') || '').trim().toLowerCase() === title));

  const tried = new Set<Element>();
  for (const row of candidates) {
    if (!row.isConnected || tried.has(row)) continue;
    tried.add(row);
    if (!(await openRowMenu(row))) continue;
    const label = await clickMenuEntry(/remove from queue/i, 900);
    if (!label) {
      closeMenus();
      continue;
    }
    await sleep(350);
    return { ok: true, message: `Removed "${card.title}" from the queue` };
  }
  return { ok: false, message: `"${card.title}" is not in the up-next queue — YouTube is not showing it there.` };
}

/**
 * Adds *this row* — not the track that happens to be playing — to a named
 * playlist, through the row's own Save-to-playlist dialog.
 */
export async function saveRowToPlaylist(card: Card, playlistTitle: string): Promise<boolean> {
  const want = playlistTitle.trim().toLowerCase();
  if (!want) return false;
  const row = liveRowFor(card);
  if (!row) return false;
  if (!(await openRowMenu(row))) return false;
  if (!(await clickMenuEntry(/save to playlist/i))) {
    closeMenus();
    return false;
  }
  const option = await waitFor('tp-yt-paper-dialog ytmusic-playlist-add-to-option-renderer', 3500);
  const dialog = option?.closest('tp-yt-paper-dialog') ?? null;
  if (!dialog) return false;

  const options = Array.from(dialog.querySelectorAll('ytmusic-playlist-add-to-option-renderer'));
  const hit =
    options.find((o) => playlistNameOf(o).toLowerCase() === want) ??
    options.find((o) => playlistNameOf(o).toLowerCase().includes(want));
  if (!hit) {
    closeSaveDialog(dialog);
    return false;
  }
  const clickable = (
    hit.matches('button, a, [role="checkbox"], [role="menuitem"]')
      ? hit
      : hit.querySelector('button, a, [role="checkbox"], [role="menuitem"]') ?? hit
  ) as HTMLElement;
  clickable.click();
  await sleep(450);
  closeSaveDialog(dialog);
  return true;
}
