// ---------------------------------------------------------------------------
// shell.ts — the 100% custom VisionOS glass player.
//
// Nothing browser-like is ever shown: the YouTube Music page sits behind
// display:none and only acts as the playback/library/search engine (engine.ts).
// Everything the user sees — top bar, sidebar, hero stage, cards, modals,
// toasts — is built here out of plain DOM nodes.
// ---------------------------------------------------------------------------
import { ipcRenderer } from 'electron';
import { ICON, clone } from './icons';
import { VisualizerScrubber } from './visualizer';
import * as engine from './engine';
import type { Card } from './engine';
import { MediaLayer } from './medialayer';

export type Mode = 'full' | 'widget';
type TabId = 'backgrounds' | 'themes' | 'audio' | 'general';
type ViewId = 'home' | 'listen' | 'library' | 'search' | 'playlist';

interface AudioApi {
  setBand(index: number, gainDb: number): void;
  listDevices(): Promise<MediaDeviceInfo[]>;
  setSink(deviceId: string): Promise<boolean>;
  levels(out: Uint8Array): boolean;
}

function el<T extends HTMLElement = HTMLDivElement>(tag: string, cls = '', text = ''): T {
  const e = document.createElement(tag) as T;
  if (cls) e.className = cls;
  if (text) e.appendChild(document.createTextNode(text));
  return e;
}

function btn(cls: string, label: string, icon: SVGElement | null, onClick: () => void, title = ''): HTMLButtonElement {
  const b = document.createElement('button');
  b.className = cls;
  if (title) b.title = title;
  b.setAttribute('aria-label', title || label);
  if (icon) b.appendChild(clone(icon));
  if (label) {
    const span = document.createElement('span');
    span.className = 'ys-btn-label';
    span.textContent = label;
    b.appendChild(span);
  }
  b.addEventListener('click', onClick);
  return b;
}

function fmt(t: number): string {
  if (!Number.isFinite(t) || t <= 0) return '0:00';
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** What the playlist picker is saving: the current track, or a right-clicked row. */
interface SaveTarget {
  title: string;
  run: (playlistTitle: string) => Promise<boolean>;
}

export class Shell {
  private mode: Mode = 'full';
  private tab: TabId = 'backgrounds';
  private view: ViewId = 'home';
  private lastSongKey = '';
  private pendingKey = '';
  private pendingTicks = 0;
  private pendingArt: Array<{ box: HTMLDivElement; node: Element; href: string }> = [];

  private shell!: HTMLDivElement;
  private topbar!: HTMLDivElement;
  private searchInput!: HTMLInputElement;
  private side!: HTMLDivElement;
  private main!: HTMLDivElement;
  private hero!: HTMLDivElement;
  private heroArt!: HTMLImageElement;
  private heroArtKey = '';
  private heroPickTitle = '';
  private heroPickUntil = 0;
  private railOn = false;

  // Frosted-glass settings for the UI itself (never the background video).
  private glassAlpha = 1;
  private glassBlur = 22;
  private glassUserBlur = false;
  private glassAlphaSlider!: HTMLInputElement;
  private glassAlphaValue!: HTMLSpanElement;
  private glassBlurSlider!: HTMLInputElement;
  private glassBlurValue!: HTMLSpanElement;
  private heroTitle!: HTMLDivElement;
  private heroArtist!: HTMLDivElement;
  private playBtn!: HTMLButtonElement;
  private likeBtn!: HTMLButtonElement;
  private playlistBtn!: HTMLButtonElement;
  private savePlaylistName = '';
  private saveSelect?: HTMLSelectElement;
  private saveTargetsBusy = false;
  private savePicker?: HTMLDivElement;
  private shuffleBtn!: HTMLButtonElement;
  private shuffleOn = false;
  private repeatBtn!: HTMLButtonElement;
  private volumeInput!: HTMLInputElement;
  private volumeValue!: HTMLSpanElement;
  /** Last volume the user picked; YouTube Music rewrites the element's volume
   *  on its own (at track boundaries and even mid-track), so this is the single
   *  source of truth, re-asserted whenever the element diverges. null until a
   *  saved value is found or the first playing track is seen. */
  private userVol: number | null = null;
  private vizWrap!: HTMLDivElement;
  private viz!: VisualizerScrubber;
  private viewTitle!: HTMLDivElement;
  private viewSub!: HTMLDivElement;
  private grid!: HTMLDivElement;
  private card!: HTMLDivElement;
  private cardArt!: HTMLImageElement;
  private cardTitle!: HTMLDivElement;
  private cardArtist!: HTMLDivElement;
  private cardFill!: HTMLDivElement;
  private cardNow!: HTMLSpanElement;
  private cardDur!: HTMLSpanElement;
  private cardPlay!: HTMLButtonElement;
  private modalBackdrop!: HTMLDivElement;
  private modalTitle!: HTMLDivElement;
  private videoGrid!: HTMLDivElement;
  private themeGrid!: HTMLDivElement;
  private sinkSelect!: HTMLSelectElement;
  private bgHint!: HTMLDivElement;
  private shuffleSwitch!: HTMLButtonElement;
  private videoSwitch!: HTMLButtonElement;
  private speedBtns: HTMLButtonElement[] = [];
  private accountState!: HTMLDivElement;
  private hubState!: HTMLSpanElement;
  private hubToggleBtn!: HTMLButtonElement;
  private hubRunning = false;
  private toastEl!: HTMLDivElement;
  private toastText!: HTMLDivElement;
  private toastTimer = 0;
  private loginBar!: HTMLDivElement;

  /**
   * Last scrape per destination. YouTube needs 1.2–1.6 s to commit a route, so
   * a page we have already seen is painted from here the instant it is tapped
   * and quietly replaced once the engine catches up.
   */
  private pageCache = new Map<string, { title: string; sub: string; cards: Card[]; at: number }>();
  /** The grid currently shows cached rows for a page that is still loading. */
  private provisional = false;
  /** Track picked from provisional rows; played as soon as the page is real. */
  private pendingPlay: Card | null = null;
  /** Right-click menu (one at a time) and the row it belongs to. */
  private ctxMenu?: HTMLDivElement;
  private ctxCard: Card | null = null;
  /** First-run frosted welcome card. */
  private welcomeCard?: HTMLDivElement;

  constructor(private media: MediaLayer, private audio: AudioApi) {}

  // ---- construction -------------------------------------------------------
  build(): void {
    this.restoreGlass();
    this.buildShell();
    this.buildWidgetCard();
    this.buildModals();
    this.buildToast();
    this.buildLoginBar();
    this.media.onChange((name) => this.markActiveVideo(name));
  }

  // ---- UI glass (opacity / blur of our panels, never the video) -----------
  private restoreGlass(): void {
    try {
      const alpha = Number(localStorage.getItem('ys-glass-alpha'));
      if (Number.isFinite(alpha) && alpha > 0) this.glassAlpha = Math.min(1, alpha);
      const blur = Number(localStorage.getItem('ys-glass-blur'));
      if (Number.isFinite(blur) && blur >= 0) {
        // Frosted glass stops reading as glass below a few pixels, so even a
        // saved preference keeps a small amount of blur.
        this.glassBlur = Math.max(6, Math.round(blur));
        this.glassUserBlur = true;
      }
    } catch {
      /* storage unavailable: keep defaults */
    }
    this.glassBlur = this.glassUserBlur ? this.glassBlur : this.readThemeBlur();
    this.applyGlass();
  }

  private saveGlass(): void {
    try {
      localStorage.setItem('ys-glass-alpha', String(this.glassAlpha));
      localStorage.setItem('ys-glass-blur', String(this.glassBlur));
    } catch {
      /* not fatal */
    }
  }

  private readThemeBlur(): number {
    const raw = getComputedStyle(document.documentElement).getPropertyValue('--glass-blur').trim();
    const px = Number.parseFloat(raw);
    // A theme may ask for no blur at all; completely unfrosted panels read as
    // flat rectangles, so the shell keeps a minimum amount of frost.
    return Number.isFinite(px) ? Math.max(12, Math.round(px)) : 22;
  }

  private applyGlass(): void {
    const root = document.documentElement;
    root.style.setProperty('--ys-glass-alpha', String(this.glassAlpha));
    // Always write the blur explicitly: the CSS fallback would be the theme's
    // own --glass-blur, which some themes set to (almost) nothing.
    root.style.setProperty('--ys-glass-blur', `${this.glassBlur}px`);
  }

  /** The preload calls this after a theme stylesheet lands. */
  themeApplied(): void {
    if (this.glassUserBlur) return;
    this.glassBlur = this.readThemeBlur();
    if (this.glassBlurSlider) this.glassBlurSlider.value = String(this.glassBlur);
    if (this.glassBlurValue) this.glassBlurValue.textContent = `${this.glassBlur}px`;
  }

  // ---- add to playlist ----------------------------------------------------
  /**
   * The transport button. With a target chosen in Settings it saves straight
   * into that playlist; otherwise the glass picker asks which one.
   */
  private async saveCurrentTrack(): Promise<void> {
    const playing = engine.meta();
    if (!playing || !playing.title || playing.title === 'Not playing') {
      this.toast('Nothing is playing to add');
      return;
    }
    if (this.savePlaylistName) {
      this.toast(`Adding “${playing.title}” to ${this.savePlaylistName}…`);
      const ok = await engine.saveToPlaylist(this.savePlaylistName);
      this.toast(ok ? `Added “${playing.title}” to ${this.savePlaylistName}` : 'YouTube did not accept the save');
      return;
    }
    await this.openSavePicker();
  }

  /** Fills the Settings dropdown with the account's playlists. */
  async refreshSaveTargets(): Promise<void> {
    if (!this.saveSelect || this.saveTargetsBusy) return;
    this.saveTargetsBusy = true;
    this.saveSelect.disabled = true;
    this.toast('Reading your playlists…');
    const lists = await engine.listPlaylists();
    this.saveTargetsBusy = false;
    this.saveSelect.disabled = false;
    this.saveSelect.length = 0;
    this.saveSelect.append(new Option('Ask me each time', ''));
    for (const item of lists) this.saveSelect.append(new Option(item.title, item.title));
    const keep = lists.some((l) => l.title === this.savePlaylistName) ? this.savePlaylistName : '';
    this.saveSelect.value = keep;
    if (lists.length === 0) this.toast('No playlists found — sign in first');
  }

  /** Our glass playlist picker; the save itself runs in the hidden page. */
  private async openSavePicker(target?: SaveTarget): Promise<void> {
    if (this.savePicker) return;
    const who: SaveTarget = target ?? {
      title: engine.meta()?.title ?? '',
      run: (playlistTitle: string) => engine.saveToPlaylist(playlistTitle),
    };
    if (!who.title || who.title === 'Not playing') {
      this.toast('Nothing is playing to add');
      return;
    }
    this.toast('Reading your playlists…');
    const lists = await engine.listPlaylists();
    if (lists.length === 0) {
      this.toast('No playlists found — sign in from Settings');
      return;
    }
    const backdrop = el('div', 'ys-picker-backdrop open');
    const box = el('div', 'ys-picker');
    box.appendChild(el('div', 'ys-picker-title', 'Add to a playlist'));
    box.appendChild(el('div', 'ys-picker-sub', who.title));

    const list = el('div', 'ys-picker-list');
    for (const item of lists) {
      list.appendChild(
        btn('ys-picker-item', item.title, ICON.library, () => {
          this.closeSavePicker();
          void who.run(item.title).then((ok) => {
            this.toast(ok ? `Added “${who.title}” to ${item.title}` : 'YouTube did not accept the save');
          });
        }, `Add to ${item.title}`)
      );
    }

    const foot = el('div', 'ys-picker-foot');
    foot.appendChild(btn('ys-action', 'Cancel', null, () => this.closeSavePicker(), 'Cancel'));
    box.append(list, foot);
    backdrop.appendChild(box);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) this.closeSavePicker();
    });
    document.body.appendChild(backdrop);
    this.savePicker = backdrop;
  }

  private closeSavePicker(): void {
    this.savePicker?.remove();
    this.savePicker = undefined;
  }

  // ---- right-click menu on a song ----------------------------------------
  //
  // The four things people ask for first — play next, queue it, take it back out
  // of the queue, keep it forever — are all things YouTube Music can already do
  // to that exact row. The menu below just opens the door to them; the engine
  // module presses the row's own buttons in the hidden page, so what happens is
  // identical to doing it by hand on the YouTube Music site.

  private ctxAway?: (e: MouseEvent) => void;
  private ctxKey?: (e: KeyboardEvent) => void;

  private onContext(e: MouseEvent, card: Card): void {
    e.preventDefault();
    e.stopPropagation();
    const isSong = card.kind === 'song' || /watch\?v=/.test(card.href);
    if (!isSong) {
      this.toast('Right-click actions are for songs');
      return;
    }
    this.showContextMenu(e.clientX, e.clientY, card);
  }

  private showContextMenu(x: number, y: number, card: Card): void {
    this.closeContextMenu();

    const menu = el('div', 'ys-menu');
    menu.setAttribute('role', 'menu');

    const head = el('div', 'ys-menu-head');
    head.appendChild(el('span', 'ys-menu-title', card.title));
    const who = card.sub || card.meta;
    if (who) head.appendChild(el('span', 'ys-menu-sub', who));
    menu.appendChild(head);

    const item = (label: string, icon: SVGElement | null, hint: string, run: () => void): void => {
      const b = btn('ys-menu-item', label, icon, run, hint);
      b.setAttribute('role', 'menuitem');
      menu.appendChild(b);
    };

    item('Play next', ICON.next, 'Play this right after the current track', () =>
      void this.rowAction(card, 'play-next')
    );
    item('Add to queue', ICON.playlist, 'Play it after everything already queued', () =>
      void this.rowAction(card, 'add-to-queue')
    );
    item('Remove from queue', ICON.remove, 'Take it out of the up-next list', () =>
      void this.removeRow(card)
    );
    item('Add to playlist', ICON.library, 'Keep it in one of your playlists', () =>
      void this.saveCardToPlaylist(card)
    );

    document.body.appendChild(menu);
    // The menu is small, but near an edge it has to flip inside the window.
    const box = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(12, Math.min(x, window.innerWidth - box.width - 12))}px`;
    menu.style.top = `${Math.max(12, Math.min(y, window.innerHeight - box.height - 12))}px`;
    this.ctxMenu = menu;
    this.ctxCard = card;

    // Attached a tick later, so the very right-click that opened this menu does
    // not also count as the click that closes it.
    window.setTimeout(() => {
      if (!this.ctxMenu) return;
      this.ctxAway = (ev: MouseEvent) => {
        if (!this.ctxMenu?.contains(ev.target as Node)) this.closeContextMenu();
      };
      this.ctxKey = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape') this.closeContextMenu();
      };
      window.addEventListener('pointerdown', this.ctxAway, true);
      window.addEventListener('keydown', this.ctxKey, true);
    }, 0);
  }

  private closeContextMenu(): void {
    if (this.ctxAway) window.removeEventListener('pointerdown', this.ctxAway, true);
    if (this.ctxKey) window.removeEventListener('keydown', this.ctxKey, true);
    this.ctxAway = undefined;
    this.ctxKey = undefined;
    this.ctxMenu?.remove();
    this.ctxMenu = undefined;
    this.ctxCard = null;
  }

  private async rowAction(card: Card, action: 'play-next' | 'add-to-queue'): Promise<void> {
    this.markStarting(card);
    const result = await engine.rowQueueAction(card, action);
    this.toast(result.message);
  }

  private async removeRow(card: Card): Promise<void> {
    this.markStarting(card);
    const result = await engine.removeFromQueue(card);
    this.toast(result.message);
  }

  /**
   * "Add to playlist" for one row. With a saved default playlist it goes straight
   * in; otherwise the same glass picker appears, but saving that row rather than
   * whatever happens to be playing.
   */
  private async saveCardToPlaylist(card: Card): Promise<void> {
    if (this.savePlaylistName) {
      this.toast(`Adding “${card.title}” to ${this.savePlaylistName}…`);
      const ok = await engine.saveRowToPlaylist(card, this.savePlaylistName);
      this.toast(ok ? `Added “${card.title}” to ${this.savePlaylistName}` : 'YouTube did not accept the save');
      return;
    }
    await this.openSavePicker({ title: card.title, run: (name) => engine.saveRowToPlaylist(card, name) });
  }

  // ---- first-run welcome --------------------------------------------------

  /** Shows the frosted welcome card exactly once, ever, on this machine. */
  async showWelcomeIfNeeded(): Promise<void> {
    if (this.welcomeCard) return;
    let seen = false;
    try {
      const stored = (await ipcRenderer.invoke('app:settings')) as { hasSeenWelcome?: boolean };
      seen = stored?.hasSeenWelcome === true;
    } catch (err) {
      console.error('[v-audio] could not read settings:', err);
    }
    if (seen) return;
    try {
      this.showWelcome();
    } catch (err) {
      console.error('[v-audio] welcome card failed:', err);
      this.toast('Welcome card could not open');
    }
  }

  private showWelcome(): void {
    if (this.welcomeCard) return;
    const backdrop = el('div', 'ys-welcome-backdrop');
    const card = el('div', 'ys-welcome');

    card.appendChild(el('div', 'ys-welcome-eyebrow', 'V'));
    card.appendChild(el('h1', 'ys-welcome-title', 'Three things, then you are listening'));

    const steps = el('ol', 'ys-welcome-steps');
    const step = (title: string, detail: string): void => {
      const li = el('li', 'ys-welcome-step');
      li.appendChild(el('div', 'ys-welcome-step-title', title));
      li.appendChild(el('div', 'ys-welcome-step-detail', detail));
      steps.appendChild(li);
    };
    step(
      'Sign in with your Google / YouTube Music account',
      'The sign-in window is Google’s own, opened by Google’s own code. V never sees your password — it only keeps the session cookie that follows.'
    );
    step(
      'Ctrl + Shift + W flips the modes',
      'Full glass player, or the small floating 3D widget that sits on top of everything while you work.'
    );
    step(
      'Make it yours',
      'Drop .mp4 loops into the backgrounds folder and Vencord-style .css files into themes — both show up in Settings the moment the file lands. A starter loop and three themes are already in there to edit.'
    );
    card.appendChild(steps);

    card.appendChild(
      el(
        'div',
        'ys-welcome-why',
        'Why the app asks for anything: this is a plain desktop program, not a Microsoft Store package, and it is signed by us rather than by a paid certificate. It stores your YouTube Music session and your own clips/themes in its own folder (V in Roaming), and the only network traffic is between you and Google/YouTube. The browser-session import only runs when you press it, with that browser closed, and reads YouTube cookies alone. So if Windows SmartScreen says “protected your PC” on first run, that is the missing certificate, not the app: choose More info, then Run anyway.'
      )
    );

    const foot = el('div', 'ys-welcome-foot');
    foot.appendChild(
      btn('ys-welcome-btn primary', 'Sign In Now', ICON.user, () => {
        this.dismissWelcome();
        ipcRenderer.send('auth:login');
      }, 'Open the Google sign-in window')
    );
    foot.appendChild(
      btn('ys-welcome-btn', 'Start Listening', ICON.play, () => this.dismissWelcome(), 'Close this card')
    );
    card.appendChild(foot);

    backdrop.appendChild(card);
    document.body.appendChild(backdrop);
    backdrop.classList.add('open');
    this.welcomeCard = backdrop;
  }

  private dismissWelcome(): void {
    void ipcRenderer.invoke('app:setting', { hasSeenWelcome: true });
    const card = this.welcomeCard;
    this.welcomeCard = undefined;
    if (!card) return;
    card.classList.add('closing');
    window.setTimeout(() => card.remove(), 420);
  }

  /** Keeps the Video mode switch honest — it also moves if the GPU gives up. */
  private setVideoSwitch(on: boolean): void {
    if (!this.videoSwitch) return;
    this.videoSwitch.classList.toggle('on', on);
    this.videoSwitch.setAttribute('aria-checked', String(on));
  }

  markActiveVideo(name: string): void {
    for (const item of Array.from(this.videoGrid.querySelectorAll<HTMLElement>('.ys-item'))) {
      item.classList.toggle('active', item.dataset.name === name);
    }
  }

  /** Highlights whichever loop-speed button matches the current rate. */
  private markSpeed(rate: number): void {
    for (const b of this.speedBtns) {
      b.classList.toggle('active', Number(b.dataset.rate) === rate);
    }
  }

  private buildShell(): void {
    this.shell = el('div');
    this.shell.id = 'ys-shell';

    // --- top bar (drag region) ---
    this.topbar = el('div');
    this.topbar.id = 'ys-topbar';
    const brand = el('div', 'ys-brand');
    // The gradient V mark is the brand now; a text "V" next to it just
    // duplicated the glyph.
    brand.appendChild(clone(ICON.mark));

    // Collapses the sidebar down to an icon rail.
    const railBtn = btn('ys-wbtn', '', ICON.panel, () => this.toggleRail(), 'Collapse sidebar');
    railBtn.id = 'ys-rail-btn';

    // Back walks YouTube's own SPA history: no reload, no interrupted playback.
    const backBtn = btn('ys-wbtn', '', ICON.back, () => this.goBack(), 'Back to the previous view');
    backBtn.id = 'ys-back-btn';

    const search = el('div', 'ys-search');
    search.appendChild(clone(ICON.search));
    this.searchInput = el('input', 'ys-search-input') as HTMLInputElement;
    this.searchInput.type = 'search';
    this.searchInput.placeholder = 'Search YouTube Music…';
    this.searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this.runSearch(this.searchInput.value);
    });
    search.appendChild(this.searchInput);
    search.appendChild(btn('ys-search-go', '', ICON.search, () => this.runSearch(this.searchInput.value), 'Search'));

    const modePill = btn('ys-pill', 'Mini Widget', ICON.widgets, () => ipcRenderer.send('storm:toggle-widget'), 'Collapse to the 520x210 widget');
    modePill.id = 'ys-mode-pill';
    const spacer = el('div', 'ys-spacer');
    const wMin = btn('ys-wbtn', '', ICON.min, () => ipcRenderer.send('win:minimize'), 'Minimize');
    const wMax = btn('ys-wbtn', '', ICON.max, () => ipcRenderer.send('win:maximize'), 'Maximize');
    const wClose = btn('ys-wbtn', '', ICON.close, () => ipcRenderer.send('win:close'), 'Close to tray');
    this.topbar.append(brand, backBtn, railBtn, search, spacer, modePill, wMin, wMax, wClose);

    // --- sidebar ---
    this.side = el('div');
    this.side.id = 'ys-side';
    const nav = el('div', 'ys-nav');
    const navItems: Array<{ label: string; icon: SVGElement; action: () => void; id: string }> = [
      { id: 'home', label: 'Home', icon: ICON.home, action: () => void this.showHome() },
      { id: 'listen', label: 'Listen Again', icon: ICON.library, action: () => void this.showListenAgain() },
      { id: 'library', label: 'Your Playlists', icon: ICON.library, action: () => void this.showLibrary() },
      { id: 'backgrounds', label: 'Background Videos', icon: ICON.video, action: () => this.openModal('backgrounds') },
      { id: 'themes', label: 'Vencord Themes', icon: ICON.theme, action: () => this.openModal('themes') },
      { id: 'eq', label: 'Audio & EQ', icon: ICON.eq, action: () => this.openModal('audio') },
      { id: 'settings', label: 'Settings', icon: ICON.settings, action: () => this.openModal('general') },
    ];
    for (const item of navItems) {
      const b = btn('ys-navitem', item.label, item.icon, item.action, item.label);
      b.dataset.nav = item.id;
      nav.appendChild(b);
    }
    this.side.append(nav);

    // --- main: hero stage + card grid ---
    this.main = el('div');
    this.main.id = 'ys-main';

    // --- hero: cover / now-playing + visualizer / quick controls -------------
    this.hero = el('div');
    this.hero.id = 'ys-hero';

    const artWrap = el('div', 'ys-art-wrap');
    this.heroArt = document.createElement('img');
    this.heroArt.className = 'ys-hero-art';
    this.heroArt.alt = '';
    this.heroArt.addEventListener('error', () => {
      const src = this.heroArt.getAttribute('src') ?? '';
      // Google's image host occasionally refuses the largest size; retry smaller
      // once instead of dropping to the 60px chip.
      if (src.includes('=w544-h544-no')) {
        this.heroArt.src = src.replace('=w544-h544-no', '=w256-h256-no');
        return;
      }
      this.heroArt.removeAttribute('src');
      this.heroArt.style.display = 'none';
    });
    artWrap.appendChild(this.heroArt);

    const center = el('div', 'ys-hero-center');
    this.heroTitle = el('div', 'ys-hero-title', 'Not playing');
    this.heroArtist = el('div', 'ys-hero-artist', 'Pick something from the library below');

    const controls = el('div', 'ys-hero-controls');
    controls.appendChild(btn('ys-ctl', '', ICON.prev, () => this.previousTrack(), 'Previous track'));
    this.playBtn = btn('ys-ctl primary', '', ICON.play, () => engine.command('toggle'), 'Play / pause');
    controls.append(this.playBtn, btn('ys-ctl', '', ICON.next, () => engine.command('next'), 'Next track'));
    this.likeBtn = btn('ys-ctl like', '', ICON.like, () => {
      if (!engine.toggleLike()) {
        this.toast('Nothing playing to like');
        return;
      }
      this.toast(engine.liked() ? 'Removed from Liked Music' : 'Added to Liked Music');
    }, 'Like');
    controls.appendChild(this.likeBtn);
    this.playlistBtn = btn('ys-ctl', '', ICON.playlist, () => void this.saveCurrentTrack(), 'Add to playlist');
    controls.appendChild(this.playlistBtn);

    this.vizWrap = el('div', 'ys-viz');
    center.append(this.heroTitle, this.heroArtist, controls, this.vizWrap);

    const side = el('div', 'ys-hero-side');
    const volRow = el('div', 'ys-vol');
    volRow.appendChild(clone(ICON.volume));
    // The user's last slider value wins over whatever YouTube's element
    // currently carries — the element's volume drifts between tracks on its own.
    let savedVol: number | null = null;
    try {
      const raw = localStorage.getItem('ys-user-volume');
      const v = raw === null ? NaN : Number(raw);
      if (Number.isFinite(v) && v >= 0 && v <= 1) savedVol = v;
    } catch {
      /* storage unavailable; fall back to the element's current volume */
    }
    this.userVol = savedVol;
    const startVolume = Math.round((savedVol ?? engine.volume()) * 100);
    this.volumeInput = el('input', 'ys-vol-input') as HTMLInputElement;
    this.volumeInput.type = 'range';
    this.volumeInput.min = '0';
    this.volumeInput.max = '100';
    this.volumeInput.value = String(startVolume);
    this.volumeInput.title = 'Volume';
    this.volumeValue = el('span', 'ys-value', `${startVolume}%`);
    this.volumeInput.addEventListener('input', () => {
      const level = Number(this.volumeInput.value) / 100;
      engine.setVolume(level);
      this.userVol = level;
      try {
        localStorage.setItem('ys-user-volume', String(level));
      } catch {
        /* storage unavailable; the value still applies this session */
      }
      this.volumeValue.textContent = `${this.volumeInput.value}%`;
    });
    this.volumeInput.addEventListener('change', () => {
      this.toast(`Volume: ${this.volumeInput.value}%`);
    });
    volRow.append(this.volumeInput, this.volumeValue);

    this.shuffleBtn = btn('ys-mini', 'Shuffle', ICON.shuffle, () => {
      if (!engine.toggleShuffle()) {
        this.toast('Shuffle needs a playing queue');
        return;
      }
      // YouTube keeps no readable shuffle flag, so mirror the intent locally.
      this.shuffleOn = !this.shuffleOn;
      this.shuffleBtn.classList.toggle('active', this.shuffleOn);
      this.toast(`Queue shuffle ${this.shuffleOn ? 'on' : 'off'}`);
    }, 'Shuffle the queue');
    this.repeatBtn = btn('ys-mini', 'Repeat', ICON.repeat, () => {
      if (!engine.cycleRepeat()) {
        this.toast('Repeat needs a playing queue');
        return;
      }
      const mode = engine.repeatMode().replace('repeat ', '') || 'off';
      this.repeatBtn.classList.toggle('active', mode !== 'off');
      this.toast(`Repeat: ${mode}`);
    }, 'Repeat');

    side.append(volRow, this.shuffleBtn, this.repeatBtn);
    this.hero.append(artWrap, center, side);

    const strip = el('div', 'ys-strip');
    this.viewTitle = el('div', 'ys-strip-title', 'Home');
    this.viewSub = el('div', 'ys-strip-sub', '');
    strip.append(this.viewTitle, this.viewSub);

    this.grid = el('div', 'ys-grid');
    this.main.append(this.hero, strip, this.grid);

    this.shell.append(this.topbar, this.side, this.main);
    try {
      this.railOn = localStorage.getItem('ys-rail') === '1';
    } catch {
      /* isolated-world storage can be unavailable; rail then just starts open */
    }
    this.shell.classList.toggle('ys-rail', this.railOn);
    document.body.appendChild(this.shell);

    // The spectrum scrubber is mounted after the shell is in the document so it
    // can measure its own column.
    this.viz = new VisualizerScrubber({
      levels: (out) => this.audio.levels(out),
      progress: () => {
        const m = engine.meta();
        return { now: m?.now ?? 0, dur: m?.dur ?? 0 };
      },
      seek: (fraction) => engine.seek(fraction),
      playing: () => {
        const m = engine.media();
        return !!m && !m.paused;
      },
    });
    this.viz.mount(this.vizWrap);
    this.viz.start();

    // 3D tilt on the album art / widget card only. The background video is a
    // fixed layer and deliberately never moves with the cursor.
    window.addEventListener('mousemove', (ev) => {
      const nx = (ev.clientX / window.innerWidth) * 2 - 1;
      const ny = (ev.clientY / window.innerHeight) * 2 - 1;
      this.heroArt.style.transform = `rotateY(${(nx * 9).toFixed(2)}deg) rotateX(${(-ny * 7).toFixed(2)}deg)`;
      this.card.style.transform =
        `translateZ(40px) rotateX(${(-ny * 2.5).toFixed(2)}deg) rotateY(${(nx * 2.5).toFixed(2)}deg)`;
    });

    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') this.closeModal();
      if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'Backspace')) {
        e.preventDefault();
        this.goBack();
      }
      if (e.key === '/' && document.activeElement !== this.searchInput) {
        e.preventDefault();
        this.searchInput.focus();
      }
    });
  }

  /**
   * Previous, behaving like a music player rather than YouTube: mid-song it
   * restarts the track, at the start of a song the engine steps back to the
   * song we came from (it keeps the play order; YouTube's own button only
   * ever restarts).
   */
  private previousTrack(): void {
    const now = engine.meta()?.now ?? 0;
    const stepped = engine.canStepBack();
    if (!engine.command('prev')) {
      this.toast('Nothing is playing');
      return;
    }
    if (stepped) this.toast('Previous track');
    else this.toast(now > 5 ? 'Restarting this track' : 'No earlier track to go back to');
  }

  /** Walks back through YouTube's SPA history and re-scrapes what it lands on. */
  goBack(): void {
    if (!engine.goBack()) {
      this.toast('No previous view to go back to');
      return;
    }
    window.setTimeout(() => void this.restoreView(), 500);
  }

  private buildWidgetCard(): void {
    const stage = el('div');
    stage.id = 'ys-stage';
    this.card = el('div');
    this.card.id = 'ys-card';

    this.cardArt = document.createElement('img');
    this.cardArt.className = 'ys-art';
    this.cardArt.alt = '';
    this.cardArt.addEventListener('error', () => {
      this.cardArt.removeAttribute('src');
      this.cardArt.style.display = 'none';
    });

    const meta = el('div', 'ys-meta');
    this.cardTitle = el('div', 'ys-title', 'Not playing');
    this.cardArtist = el('div', 'ys-artist', '—');
    const bar = el('div', 'ys-progress');
    this.cardFill = el('div', 'fill');
    bar.appendChild(this.cardFill);
    bar.addEventListener('click', (e) => {
      const rect = bar.getBoundingClientRect();
      engine.seek((e.clientX - rect.left) / rect.width);
    });
    const times = el('div', 'ys-times');
    this.cardNow = el('span', '', '0:00');
    this.cardDur = el('span', '', '0:00');
    times.append(this.cardNow, this.cardDur);
    meta.append(this.cardTitle, this.cardArtist, bar, times);

    const controls = el('div', 'ys-controls');
    controls.appendChild(btn('ys-btn', '', ICON.prev, () => this.previousTrack(), 'Previous'));
    this.cardPlay = btn('ys-btn primary', '', ICON.play, () => engine.command('toggle'), 'Play / pause');
    controls.append(
      this.cardPlay,
      btn('ys-btn', '', ICON.next, () => engine.command('next'), 'Next'),
      btn('ys-btn', '', ICON.video, () => this.media.next(true), 'Next background video'),
      btn('ys-btn', '', ICON.theme, () => ipcRenderer.send('theme:next'), 'Next theme'),
      btn('ys-btn', '', ICON.eq, () => this.openModal('audio'), 'Audio & EQ'),
      btn('ys-btn', '', ICON.expand, () => ipcRenderer.send('storm:toggle-widget'), 'Expanded app mode')
    );

    this.card.append(this.cardArt, meta, controls);
    stage.appendChild(this.card);
    document.body.appendChild(stage);
  }

  // ---- modals --------------------------------------------------------------
  private buildModals(): void {
    this.modalBackdrop = el('div');
    this.modalBackdrop.id = 'ys-modal-backdrop';
    this.modalBackdrop.addEventListener('mousedown', (e) => {
      if (e.target === this.modalBackdrop) this.closeModal();
    });

    const modal = el('div');
    modal.id = 'ys-modal';

    const header = el('header');
    this.modalTitle = el('div', 'ys-modal-title', 'Settings');
    const hSpacer = el('div', 'ys-spacer');
    header.append(this.modalTitle, hSpacer, btn('ys-wbtn', '', ICON.close, () => this.closeModal(), 'Close'));

    const tabs = el('div', 'ys-tabs');
    const defs: Array<{ id: TabId; label: string }> = [
      { id: 'backgrounds', label: 'Background Videos' },
      { id: 'themes', label: 'Vencord Themes' },
      { id: 'audio', label: 'Audio & EQ' },
      { id: 'general', label: 'Settings' },
    ];
    for (const d of defs) {
      const b = btn('ys-tab', d.label, null, () => this.selectTab(d.id));
      b.dataset.tab = d.id;
      tabs.appendChild(b);
    }

    // --- Background Videos ---
    const bgPanel = this.panel('backgrounds');
    this.bgHint = el('div', 'ys-hint', 'Loading…');
    bgPanel.appendChild(this.bgHint);

    const bgRow = el('div', 'ys-row');
    bgRow.append(
      btn('ys-action', 'Open Folder', ICON.folder, () => {
        ipcRenderer.send('bg:openFolder');
        this.toast('Opened the backgrounds folder');
      }),
      btn('ys-action accent', 'Next Video', ICON.shuffle, () => this.media.next(true))
    );
    this.shuffleSwitch = btn('ys-switch', '', null, () => {
      const on = !this.media.shuffling;
      this.media.setShuffle(on);
      this.shuffleSwitch.classList.toggle('on', on);
      this.shuffleSwitch.setAttribute('aria-checked', String(on));
      try {
        localStorage.setItem('ys-bg-autoshuffle', on ? '1' : '0');
      } catch {
        /* storage unavailable */
      }
      this.toast(`Backdrop changes with every song: ${on ? 'on' : 'off'}`);
    }, 'Change the backdrop video on every song change');
    this.shuffleSwitch.setAttribute('role', 'switch');
    let autoShuffle = false;
    try {
      autoShuffle = localStorage.getItem('ys-bg-autoshuffle') === '1';
    } catch {
      /* storage unavailable */
    }
    this.media.setShuffle(autoShuffle);
    this.shuffleSwitch.classList.toggle('on', autoShuffle);
    this.shuffleSwitch.setAttribute('aria-checked', String(autoShuffle));
    bgRow.append(el('span', 'ys-label', 'Change Backdrop Each Song'), this.shuffleSwitch);

    // Video mode. The shipped default is a still frame lifted from the clip: a
    // 4K loop keeps a hardware decoder and GPU memory busy for a backdrop
    // nobody watches, so motion is something you ask for.
    this.videoSwitch = btn(
      'ys-switch',
      '',
      null,
      () => {
        const on = !this.media.videoModeOn;
        void this.media.setVideoMode(on);
        this.setVideoSwitch(on);
      },
      'Play the backdrop as a moving loop. Off keeps the still frame, which is far cheaper.'
    );
    this.videoSwitch.setAttribute('role', 'switch');
    this.setVideoSwitch(this.media.videoModeOn);
    const videoRow = el('div', 'ys-row');
    videoRow.append(el('span', 'ys-label', 'Video Mode (off = still frame)'), this.videoSwitch);

    // Loop speed: frantic light shows (arora-lights and friends) read calmer at
    // half speed. The choice applies to the clip on screen at once and is
    // remembered across sessions.
    const speedRow = el('div', 'ys-row');
    speedRow.append(el('span', 'ys-label', 'Loop Speed'));
    for (const rate of [0.5, 0.75, 1, 1.5, 2]) {
      const b = btn(
        'ys-action',
        `${rate}×`,
        null,
        () => {
          this.media.setPlaybackRate(rate);
          this.markSpeed(rate);
          this.toast(`Backdrop loop speed: ${rate}×`);
        },
        `Play the backdrop loop at ${rate}× speed`
      );
      b.dataset.rate = String(rate);
      this.speedBtns.push(b);
      speedRow.appendChild(b);
    }
    this.markSpeed(this.media.speed);
    bgPanel.append(videoRow, speedRow, bgRow);

    bgPanel.appendChild(
      el(
        'div',
        'ys-hint',
        'By default the backdrop is a still frame taken from the clip, so it costs nothing to look at. Press Video mode when you want it moving. Ultra-HD files are skipped when the backdrop changes on its own — picking one from the list always works.'
      )
    );

    // The folders are the feature, so the instructions live next to them.
    const guide = el('div', 'ys-guide');
    guide.appendChild(el('div', 'ys-guide-title', 'Bring your own backdrop or theme'));
    const guideSteps = el('ol', 'ys-guide-steps');
    for (const line of [
      'Press Open Folder. Everything in there is yours — it was copied out of the app on first run, so edit, rename or delete freely.',
      'Drop in a loop: .mp4, .webm, .mov or .ogg. Any length, though 10–30 second loops are the cheapest to run. It shows up in the list the moment the file lands.',
      'The first time a clip plays, one frame is lifted out of it and saved beside the file as <name>.jpg. That still is what the backdrop uses while Video mode is off — replace it with your own image of the same name if you like.',
      'Want the picture to follow the theme? Put --bg-video: "myloop.mp4"; inside a theme and it takes over whenever that theme is active.',
      'Themes are plain .css in the themes folder (Vencord-style): --accent, --accent-2, --card-bg and so on. Save the file and it applies instantly; the starter themes show the shape.',
    ]) {
      guideSteps.appendChild(el('li', 'ys-guide-step', line));
    }
    guide.appendChild(guideSteps);
    const guideRow = el('div', 'ys-row');
    guideRow.append(
      btn('ys-action', 'Open Backgrounds Folder', ICON.folder, () => {
        ipcRenderer.send('bg:openFolder');
        this.toast('Opened the backgrounds folder');
      }),
      btn('ys-action', 'Open Themes Folder', ICON.theme, () => {
        ipcRenderer.send('theme:openFolder');
        this.toast('Opened the themes folder');
      })
    );
    guide.appendChild(guideRow);
    bgPanel.appendChild(guide);

    this.videoGrid = el('div', 'ys-grid');
    bgPanel.appendChild(this.videoGrid);

    // --- Themes ---
    const themePanel = this.panel('themes');
    themePanel.appendChild(el('div', 'ys-hint', 'Vencord-style .css files in themes/ — set --glass-bg, --glass-blur, --accent, --bg-video. They appear here instantly.'));
    const themeRow = el('div', 'ys-row');
    themeRow.append(
      btn('ys-action', 'Open Themes Folder', ICON.folder, () => {
        ipcRenderer.send('theme:openFolder');
        this.toast('Opened the themes folder');
      }),
      btn('ys-action accent', 'Next Theme', ICON.theme, () => ipcRenderer.send('theme:next'))
    );
    themePanel.appendChild(themeRow);
    this.themeGrid = el('div', 'ys-grid');
    themePanel.appendChild(this.themeGrid);

    // --- Audio & EQ ---
    const audioPanel = this.panel('audio');
    const eqRow = el('div', 'ys-eq');
    const labels = ['32', '64', '125', '250', '500', '1k', '2k', '4k', '8k', '16k'];
    labels.forEach((label, i) => {
      const band = el('div', 'ys-band');
      const slider = el('input', 'ys-slider') as HTMLInputElement;
      slider.type = 'range';
      slider.min = '-12';
      slider.max = '12';
      slider.step = '0.5';
      slider.value = '0';
      slider.addEventListener('input', () => {
        this.audio.setBand(i, parseFloat(slider.value));
        if (label === '1k') this.toast(`EQ ${label} Hz: ${slider.value} dB`);
      });
      band.append(slider, el('div', '', label));
      eqRow.appendChild(band);
    });
    audioPanel.append(el('div', 'ys-hint', 'Audio stays pure — the raw YouTube Music stream, 10-band EQ, your DAC. No added effects.'), eqRow);

    const sinkRow = el('div', 'ys-sink');
    sinkRow.appendChild(el('span', '', 'Output device (DAC):'));
    this.sinkSelect = document.createElement('select');
    this.sinkSelect.className = 'ys-select';
    this.sinkSelect.addEventListener('change', () => {
      const label = this.sinkSelect.options[this.sinkSelect.selectedIndex]?.textContent ?? 'selected device';
      void this.audio.setSink(this.sinkSelect.value).then((ok) => {
        this.toast(ok ? `Audio output: ${label}` : `Could not switch output: ${label}`);
      });
    });
    sinkRow.appendChild(this.sinkSelect);
    audioPanel.appendChild(sinkRow);

    const audioRow = el('div', 'ys-row');
    audioRow.append(
      btn('ys-action', 'Refresh devices', null, () => void this.refreshSinks()),
      btn('ys-action', 'Flat EQ', null, () => {
        eqRow.querySelectorAll<HTMLInputElement>('input[type=range]').forEach((s) => {
          s.value = '0';
        });
        labels.forEach((_, i) => this.audio.setBand(i, 0));
        this.toast('EQ reset to flat');
      })
    );
    audioPanel.appendChild(audioRow);

    // --- Settings (login lives here) ---
    const generalPanel = this.panel('general');
    generalPanel.appendChild(
      el(
        'div',
        'ys-hint',
        'YouTube Music runs hidden: it is only the playback engine. If a page comes back empty or asks you to sign in, try "Reload the engine" first, then Google Sign-In.'
      )
    );
    this.accountState = el('div', 'ys-account', 'Checking sign-in state…');
    const loginRow = el('div', 'ys-row');
    loginRow.append(
      btn('ys-action accent', 'Google Sign-In', ICON.user, () => {
        this.closeModal();
        ipcRenderer.send('auth:login');
        this.toast('Sign-in page open — finish, then press Done');
      }),
      btn('ys-action', 'Borrow session from Brave', null, () => {
        ipcRenderer.send('auth:import');
        this.toast('Importing browser session…');
      }),
      btn('ys-action', 'Reload the engine', null, () => {
        ipcRenderer.send('auth:reload-engine');
        this.toast('Reloading YouTube engine…');
      })
    );
    // Where the Add-to-playlist button sends songs.
    const saveRow = el('div', 'ys-row');
    this.saveSelect = el('select', 'ys-select') as HTMLSelectElement;
    this.saveSelect.id = 'ys-save-select';
    this.saveSelect.append(new Option('Ask me each time', ''));
    try {
      this.savePlaylistName = localStorage.getItem('ys-save-playlist') ?? '';
    } catch {
      /* storage unavailable */
    }
    this.saveSelect.addEventListener('change', () => {
      this.savePlaylistName = this.saveSelect?.value ?? '';
      try {
        localStorage.setItem('ys-save-playlist', this.savePlaylistName);
      } catch {
        /* storage unavailable */
      }
      this.toast(
        this.savePlaylistName
          ? `Add-to-playlist now saves to ${this.savePlaylistName}`
          : 'Add-to-playlist will ask each time'
      );
    });
    saveRow.append(
      el('span', 'ys-label', 'Save to playlist'),
      this.saveSelect,
      btn('ys-action', 'Load playlists', null, () => void this.refreshSaveTargets(), 'Reload your playlists')
    );

    // --- Wireless Hub: the pc_host audio server, start/stoppable from here.
    // Streams this PC's audio to the V audio phone app over the same Wi-Fi.
    const hubRow = el('div', 'ys-row');
    this.hubState = el<HTMLSpanElement>('span', 'ys-value', 'checking…');
    this.hubToggleBtn = btn('ys-action accent', 'Start hub', null, () => void this.hubToggle(false));
    hubRow.append(
      el('span', 'ys-label', 'Wireless Hub'),
      this.hubState,
      this.hubToggleBtn,
      btn(
        'ys-action',
        'Open dashboard',
        null,
        () => {
          void ipcRenderer.invoke('hub:open');
        },
        'Capture device, level and the connected phone'
      ),
      btn('ys-action', 'Stop', null, () => void this.hubToggle(true), 'Stop the audio server')
    );

    // Frosted glass for our own panels and buttons — deliberately not the video.
    const glassRow = el('div', 'ys-row');
    this.glassAlphaSlider = this.range('20', '100', String(Math.round(this.glassAlpha * 100)));
    this.glassAlphaValue = el('span', 'ys-value', `${this.glassAlphaSlider.value}%`);
    this.glassAlphaSlider.addEventListener('input', () => {
      this.glassAlpha = Number(this.glassAlphaSlider.value) / 100;
      this.glassAlphaValue.textContent = `${this.glassAlphaSlider.value}%`;
      this.saveGlass();
      this.applyGlass();
    });
    this.glassBlurSlider = this.range('6', '48', String(this.glassBlur));
    this.glassBlurValue = el('span', 'ys-value', `${this.glassBlur}px`);
    this.glassBlurSlider.addEventListener('input', () => {
      this.glassBlur = Number(this.glassBlurSlider.value);
      this.glassUserBlur = true;
      this.glassBlurValue.textContent = `${this.glassBlur}px`;
      this.saveGlass();
      this.applyGlass();
    });
    glassRow.append(
      el('span', 'ys-label', 'Glass opacity'),
      this.glassAlphaSlider,
      this.glassAlphaValue,
      el('span', 'ys-label', 'Glass blur'),
      this.glassBlurSlider,
      this.glassBlurValue
    );
    generalPanel.append(this.accountState, saveRow, hubRow, glassRow, loginRow);
    void this.hubRefresh();
    window.setInterval(() => void this.hubRefresh(), 4000);

    modal.append(header, tabs, bgPanel, themePanel, audioPanel, generalPanel);
    this.modalBackdrop.appendChild(modal);
    document.body.appendChild(this.modalBackdrop);
  }

  /** Poll the Wireless Hub status from the main process (localhost TCP probe). */
  private async hubRefresh(): Promise<void> {
    if (!this.hubState) return;
    try {
      const s = (await ipcRenderer.invoke('hub:status')) as {
        running: boolean;
        dashboardUrl: string;
        dir: string | null;
        error?: string;
      };
      this.hubRunning = s.running;
      this.hubState.textContent = s.running
        ? `online · ${s.dashboardUrl}`
        : s.dir
          ? 'offline — start it to stream this PC to your phone'
          : `unavailable (${s.error ?? 'pc_host not found'})`;
      this.hubToggleBtn.textContent = s.running ? 'Restart hub' : 'Start hub';
    } catch {
      this.hubState.textContent = 'hub status unavailable';
    }
  }

  private async hubToggle(stop: boolean): Promise<void> {
    const wantStop = stop || this.hubRunning;
    this.hubState.textContent = wantStop ? 'stopping…' : 'starting…';
    if (wantStop) {
      const r = (await ipcRenderer.invoke('hub:stop')) as { ok: boolean; error?: string };
      if (!r.ok) {
        this.toast(`Hub stop failed: ${r.error ?? 'unknown'}`);
        await this.hubRefresh();
        return;
      }
      if (!stop) {
        // "Restart hub": wait for the control port to close, then bring it back.
        for (let i = 0; i < 10; i++) {
          const s = (await ipcRenderer.invoke('hub:status')) as { running: boolean };
          if (!s.running) break;
          await new Promise((res) => setTimeout(res, 400));
        }
        this.hubState.textContent = 'starting…';
        const r2 = (await ipcRenderer.invoke('hub:start')) as { ok: boolean; error?: string; already?: boolean };
        this.toast(
          r2.ok
            ? r2.already
              ? 'Hub was already running'
              : 'Hub restarted — your phone can reconnect'
            : `Restart failed: ${r2.error ?? 'unknown'}`
        );
      } else {
        this.toast('Wireless hub stopped');
      }
      await this.hubRefresh();
      return;
    }
    const r = (await ipcRenderer.invoke('hub:start')) as {
      ok: boolean;
      error?: string;
      already?: boolean;
    };
    this.toast(
      r.ok
        ? r.already
          ? 'Hub was already running'
          : 'Wireless hub is up — your phone can connect'
        : `Hub start failed: ${r.error ?? 'unknown'}`
    );
    await this.hubRefresh();
  }

  private panel(id: TabId): HTMLDivElement {
    const p = el('div', 'ys-panel');
    p.dataset.tab = id;
    if (id !== this.tab) p.hidden = true;
    return p;
  }

  private range(min: string, max: string, value: string): HTMLInputElement {
    const r = el('input', 'ys-range') as HTMLInputElement;
    r.type = 'range';
    r.min = min;
    r.max = max;
    r.value = value;
    return r;
  }

  private buildToast(): void {
    this.toastEl = el('div');
    this.toastEl.id = 'ys-toast';
    this.toastEl.append(el('div', 'ys-toast-dot'));
    this.toastText = el('div', 'ys-toast-text', '');
    this.toastEl.appendChild(this.toastText);
    document.body.appendChild(this.toastEl);
  }

  private buildLoginBar(): void {
    this.loginBar = el('div');
    this.loginBar.id = 'ys-loginbar';
    this.loginBar.append(
      el('span', '', 'Sign in to YouTube — the page is shown only for this'),
      btn('ys-action accent', 'Done — back to player', null, () => {
        ipcRenderer.send('auth:done');
        this.toast('Back to the player');
      })
    );
    document.body.appendChild(this.loginBar);
  }

  // ---- public API ----------------------------------------------------------
  toast(message: string): void {
    // info, not error: toasts are feedback, and logging them at error level
    // buries real problems in the console.
    if (!this.toastText) {
      console.info(`[youtube-storm] ${message}`);
      return;
    }
    this.toastText.textContent = message;
    this.toastEl.classList.add('show');
    if (this.toastTimer) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => this.toastEl.classList.remove('show'), 2400);
    console.info(`[youtube-storm] ${message}`);
  }

  setMode(mode: Mode): void {
    this.mode = mode;
    document.body.classList.toggle('ys-widget', mode === 'widget');
    document.body.classList.toggle('ys-full', mode === 'full');
    this.toast(mode === 'widget' ? 'Mini widget' : 'Expanded player');
  }

  get currentMode(): Mode {
    return this.mode;
  }

  setLoginMode(on: boolean): void {
    document.body.classList.toggle('ys-login', on);
    if (on) void this.refreshAccount();
  }

  /** Called every second by the preload: keeps hero/widget in sync + shuffles. */
  // ---------------------------------------------------------------------------
  // Phone bridge — pc_host (the Python wireless host) reads a state file the
  // main process writes and relays it to the V audio phone app; commands from
  // the phone come back the same way. Snapshots go out only on change (plus a
  // 3 s heartbeat so a stalled file still heals), never on every tick.
  // ---------------------------------------------------------------------------
  private lastBridgeKey = '';
  private lastBridgeAt = 0;

  /** Snapshot the desktop player for the phone; sends only when something moved. */
  collectBridge(): void {
    try {
      const s = engine.bridgeState();
      const key = JSON.stringify({ ...s, ts: 0 });
      const now = Date.now();
      if (key === this.lastBridgeKey && now - this.lastBridgeAt < 3000) return;
      this.lastBridgeKey = key;
      this.lastBridgeAt = now;
      ipcRenderer.send('bridge:state', s);
    } catch {
      /* engine mid-navigation; the next tick tries again */
    }
  }

  /**
   * A command from the phone (routed through pc_host): "open" starts a song or
   * opens a playlist/album, "home" walks the desktop back to its start page,
   * "library" jumps to the account's playlists.
   */
  applyBridgeCommand(cmd: { action?: string; href?: string } | null | undefined): void {
    const action = cmd?.action ?? '';
    const href = typeof cmd?.href === 'string' ? engine.normalizeHref(cmd.href) : '';
    if (action === 'open' && href) {
      const id = engine.videoIdOf(href);
      if (id) {
        // Songs must start through the engine's own anchors: driving the URL
        // ourselves would reload the document and cut playback off.
        const card = [...engine.scrapeSongs(), ...engine.queueSongs()].find(
          (c) => engine.videoIdOf(c.href) === id
        );
        if (card && engine.playCard(card)) {
          this.toast(`Playing “${card.title}” from the phone`);
          return;
        }
        this.toast('That song is not on the PC page any more');
        return;
      }
      if (!engine.goto(href)) this.toast('The PC could not open that page');
      return;
    }
    if (action === 'home') {
      if (engine.goto('/')) void this.restoreView();
      return;
    }
    if (action === 'library') {
      void this.showLibrary();
      return;
    }
    if (action === 'shuffle') {
      this.toast(engine.toggleShuffle() ? 'Shuffle toggled from the phone' : 'Nothing to shuffle on the PC');
      return;
    }
    if (action === 'repeat') {
      const ok = engine.cycleRepeat();
      const mode = engine.repeatMode().replace('repeat ', '') || 'off';
      this.toast(ok ? `Repeat: ${mode}` : 'No player bar on the PC');
    }
  }

  tick(): void {
    this.refreshPendingArt();
    const m = engine.meta();
    if (!m) return;
    const byline = m.album ? `${m.artist} · ${m.album}` : m.artist || '—';
    // While a manual pick is still loading, keep showing what the user chose.
    const holding = this.heroPickUntil > Date.now() && m.title !== this.heroPickTitle;
    if (!holding) {
      if (this.heroTitle.textContent !== m.title) this.heroTitle.textContent = m.title;
      if (this.heroArtist.textContent !== byline) this.heroArtist.textContent = byline;
      this.cardTitle.textContent = m.title;
      this.cardArtist.textContent = byline;
      if (m.art && m.art !== this.heroArtKey) {
        this.heroArtKey = m.art;
        this.heroArt.style.display = 'block';
        this.heroArt.src = m.art;
        this.cardArt.style.display = 'block';
        this.cardArt.src = m.art;
      }
    }
    const pct = m.dur ? (m.now / m.dur) * 100 : 0;
    this.cardFill.style.width = `${pct}%`;
    const nowText = fmt(m.now);
    const durText = m.dur ? fmt(m.dur) : '0:00';
    this.cardNow.textContent = nowText;
    this.cardDur.textContent = durText;

    // Like reflects the engine.
    this.likeBtn.classList.toggle('active', engine.liked());
    const repeat = engine.repeatMode();
    this.repeatBtn.classList.toggle('active', !!repeat && !repeat.includes('off'));
    // Volume: YouTube Music rewrites the element's volume on its own — at track
    // boundaries (observed: 40% reset to 36% on Next) and even mid-track (60%
    // jumping to 90% unprovoked). Mirroring the element made the slider chase
    // those rewrites, which is exactly the "volume drops by itself" report. The
    // user's slider choice is the single source of truth; reassertVolume()
    // re-asserts it whenever the element diverges (also run on a fast timer in
    // preload so a track boundary does not leave a wrong-volume blip).
    this.reassertVolume();

    const want = m.playing ? ICON.pause : ICON.play;
    for (const b of [this.playBtn, this.cardPlay]) {
      const have = b.firstElementChild;
      if (have !== want) {
        b.replaceChild(clone(want), have as Node);
        b.classList.toggle('playing', m.playing);
      }
    }

    // Auto-shuffle: YouTube rewrites the player bar in stages, so a song change
    // can look like several key changes in a row. Only act on a key that has
    // been stable for two ticks while audio is actually playing.
    if (m.key !== this.lastSongKey && m.playing && m.title && m.title !== 'Not playing') {
      if (m.key === this.pendingKey) {
        this.pendingTicks += 1;
        if (this.pendingTicks >= 2) {
          const firstObservation = this.lastSongKey === '';
          this.lastSongKey = m.key;
          this.pendingKey = '';
          this.pendingTicks = 0;
          if (!firstObservation && this.media.shuffling) this.media.next(true);
        }
      } else {
        this.pendingKey = m.key;
        this.pendingTicks = 1;
      }
    } else if (m.key === this.lastSongKey) {
      this.pendingKey = '';
      this.pendingTicks = 0;
    }
  }

  /**
   * Keeps the audible volume equal to the user's slider choice. YouTube Music
   * rewrites the media element's `.volume` on its own — at track boundaries and
   * even mid-track — so the element cannot be trusted to remember the user's
   * value. Whenever the element diverges from `userVol`, push `userVol` back
   * onto it and keep the slider honest. Run from tick() and from a fast timer
   * in preload so a track boundary does not leave a wrong-volume blip.
   */
  reassertVolume(): void {
    if (this.userVol !== null) {
      const cur = engine.volume();
      if (Math.abs(cur - this.userVol) > 0.005) {
        engine.setVolume(this.userVol);
        const pct = Math.round(this.userVol * 100);
        this.volumeInput.value = String(pct);
        this.volumeValue.textContent = `${pct}%`;
      }
    } else {
      // No choice made yet: adopt a real playing element's volume as the
      // baseline to protect, and reflect it so the slider is not misleading.
      // Never adopt the phantom 1.0 that engine.volume() returns with no element.
      const el = engine.media();
      if (el) {
        this.userVol = el.volume;
        const pct = Math.round(this.userVol * 100);
        this.volumeInput.value = String(pct);
        this.volumeValue.textContent = `${pct}%`;
      }
    }
  }

  markActiveTheme(name: string): void {
    for (const item of Array.from(this.themeGrid.querySelectorAll<HTMLElement>('.ys-item'))) {
      item.classList.toggle('active', item.dataset.name === name);
    }
  }

  // ---- views ---------------------------------------------------------------
  openModal(tab: TabId): void {
    if (this.mode === 'widget') ipcRenderer.send('storm:toggle-widget'); // needs room
    this.selectTab(tab);
    this.modalBackdrop.classList.add('open');
    // Populate the save-to-playlist dropdown the first time Settings is opened.
    if (tab === 'general' && this.saveSelect && this.saveSelect.length <= 1) void this.refreshSaveTargets();
  }

  closeModal(): void {
    this.modalBackdrop.classList.remove('open');
  }

  private selectTab(tab: TabId): void {
    this.tab = tab;
    this.modalTitle.textContent = {
      backgrounds: 'Background Videos',
      themes: 'Vencord Themes',
      audio: 'Audio & EQ',
      general: 'Settings',
    }[tab];
    const modal = document.getElementById('ys-modal');
    if (!modal) return;
    for (const t of Array.from(modal.querySelectorAll<HTMLElement>('.ys-tab'))) {
      t.classList.toggle('active', t.dataset.tab === tab);
    }
    for (const p of Array.from(modal.querySelectorAll<HTMLElement>('.ys-panel'))) {
      p.hidden = p.dataset.tab !== tab;
    }
    if (tab === 'backgrounds') void this.refreshVideoTab();
    if (tab === 'themes') void this.refreshThemeTab();
    if (tab === 'audio') void this.refreshSinks();
    if (tab === 'general') void this.refreshAccount();
  }

  private async refreshVideoTab(): Promise<void> {
    const names = await this.media.refresh();
    this.setVideoSwitch(this.media.videoModeOn);
    const dir = (await ipcRenderer.invoke('bg:folder')) as string;
    this.bgHint.textContent = `${names.length} clip${names.length === 1 ? '' : 's'} in ${dir}`;
    this.videoGrid.replaceChildren();
    if (names.length === 0) {
      this.videoGrid.appendChild(el('div', 'ys-hint', 'No clips yet — drop .mp4 or .webm files in that folder.'));
      return;
    }
    for (const name of names) {
      const item = btn('ys-item', '', null, () => void this.media.load(name, true, true), name);
      item.dataset.name = name;
      item.appendChild(el('div', 'ys-item-name', name));
      item.appendChild(el('div', 'ys-item-sub', 'click to use as background'));
      if (name === this.media.currentName()) item.classList.add('active');
      this.videoGrid.appendChild(item);
    }
  }

  private async refreshThemeTab(): Promise<void> {
    const names = (await ipcRenderer.invoke('theme:list')) as string[];
    const current = (await ipcRenderer.invoke('theme:current')) as string | null;
    this.themeGrid.replaceChildren();
    if (names.length === 0) {
      this.themeGrid.appendChild(el('div', 'ys-hint', 'No .css themes found.'));
      return;
    }
    for (const name of names) {
      const item = btn('ys-item', '', null, () => {
        void ipcRenderer.invoke('theme:set', name).then((ok: boolean) => {
          if (!ok) this.toast(`Theme failed: ${name}`);
        });
      }, name);
      item.dataset.name = name;
      item.appendChild(el('div', 'ys-item-name', name.replace(/\.css$/i, '')));
      item.appendChild(el('div', 'ys-item-sub', name));
      if (name === current) item.classList.add('active');
      this.themeGrid.appendChild(item);
    }
  }

  async refreshSinks(): Promise<void> {
    const devices = await this.audio.listDevices();
    const previous = this.sinkSelect.value;
    this.sinkSelect.replaceChildren();
    for (const d of devices) {
      const opt = document.createElement('option');
      opt.value = d.deviceId;
      opt.textContent = d.label || `Output ${this.sinkSelect.options.length + 1}`;
      this.sinkSelect.appendChild(opt);
    }
    if (previous) this.sinkSelect.value = previous;
  }

  async refreshAccount(): Promise<void> {
    const cookie = (await ipcRenderer.invoke('auth:status')) as boolean;
    // The cookie can outlive the session; YouTube's own page is the tiebreaker.
    const on = cookie && !engine.signedOutUi();
    this.accountState.textContent = on
      ? 'Signed in — the YouTube engine is running hidden with your account.'
      : 'Not signed in. Use Google Sign-In, or close Brave and use "Borrow session from Brave".';
  }

  // ---- content views (all scraped from the hidden engine) ------------------
  /** Collapse / expand the left navigation rail. */
  private toggleRail(): void {
    this.railOn = !this.railOn;
    this.shell.classList.toggle('ys-rail', this.railOn);
    const trigger = document.getElementById('ys-rail-btn');
    if (trigger) trigger.title = this.railOn ? 'Expand sidebar' : 'Collapse sidebar';
    try {
      localStorage.setItem('ys-rail', this.railOn ? '1' : '0');
    } catch {
      /* not fatal */
    }
    // Give the hero and the canvas a chance to re-measure the wider column.
    requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
  }

  private markNav(id: ViewId | 'settings'): void {
    for (const n of Array.from(this.side.querySelectorAll<HTMLElement>('.ys-navitem'))) {
      n.classList.toggle('active', n.dataset.nav === id);
    }
  }

  private setView(title: string, sub: string, view: ViewId): void {
    this.view = view;
    this.viewTitle.textContent = title;
    this.viewSub.textContent = sub;
    this.markNav(view);
  }

  private renderCards(cards: Card[], emptyMessage: string): void {
    // A menu whose row has just been replaced would act on a dead card.
    this.closeContextMenu();
    this.grid.replaceChildren();
    this.pendingArt = [];
    if (cards.length === 0) {
      if (engine.signedOutUi()) {
        const box = el('div', 'ys-hint');
        box.appendChild(
          el('div', '', 'YouTube Music is hiding this page — usually a stale engine session. Reload the engine; sign in only if that does not help.')
        );
        const actions = el('div', 'ys-row');
        actions.appendChild(
          btn('ys-action accent', 'Reload the engine', ICON.refresh, () => {
            ipcRenderer.send('auth:reload-engine');
            this.toast('Reloading YouTube engine…');
            window.setTimeout(() => void this.restoreView(), 6000);
          }, 'Reload the hidden YouTube page')
        );
        actions.appendChild(btn('ys-action', 'Sign in', ICON.user, () => this.openModal('general'), 'Open sign-in'));
        box.appendChild(actions);
        this.grid.appendChild(box);
        return;
      }
      this.grid.appendChild(el('div', 'ys-hint', emptyMessage));
      return;
    }
    // Track lists (playlist, album, search) read far better as compact rows.
    const asList = cards.every((c) => c.kind === 'song');
    this.grid.classList.toggle('ys-list', asList);
    for (const card of cards) {
      this.grid.appendChild(asList ? this.makeRow(card) : this.makeCard(card));
    }
  }

  /** Compact track row used for playlists, albums and search hits. */
  private makeRow(card: Card): HTMLButtonElement {
    const row = btn('ys-row-item', '', null, () => this.onCard(card), card.title);
    row.dataset.kind = card.kind;
    row.addEventListener('contextmenu', (e) => this.onContext(e, card));

    const mark = el('span', 'ys-row-mark');
    mark.appendChild(clone(ICON.play));
    row.appendChild(mark);

    const art = el('div', 'ys-row-art');
    const url = card.art || engine.artFromHref(card.href);
    if (url) {
      const img = document.createElement('img');
      img.alt = '';
      img.loading = 'lazy';
      img.src = url;
      art.appendChild(img);
    } else if (card.node) {
      this.pendingArt.push({ box: art, node: card.node, href: card.href });
    }
    row.appendChild(art);

    row.appendChild(el('span', 'ys-row-title', card.title));
    // No "Play" placeholder: the whole row is the play target, and the repeated
    // label read as a dead button column down the right edge of every list.
    row.appendChild(el('span', 'ys-row-sub', card.sub));
    row.appendChild(el('span', 'ys-row-meta', card.meta || ''));
    // With no subtitle the second text column is dead space that cuts long
    // titles short, so let the title run across it.
    if (!card.sub) row.classList.add('ys-row-bare');
    return row;
  }

  private makeCard(card: Card): HTMLButtonElement {
    const node = btn('ys-card-tile', '', null, () => this.onCard(card), card.title);
    node.dataset.kind = card.kind;
    node.addEventListener('contextmenu', (e) => this.onContext(e, card));
    const art = el('div', 'ys-tile-art');
    const url = card.art || engine.artFromHref(card.href);
    if (url) {
      const img = document.createElement('img');
      img.alt = '';
      img.loading = 'lazy';
      img.src = url;
      art.appendChild(img);
    } else {
      // YouTube fills lazy thumbnails a moment after the rows exist; retry from
      // the still-held element on the next ticks instead of showing a broken box.
      art.classList.add('ys-tile-art-empty');
      art.appendChild(clone(card.kind === 'song' ? ICON.play : ICON.library));
      if (card.node) this.pendingArt.push({ box: art, node: card.node, href: card.href });
    }
    node.append(
      art,
      el('div', 'ys-tile-title', card.title),
      el('div', 'ys-tile-sub', card.meta || card.sub || (card.kind === 'song' ? 'Play' : 'Open'))
    );
    return node;
  }

  /** Fills in thumbnails YouTube Music loads lazily after the rows appear. */
  private refreshPendingArt(): void {
    if (this.pendingArt.length === 0) return;
    const still: Array<{ box: HTMLDivElement; node: Element; href: string }> = [];
    for (const entry of this.pendingArt) {
      const url = engine.thumbnail(entry.node) || engine.artFromHref(entry.href);
      if (!url) {
        still.push(entry);
        continue;
      }
      const img = document.createElement('img');
      img.alt = '';
      img.loading = 'lazy';
      img.src = url;
      entry.box.prepend(img);
      entry.box.classList.remove('ys-tile-art-empty');
      const icon = entry.box.querySelector('svg');
      if (icon) icon.remove();
    }
    this.pendingArt = still;
  }

  /** Shows the picked track in the hero before YouTube's player bar catches up. */
  private showPickedTrack(card: Card): void {
    this.heroPickTitle = card.title;
    this.heroPickUntil = Date.now() + 4000;
    this.heroTitle.textContent = card.title;
    this.heroArtist.textContent = card.sub || 'Starting…';
    this.cardTitle.textContent = card.title;
    this.cardArtist.textContent = card.sub || '—';
    const art = card.art || engine.artFromHref(card.href);
    if (art) {
      this.heroArtKey = art;
      this.heroArt.style.display = 'block';
      this.heroArt.src = art;
      this.cardArt.style.display = 'block';
      this.cardArt.src = art;
    }
  }

  private onCard(card: Card): void {
    if (card.kind === 'song') {
      this.markStarting(card);
      // React instantly: YouTube takes up to a second to rewrite its player bar,
      // and until then the hero would still name the previous track.
      this.showPickedTrack(card);
      if (this.provisional && !engine.canPlayNow(card)) {
        // That row came from the cache of a list that is still loading, and
        // YouTube has no anchor for it yet. Queue it instead of letting the play
        // path fall back to a URL change, which would reload the page.
        this.pendingPlay = card;
        this.toast(`Queued "${card.title}" — it starts the moment the list lands`);
        return;
      }
      if (engine.playCard(card)) this.toast(`Playing: ${card.title}`);
      else this.toast(`Could not start: ${card.title}`);
      return;
    }
    if (!card.href) return;
    if (/watch\?v=/.test(card.href)) {
      // Mixes, radios and single-track tiles are play targets, not pages:
      // opening them as a page shows an empty view.
      if (engine.playCard(card)) this.toast(`Playing: ${card.title}`);
      else this.toast(`Could not start: ${card.title}`);
      return;
    }
    const path = engine.pathOf(card.href);
    const listId = engine.listIdOf(card.href);
    const key = Shell.pageKey(path, listId, card.title);
    const before = engine.pageSnapshot();
    if (!engine.openCard(card) && !engine.goto(card.href)) {
      this.toast('YouTube had no route for that — it stays on the current view');
      return;
    }
    // Paint on the spot. YouTube takes over a second to commit a route, and
    // leaving the previous list on screen under the new name is exactly what
    // feels like a stuck click — so: cached rows if we have them, otherwise
    // skeletons.
    if (this.paintCached(key, card.title, 'playlist')) this.provisional = true;
    else {
      this.provisional = false;
      this.setView(card.title, 'Loading…', 'playlist');
      this.showRowSkeletons(12);
    }
    void (async () => {
      const ok = await this.loadView(card.title, path, listId, before, 'playlist', 'This playlist has no readable tracks.', key);
      const opened = ok ? engine.pageHeading() : '';
      // Only speak up when the page is not the one we promised.
      if (ok && opened && opened.toLowerCase() !== card.title.toLowerCase()) this.toast(`Opened: ${opened}`);
    })();
  }

  /** Cache identity for a destination: its playlist id, or path + requested title. */
  private static pageKey(path: string, listId: string, want = ''): string {
    return listId ? `list:${listId}` : `${path}|${want}`;
  }

  /** Draws the last scrape of a page right away; false if we never saw it. */
  private paintCached(key: string, want: string, view: ViewId): boolean {
    const hit = this.pageCache.get(key);
    if (!hit || hit.cards.length === 0) return false;
    if (Date.now() - hit.at > 30 * 60 * 1000) {
      this.pageCache.delete(key);
      return false;
    }
    this.setView(hit.title || want, `${hit.sub} · refreshing`, view);
    this.renderCards(hit.cards, '');
    return true;
  }

  /** Row-shaped placeholders so a tap always changes the screen immediately. */
  private showRowSkeletons(count: number): void {
    this.grid.classList.add('ys-list');
    this.grid.replaceChildren();
    for (let i = 0; i < count; i++) {
      const s = el('div', 'ys-row-item ys-skeleton');
      s.append(
        el('span', 'ys-row-mark'),
        el('div', 'ys-row-art'),
        el('span', 'ys-row-title', ' '),
        el('span', 'ys-row-sub', ' '),
        el('span', 'ys-row-meta', ' ')
      );
      this.grid.appendChild(s);
    }
  }

  /** Lights up the tapped row so the click is acknowledged in the same frame. */
  private markStarting(card: Card): void {
    const node = Array.from(this.grid.querySelectorAll<HTMLElement>('.ys-row-item, .ys-card-tile')).find(
      (n) => (n.getAttribute('title') ?? '') === card.title
    );
    if (!node) return;
    node.classList.add('ys-starting');
    window.setTimeout(() => node.classList.remove('ys-starting'), 1500);
  }

  /** Starts whatever was tapped out of a list that has now really loaded. */
  private flushPendingPlay(): void {
    const card = this.pendingPlay;
    if (!card) return;
    this.pendingPlay = null;
    const id = engine.videoIdOf(card.href);
    const fresh = engine.scrapeSongs().find((c) => engine.videoIdOf(c.href) === id);
    if (!fresh) return;
    this.showPickedTrack(fresh);
    if (engine.playCard(fresh)) this.toast(`Playing: ${fresh.title}`);
  }

  /**
   * Paints the grid only once the engine is provably on the page we asked for.
   * YouTube changes the address before it swaps the content, so scraping right
   * after a click shows the previous playlist's songs under the new playlist's
   * name — and the title is taken from the loaded page, never from the card.
   */
  private async loadView(
    want: string,
    path: string,
    listId: string,
    before: engine.PageSnap,
    view: ViewId,
    emptyMessage: string,
    key: string
  ): Promise<boolean> {
    const freshRows = path === '/playlist' || path === '/album' || path === '/search';
    const ready = await engine.waitForPage(path, listId, before, 9000, freshRows);
    if (!ready) {
      if (!this.provisional) {
        this.setView(want, 'YouTube did not finish loading this — tap it again or press Back', view);
        this.toast('YouTube is still showing the previous page, so nothing was swapped in');
      }
      return false;
    }
    this.provisional = false;
    const heading = view === 'playlist' ? engine.pageHeading() : '';
    const title = heading && heading !== 'V' ? heading : want;
    const songs = engine.scrapeSongs();
    const shelves = engine.scrapeShelves().filter((c) => c.kind !== 'song');
    // A playlist or album is a track list: compact rows, like the library does.
    const asCollection = path === '/playlist' || path === '/album';
    const parts = [`${songs.length} songs`];
    // Only count what is actually on screen: a playlist page also carries
    // related lists YouTube never shows in our row list.
    if (!asCollection && shelves.length) parts.push(`${shelves.length} collections`);
    const sub = parts.join(' · ');
    const merged = asCollection ? songs : [...songs, ...shelves];
    this.setView(title, sub, view);
    this.renderCards(merged, emptyMessage);
    this.pageCache.set(key, { title, sub, cards: merged, at: Date.now() });
    this.flushPendingPlay();
    return true;
  }

  /** Rebuilds the grid for whatever page the engine is already on. */
  async restoreView(): Promise<void> {
    const path = location.pathname;
    if (path.startsWith('/search')) {
      const q = new URL(location.href).searchParams.get('q') ?? '';
      this.setView(`Search: ${q}`, 'Loading results…', 'search');
    } else if (path.startsWith('/playlist') || path.startsWith('/browse') || path.startsWith('/album')) {
      const heading =
        document.querySelector('h1, ytmusic-browse-response .heading, ytmusic-custom-index-panel .heading')
          ?.textContent?.trim() ?? '';
      const fallback = document.title.replace(/ - YouTube Music$/i, '').trim();
      this.setView(heading || (fallback === 'V' ? 'Collection' : fallback), 'Loading…', 'playlist');
    } else if (path.startsWith('/library')) {
      await this.showLibrary();
      return;
    } else {
      await this.showHome();
      return;
    }
    await engine.waitFor(engine.ROW_SELECTOR, 8000);
    const songs = engine.scrapeSongs();
    const shelves = engine.scrapeShelves().filter((c) => c.kind !== 'song');
    // A playlist or album is a track list: show it as compact rows, like opening
    // it from the library does. Mixed pages (search, browse) keep their tiles.
    const asCollection = path.startsWith('/playlist') || path.startsWith('/album');
    const merged = asCollection ? songs : [...songs, ...shelves];
    this.setView(this.viewTitle.textContent, `${songs.length} songs · ${shelves.length} collections`, this.view);
    this.renderCards(merged, 'The engine has not finished loading — pick something from the sidebar.');
  }

  async showHome(): Promise<void> {
    const key = Shell.pageKey('/', '', 'Home');
    this.setView('Home', 'Loading your mix…', 'home');
    const cached = this.paintCached(key, 'Home', 'home');
    if (!engine.goto('/')) {
      this.setView('Home', 'YouTube could not route home — press Back or try again', 'home');
      return;
    }
    await engine.waitForPath('/', 8000, true);
    await engine.waitFor('ytmusic-section-list-renderer, ytmusic-home-quick-picks, ytmusic-song-renderer', 7000);
    await this.settle();
    const shelves = engine.scrapeShelves();
    const songs = engine.scrapeSongs();
    const merged = [...shelves, ...songs];
    const sub = `${shelves.length} mixes · ${songs.length} suggestions`;
    // A suggested song tapped on Home moves the engine to /watch; repainting
    // that page as "Home" would show related videos under the Home heading.
    if (location.pathname === '/' && (merged.length > 0 || !cached)) {
      this.setView('Home', sub, 'home');
      this.renderCards(merged, 'The engine has not finished loading — try again in a second.');
      this.pageCache.set(key, { title: 'Home', sub, cards: merged, at: Date.now() });
    }
  }

  async showListenAgain(): Promise<void> {
    this.setView('Listen Again', 'Finding your recap…', 'listen');
    if (!engine.goto('/')) {
      this.setView('Listen Again', 'YouTube could not route home — press Back or try again', 'listen');
      return;
    }
    await engine.waitForPath('/', 8000, true);
    await engine.waitFor('ytmusic-section-list-renderer, ytmusic-playlist-shelf-renderer', 7000);
    const shelf = engine
      .scrapeShelves()
      .find((c) => /listen again|your mix|mix \d|recap/i.test(c.title));
    if (!shelf) {
      this.setView('Listen Again', 'No recap shelf on the home page', 'listen');
      this.renderCards(engine.scrapeSongs(), 'Nothing to play yet.');
      return;
    }
    this.onCard(shelf);
  }

  async showLibrary(): Promise<void> {
    const key = Shell.pageKey('/library/playlists', '', 'Your Playlists');
    this.setView('Your Playlists', 'Loading…', 'library');
    const cached = this.paintCached(key, 'Your Playlists', 'library');
    const before = engine.pageSnapshot();
    if (!engine.goto('/library/playlists')) {
      this.setView('Your Playlists', 'Open the YouTube guide once and this will unlock', 'library');
      return;
    }
    await engine.waitForPage('/library', '', before, 8000, false);
    await engine.showPlaylistsTab();
    await engine.waitFor('a[href*="playlist?list="], ytmusic-section-list-renderer, ytmusic-two-row-item-renderer', 7000);
    await this.settle();
    const cards = engine.scrapeShelves();
    const links = engine.scrapeLibraryLinks();
    const merged: Card[] = [];
    const seen = new Set<string>();
    for (const c of [...cards, ...links]) {
      const dedupe = c.href || c.title;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      merged.push(c);
    }
    if (merged.length > 0 || !cached) {
      const sub = `${merged.length} playlists`;
      this.setView('Your Playlists', sub, 'library');
      this.renderCards(merged, 'No playlists found — sign in from Settings if your library is empty.');
      this.pageCache.set(key, { title: 'Your Playlists', sub, cards: merged, at: Date.now() });
    }
  }

  /** The router keeps the previous page's rows mounted briefly after a nav. */
  private settle(ms = 700): Promise<void> {
    return new Promise((resolve) => window.setTimeout(resolve, ms));
  }

  private runSearch(query: string): void {
    const q = query.trim();
    if (!q) return;
    const key = Shell.pageKey('/search', '', q);
    this.setView(`Search: ${q}`, 'Searching…', 'search');
    const cached = this.paintCached(key, `Search: ${q}`, 'search');
    if (!cached) {
      this.grid.replaceChildren();
      for (let i = 0; i < 6; i++) {
        const skeleton = el('div', 'ys-card-tile ys-skeleton');
        skeleton.append(el('div', 'ys-tile-art ys-tile-art-empty'), el('div', 'ys-tile-title', ' '), el('div', 'ys-tile-sub', ' '));
        this.grid.appendChild(skeleton);
      }
    }
    // YouTube's own search box drives their router; a location change would
    // reload the page, cut the music off and wipe our shell.
    const before = engine.pageSnapshot();
    if (!engine.search(q) && !engine.goto(`/search?q=${encodeURIComponent(q)}`)) {
      this.setView(`Search: ${q}`, 'YouTube would not take this search — try again', 'search');
      return;
    }
    void (async () => {
      // Fresh rows only: the previous query's results stay mounted for a beat,
      // and showing them under the new query looks like a broken search.
      const ok = await this.loadView(`Search: ${q}`, '/search', '', before, 'search', `No results for "${q}".`, key);
      if (!ok && cached) this.setView(`Search: ${q}`, 'YouTube is still working on this search', 'search');
    })();
  }
}

