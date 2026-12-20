// ---------------------------------------------------------------------------
// medialayer.ts — the full-bleed backdrop behind the whole app.
//
// Two layers, deliberately:
//  * a static poster still (a JPEG grabbed from the clip) — this is what the app
//    opens with, and it costs one decoded image;
//  * two stacked <video> elements that crossfade, used only when the user turns
//    Video mode on. A 4K loop keeps a hardware decoder and GPU memory busy for
//    something nobody looks at, so it is opt-in.
//
// Files are served by the local-video:// custom protocol registered in main.ts;
// an https page cannot touch file:// at all.
// ---------------------------------------------------------------------------
import { ipcRenderer } from 'electron';

interface RendererSettings {
  hasSeenWelcome?: boolean;
  videoMode?: boolean;
  defaultClip?: string;
  theme?: string;
  /** Backdrop loop speed multiplier; 1 is normal speed. */
  bgRate?: number;
}

export class MediaLayer {
  private layer: HTMLDivElement;
  private fallback: HTMLDivElement;
  private poster: HTMLDivElement;
  private videos: HTMLVideoElement[];
  private activeIdx = 0;
  private names: string[] = [];
  private current = -1;
  private lastUrl = '';
  private lastPoster = '';
  private shuffle = false;
  private started = false;
  private videoMode = false;
  /** Loop speed multiplier applied to the backdrop clips (1 = normal). */
  private rate = 1;
  private postersMissing = new Set<string>();
  private listeners: Array<(name: string) => void> = [];

  constructor(private toast: (msg: string) => void) {
    this.layer = document.createElement('div');
    this.layer.id = 'ys-bg';

    this.fallback = document.createElement('div');
    this.fallback.className = 'ys-fallback';
    this.layer.appendChild(this.fallback);

    // The still goes under the video elements: when Video mode is off the
    // videos simply fade out and this is what you see. It only lights up once
    // there is actually an image in it, so the gradient fallback stays visible.
    this.poster = document.createElement('div');
    this.poster.className = 'ys-poster';
    this.layer.appendChild(this.poster);

    this.videos = ['bg-video-a', 'bg-video-b'].map((id) => {
      const v = document.createElement('video');
      v.id = id;
      v.autoplay = true;
      v.loop = true;
      v.muted = true;
      v.playsInline = true;
      // Preload the frame we can read back for the poster; the handler sends
      // Access-Control-Allow-Origin, so the canvas stays readable.
      v.crossOrigin = 'anonymous';
      v.preload = 'auto';
      this.layer.appendChild(v);
      return v;
    });
    this.videos[0].classList.add('on');

    for (const v of this.videos) {
      v.addEventListener('error', () => {
        if (!v.src) return;
        this.toast(`Background failed to load: ${this.names[this.current] ?? v.src}`);
      });
      // A frame is only worth lifting once the decoder is actually running.
      v.addEventListener('playing', () => void this.grabPoster(this.currentName(), v));
    }

    document.body.appendChild(this.layer);
  }

  /** Reads the stored clip list and shows the right backdrop. Safe to repeat. */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    let stored: RendererSettings = {};
    try {
      stored = (await ipcRenderer.invoke('app:settings')) as RendererSettings;
    } catch {
      /* older main process: fall back to page storage */
    }
    this.videoMode = stored.videoMode === true;
    // A remembered loop speed (e.g. a slower arora-lights show) comes back with
    // the session; anything nonsensical falls back to normal speed.
    if (typeof stored.bgRate === 'number' && stored.bgRate > 0) {
      this.rate = this.clampRate(stored.bgRate);
    }

    await this.refresh();
    if (this.names.length === 0) {
      // No clips anywhere: the CSS gradient fallback stays on screen.
      this.poster.classList.remove('on');
      this.fallback.style.display = '';
      return;
    }

    // Preference order: the shipped default, then what the user last picked,
    // then a light clip. A 4K file is only restored if it was chosen on purpose.
    let remembered = '';
    let pinned = false;
    try {
      remembered = localStorage.getItem('ys-bg-clip') ?? '';
      pinned = localStorage.getItem('ys-bg-pinned') === '1';
    } catch {
      /* storage unavailable */
    }
    const wanted =
      stored.defaultClip && this.names.includes(stored.defaultClip)
        ? stored.defaultClip
        : remembered && this.names.includes(remembered) && (pinned || !MediaLayer.heavy(remembered))
          ? remembered
          : this.preferred()[0];

    await this.load(wanted);
  }

  /** Clips the automatic rotation may use: 4K files burn CPU for a backdrop. */
  private preferred(): string[] {
    const light = this.names.filter((n) => !MediaLayer.heavy(n));
    return light.length > 0 ? light : this.names;
  }

  /** True for files whose embedded resolution (name like _3840_2160_) is big. */
  static heavy(name: string): boolean {
    if (/uhd|4k|8k|2160|4320/i.test(name)) return true;
    const m = /[_-](\d{3,4})[_-](\d{3,4})/.exec(name);
    return m ? Number(m[2]) >= 1440 : false;
  }

  async refresh(): Promise<string[]> {
    this.names = (await ipcRenderer.invoke('bg:list')) as string[];
    return this.names;
  }

  list(): string[] {
    return this.names;
  }

  currentName(): string {
    return this.names[this.current] ?? '';
  }

  /** URL of the clip currently on screen (used by the small video panel). */
  currentUrl(): string {
    return this.lastUrl;
  }

  currentIndex(): number {
    return this.current;
  }

  setShuffle(on: boolean): void {
    this.shuffle = on;
  }

  /** Lets the UI highlight whichever clip is actually showing. */
  onChange(callback: (name: string) => void): void {
    this.listeners.push(callback);
  }

  get shuffling(): boolean {
    return this.shuffle;
  }

  /** Video mode = the clip is decoded and looping; otherwise the still is used. */
  get videoModeOn(): boolean {
    return this.videoMode;
  }

  /** Current backdrop loop speed multiplier (1 = normal). */
  get speed(): number {
    return this.rate;
  }

  /**
   * Slow the backdrop loop down or speed it up (0.25×–2×). Frantic light shows
   * read better at half speed, and the choice is remembered across sessions.
   * Applies to whatever clip is on screen immediately.
   */
  setPlaybackRate(rate: number): void {
    this.rate = this.clampRate(rate);
    for (const v of this.videos) {
      try {
        v.playbackRate = this.rate;
      } catch {
        /* element not ready yet; playInto re-applies on the next load */
      }
    }
    try {
      void ipcRenderer.invoke('app:setting', { bgRate: this.rate });
    } catch {
      /* settings are a nicety; the speed still works this session */
    }
  }

  private clampRate(rate: number): number {
    return Math.min(2, Math.max(0.25, rate));
  }

  posterUrl(): string {
    return this.lastPoster;
  }

  async setVideoMode(on: boolean, announce = true): Promise<void> {
    this.videoMode = on;
    try {
      await ipcRenderer.invoke('app:setting', { videoMode: on });
    } catch {
      /* settings are a nicety; the switch still works this session */
    }
    if (on) {
      if (this.currentName()) await this.load(this.currentName());
    } else {
      this.veilVideos();
    }
    if (announce) this.toast(on ? 'Video mode on' : 'Video mode off — using the static frame');
  }

  /** Called when the GPU process dies: stop asking it for video frames. */
  dropVideo(): void {
    if (!this.videoMode) return;
    this.videoMode = false;
    this.veilVideos();
    this.toast('Graphics driver hiccup — holding the static frame');
  }

  /** Fade the video layer out and stop decoding it. */
  private veilVideos(): void {
    for (const v of this.videos) {
      v.classList.remove('on');
      window.setTimeout(() => {
        try {
          v.pause();
        } catch {
          /* element already gone */
        }
      }, 900);
    }
    if (this.lastPoster) this.poster.classList.add('on');
  }

  /** Pairs a clip with its still: "aurora.mp4" → "aurora.jpg" beside it. */
  private async applyPoster(name: string): Promise<boolean> {
    let url: string | null = null;
    try {
      url = (await ipcRenderer.invoke('bg:poster', name)) as string | null;
    } catch {
      url = null;
    }
    if (url) {
      this.lastPoster = url;
      this.poster.style.backgroundImage = `url("${url}")`;
      this.poster.classList.add('on');
      this.fallback.style.display = 'none';
      this.postersMissing.delete(name);
      return true;
    }
    this.lastPoster = '';
    this.postersMissing.add(name);
    return false;
  }

  /**
   * Lifts one decoded frame out of the playing clip and saves it next to the
   * file, so a user's own download also gets a cheap static backdrop. Done once
   * per clip per session, and never for a clip that already has a still.
   */
  private async grabPoster(name: string, source?: HTMLVideoElement): Promise<void> {
    if (!name || !this.postersMissing.has(name)) return;
    const v = source ?? this.videos[this.activeIdx];
    // No frame yet is not a failure: keep the clip on the pending list so the
    // next play attempt can try again.
    if (!v || !v.videoWidth || v.readyState < 2) return;
    this.postersMissing.delete(name);
    try {
      const canvas = document.createElement('canvas');
      const scale = Math.min(1, 1600 / v.videoWidth);
      canvas.width = Math.round(v.videoWidth * scale);
      canvas.height = Math.round(v.videoHeight * scale);
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
      const saved = (await ipcRenderer.invoke('bg:savePoster', { name, dataUrl })) as boolean;
      if (saved) await this.applyPoster(name);
    } catch {
      // A cross-origin frame cannot be read back; the video still plays, the
      // backdrop just stays on the gradient instead of a still.
    }
  }

  async load(name: string, announce = false, pin = false): Promise<boolean> {
    const url = (await ipcRenderer.invoke('bg:open', name)) as string | null;
    if (!url) {
      this.toast(`Background not found: ${name}`);
      return false;
    }
    this.lastUrl = url;
    const idx = this.names.indexOf(name);
    if (idx >= 0) this.current = idx;
    try {
      localStorage.setItem('ys-bg-clip', name);
      if (pin) localStorage.setItem('ys-bg-pinned', '1');
    } catch {
      /* storage unavailable */
    }

    // The still is set first so the switch never flashes, video or not.
    const hasPoster = await this.applyPoster(name);

    if (!this.videoMode) {
      // Static frame: nothing is decoded, and any running clip is put to bed.
      this.veilVideos();
      if (!hasPoster) {
        // No still for this clip yet — decode it once, take a frame, then stop.
        await this.playInto(name, url, true);
      }
      if (announce) this.toast(`Background: ${name} (static frame — Video mode is off)`);
      for (const cb of this.listeners) cb(name);
      return true;
    }

    await this.playInto(name, url, false);
    for (const cb of this.listeners) cb(name);
    if (announce) this.toast(`Background: ${name}`);
    return true;
  }

  /** Crossfades the clip into the idle <video> element and starts it. */
  private async playInto(name: string, url: string, captureOnly: boolean): Promise<void> {
    const incoming = this.videos[1 - this.activeIdx];
    const outgoing = this.videos[this.activeIdx];
    incoming.src = url;
    // The remembered loop speed rides along with every clip that starts.
    try {
      incoming.playbackRate = this.rate;
    } catch {
      /* element not ready yet */
    }
    try {
      await incoming.play();
    } catch {
      /* autoplay can be refused before the first user gesture */
    }
    if (captureOnly) {
      // Enough for one frame, then back to the still — no decoder left running.
      // A 4K file needs a moment before the decoder has anything to draw.
      for (let wait = 0; wait < 40 && !(incoming.readyState >= 2 && incoming.videoWidth > 0); wait++) {
        await new Promise((res) => setTimeout(res, 250));
      }
      await this.grabPoster(name, incoming);
      try {
        incoming.pause();
        incoming.removeAttribute('src');
        incoming.load();
      } catch {
        /* element already reset */
      }
      return;
    }
    incoming.classList.add('on');
    outgoing.classList.remove('on');
    this.activeIdx = 1 - this.activeIdx;
    // Stop decoding the faded-out clip; it keeps its src so the next switch can
    // reuse it without a fresh load.
    window.setTimeout(() => {
      if (!outgoing.classList.contains('on')) outgoing.pause();
    }, 1500);
    this.fallback.style.display = 'none';
  }

  async next(announce = false): Promise<void> {
    if (this.names.length === 0) await this.refresh();
    if (this.names.length === 0) {
      this.toast('No background videos found');
      return;
    }
    const pool = this.preferred();
    const pick =
      this.shuffle && pool.length > 1
        ? (() => {
            let n = Math.floor(Math.random() * pool.length);
            while (pool[n] === this.currentName()) n = Math.floor(Math.random() * pool.length);
            return pool[n];
          })()
        : pool[(pool.indexOf(this.currentName()) + 1 + pool.length) % pool.length];
    await this.load(pick, announce);
  }
}
