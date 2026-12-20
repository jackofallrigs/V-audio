// ---------------------------------------------------------------------------
// visualizer.ts — the hero's playback row.
//
// The media control: a real progress bar (`.ys-progress`) — click, drag or use
// the arrow keys to seek; it has a track, an accent fill and a thumb, like a
// proper media player transport, with elapsed / total time under it.
//
// The old 64-bar spectrum that sat on top of it is switched off (`spectrum =
// false`): it only tracked the music while the Web Audio tap was live, and fell
// back to a synthetic wave otherwise, so it read as decoration rather than as
// part of the transport.
// ---------------------------------------------------------------------------

export interface ScrubSource {
  /** Frequency bins (0-255). Returns false when there is no live signal. */
  levels(out: Uint8Array): boolean;
  /** Current playback position and duration in seconds. */
  progress(): { now: number; dur: number };
  seek(fraction: number): void;
  playing(): boolean;
}

const BARS = 64;
const STEP = 1 / 200; // physics runs at 200 Hz even though rAF is vsync-capped
const SEEK_THROTTLE_MS = 90; // a drag must not spam the media element with seeks

function fmt(t: number): string {
  if (!Number.isFinite(t) || t < 0) return '0:00';
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

export class VisualizerScrubber {
  readonly canvas: HTMLCanvasElement;
  readonly rail: HTMLDivElement;
  /** Off by default: the hero shows the seek bar only, no spectrum band. */
  spectrum = false;
  private ctx2d: CanvasRenderingContext2D | null;
  private fill: HTMLDivElement;
  private thumb: HTMLDivElement;
  private timesWrap: HTMLDivElement;
  private nowEl: HTMLSpanElement;
  private durEl: HTMLSpanElement;

  private heights = new Float32Array(BARS);
  private velocities = new Float32Array(BARS);
  private targets = new Float32Array(BARS);
  private gain = 1;
  private bins = new Uint8Array(BARS);
  private acc = 0;
  private lastFrame = 0;
  private running = false;
  private dragging = false;
  private dragFraction = 0;
  private lastSeekAt = 0;
  private lastSeekFraction = -1;
  private idleFrames = 0;
  private paintTick = 0;
  private accent = '#8fd6ff';
  private accentCheck = 0;
  private width = 0;
  private height = 0;

  constructor(private source: ScrubSource) {
    this.canvas = document.createElement('canvas');
    this.canvas.id = 'visualizer-scrubber';
    this.canvas.setAttribute('aria-hidden', 'true');
    this.ctx2d = this.canvas.getContext('2d');

    // --- the actual progress bar ---
    this.rail = document.createElement('div');
    this.rail.className = 'ys-progress';
    this.rail.tabIndex = 0;
    this.rail.setAttribute('role', 'slider');
    this.rail.setAttribute('aria-label', 'Seek');
    this.rail.setAttribute('aria-valuemin', '0');
    this.rail.setAttribute('aria-valuemax', '100');
    this.rail.setAttribute('aria-valuenow', '0');

    const track = document.createElement('div');
    track.className = 'ys-progress-track';
    this.fill = document.createElement('div');
    this.fill.className = 'ys-progress-fill';
    this.thumb = document.createElement('div');
    this.thumb.className = 'ys-progress-thumb';
    this.rail.append(track, this.fill, this.thumb);

    const beginDrag = (e: PointerEvent) => {
      this.dragging = true;
      this.rail.classList.add('dragging');
      this.rail.setPointerCapture(e.pointerId);
      this.applyDrag(e, true);
    };
    this.rail.addEventListener('pointerdown', beginDrag);
    this.rail.addEventListener('pointermove', (e) => {
      if (this.dragging) this.applyDrag(e, false);
    });
    const endDrag = (e: PointerEvent) => {
      if (!this.dragging) return;
      this.dragging = false;
      this.rail.classList.remove('dragging');
      try {
        this.rail.releasePointerCapture(e.pointerId);
      } catch {
        /* pointer already released */
      }
      this.source.seek(this.dragFraction); // commit the final position
      this.lastSeekFraction = -1;
    };
    this.rail.addEventListener('pointerup', endDrag);
    this.rail.addEventListener('pointercancel', endDrag);

    this.rail.addEventListener('keydown', (e) => {
      const { now, dur } = this.source.progress();
      if (dur <= 0) return;
      const step = e.shiftKey ? 30 : 5;
      let target: number | null = null;
      if (e.key === 'ArrowRight') target = now + step;
      else if (e.key === 'ArrowLeft') target = now - step;
      else if (e.key === 'Home') target = 0;
      else if (e.key === 'End') target = dur - 1;
      else if (e.key === 'PageUp') target = now + 60;
      else if (e.key === 'PageDown') target = now - 60;
      if (target === null) return;
      e.preventDefault();
      this.source.seek(Math.max(0, Math.min(1, target / dur)));
    });

    this.timesWrap = document.createElement('div');
    this.timesWrap.className = 'ys-viz-times';
    this.nowEl = document.createElement('span');
    this.nowEl.textContent = '0:00';
    this.durEl = document.createElement('span');
    this.durEl.textContent = '0:00';
    this.timesWrap.append(this.nowEl, this.durEl);
  }

  mount(parent: HTMLElement): void {
    if (this.spectrum) parent.appendChild(this.canvas);
    parent.appendChild(this.rail);
    parent.appendChild(this.timesWrap);
    this.resize();
    window.addEventListener('resize', () => this.resize());
  }

  get timesElement(): HTMLDivElement {
    return this.timesWrap;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.lastFrame = performance.now();
    requestAnimationFrame((t) => this.frame(t));
  }

  stop(): void {
    this.running = false;
  }

  private applyDrag(e: PointerEvent, force: boolean): void {
    const rect = this.rail.getBoundingClientRect();
    this.dragFraction = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const now = performance.now();
    if (
      force ||
      (now - this.lastSeekAt > SEEK_THROTTLE_MS && Math.abs(this.dragFraction - this.lastSeekFraction) > 0.004)
    ) {
      this.lastSeekAt = now;
      this.lastSeekFraction = this.dragFraction;
      this.source.seek(this.dragFraction);
    }
  }

  private resize(): void {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = Math.max(1, Math.round(rect.width));
    this.height = Math.max(1, Math.round(rect.height));
    this.canvas.width = Math.round(this.width * dpr);
    this.canvas.height = Math.round(this.height * dpr);
    if (this.ctx2d) this.ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  /** Refresh the theme gradient colour (themes swap --accent-color live). */
  private readAccent(now: number): void {
    if (now - this.accentCheck < 400) return;
    this.accentCheck = now;
    const value = getComputedStyle(document.documentElement).getPropertyValue('--accent-color').trim();
    if (value) this.accent = value;
  }

  private frame(ts: number): void {
    if (!this.running) return;
    const dt = Math.min(0.05, (ts - this.lastFrame) / 1000);
    this.lastFrame = ts;

    // Transport only: the bar and the two time labels are cheap, so refresh them
    // once per frame and never touch the FFT, the theme query or the bar physics.
    if (!this.spectrum) {
      const { now, dur } = this.source.progress();
      const fraction = this.dragging ? this.dragFraction : dur > 0 ? now / dur : 0;
      this.syncRail(fraction, now, dur);
      this.nowEl.textContent = fmt(this.dragging ? this.dragFraction * dur : now);
      this.durEl.textContent = dur > 0 ? fmt(dur) : '0:00';
      requestAnimationFrame((t) => this.frame(t));
      return;
    }

    this.readAccent(ts);

    // Paused and untouched, the wave barely moves: render it at half rate so the
    // idle app costs less.
    if (!this.dragging && !this.source.playing()) {
      this.idleFrames += 1;
      if (this.idleFrames % 2 === 1) {
        this.acc += dt;
        requestAnimationFrame((t) => this.frame(t));
        return;
      }
    } else {
      this.idleFrames = 0;
    }

    this.acc += dt;
    while (this.acc >= STEP) {
      this.step(STEP, ts / 1000);
      this.acc -= STEP;
    }

    if (!this.spectrum) {
      requestAnimationFrame((t) => this.frame(t));
      return;
    }

    // 30 fps is plenty for 64 spring-smoothed bars, and painting (the glow in
    // particular) is the expensive half of this loop.
    this.paintTick = (this.paintTick + 1) % 2;
    if (this.paintTick !== 0) {
      requestAnimationFrame((t) => this.frame(t));
      return;
    }

    this.draw();
    requestAnimationFrame((t) => this.frame(t));
  }

  private step(dt: number, time: number): void {
    const live = this.spectrum ? this.source.levels(this.bins) : false;
    const { now, dur } = this.source.progress();
    const fraction = this.dragging ? this.dragFraction : dur > 0 ? now / dur : 0;
    const playing = this.dragging ? true : this.source.playing();

    this.syncRail(fraction, now, dur);

    if (!this.spectrum) {
      const shown = this.dragging ? this.dragFraction * dur : now;
      this.nowEl.textContent = fmt(shown);
      this.durEl.textContent = dur > 0 ? fmt(dur) : '0:00';
      return;
    }

    // The 64 raw bins are 345 Hz wide each, so most of them are near-silent for
    // music. Re-sample them logarithmically (bass gets more bars) and take the
    // peak of each band.
    const binCount = this.bins.length;
    let frameMax = 0;
    for (let i = 0; i < BARS; i++) {
      let target: number;
      if (live) {
        const lo = Math.floor(Math.pow(i / BARS, 2) * (binCount - 1));
        const hi = Math.max(lo + 1, Math.floor(Math.pow((i + 1) / BARS, 2) * (binCount - 1)));
        let peak = 0;
        for (let b = lo; b < hi && b < binCount; b++) if (this.bins[b] > peak) peak = this.bins[b];
        const raw = peak / 255;
        if (raw > frameMax) frameMax = raw;
        // Treble lift: high bands would otherwise read as a flat line.
        target = Math.pow(raw, 0.8) * (0.72 + 0.75 * (i / BARS));
      } else {
        // Idle wave: gentle, quiet, and clearly "not nothing" while paused.
        const calm = playing ? 0.34 : 0.22;
        target =
          calm *
          (0.72 +
            0.28 *
              Math.sin(i * 0.34 + time * (playing ? 2.6 : 1.1)) *
              Math.cos(i * 0.11 - time * 0.7));
      }
      if (fraction > 0 && i / BARS > fraction + 0.02) target *= 0.62;
      this.targets[i] = target;
    }

    if (live) {
      // Auto-gain: let the loudest band of the moment reach ~86% height, but
      // ease the gain so it never flickers and never clips flat.
      const wanted = frameMax > 0.02 ? 0.86 / frameMax : 1;
      this.gain += (Math.min(6, wanted) - this.gain) * Math.min(1, dt * 1.6);
      for (let i = 0; i < BARS; i++) this.targets[i] *= this.gain;
    }

    for (let i = 0; i < BARS; i++) {
      const target = Math.max(0.16, Math.min(1, this.targets[i]));
      const k = target > this.heights[i] ? 420 : 150; // fast attack, slow decay
      this.velocities[i] += (target - this.heights[i]) * k * dt;
      this.velocities[i] *= Math.pow(0.0025, dt); // damping
      this.heights[i] += this.velocities[i] * dt;
      if (this.heights[i] < 0) {
        this.heights[i] = 0;
        this.velocities[i] = 0;
      }
    }

    const shown = this.dragging ? this.dragFraction * dur : now;
    this.nowEl.textContent = fmt(shown);
    this.durEl.textContent = dur > 0 ? fmt(dur) : '0:00';
  }

  /** Keeps the bar's fill, thumb and ARIA values in sync with playback. */
  private syncRail(fraction: number, now: number, dur: number): void {
    const pct = (Math.max(0, Math.min(1, fraction)) * 100).toFixed(2);
    this.fill.style.width = `${pct}%`;
    this.thumb.style.left = `${pct}%`;
    this.rail.setAttribute('aria-valuenow', String(Math.round(Number(pct))));
    this.rail.setAttribute(
      'aria-valuetext',
      dur > 0 ? `${fmt(now)} of ${fmt(dur)}` : 'Nothing playing'
    );
  }

  private draw(): void {
    const g = this.ctx2d;
    if (!g || this.width <= 0) return;
    const w = this.width;
    const h = this.height;
    g.clearRect(0, 0, w, h);

    const fraction = this.dragging
      ? this.dragFraction
      : (() => {
          const { now, dur } = this.source.progress();
          return dur > 0 ? now / dur : 0;
        })();
    const playheadX = fraction * w;

    const slot = w / BARS;
    const barW = Math.max(2, slot * 0.66);
    const radius = barW / 2;

    const gradient = g.createLinearGradient(0, 0, w, 0);
    gradient.addColorStop(0, this.accent);
    gradient.addColorStop(1, 'rgba(255, 255, 255, 0.9)');

    for (let i = 0; i < BARS; i++) {
      const x = i * slot + (slot - barW) / 2;
      const maxH = h - 8;
      const barH = Math.max(3, Math.min(maxH, this.heights[i] * maxH));
      const y = (h - barH) / 2;
      const played = x + barW / 2 <= playheadX;

      if (played) {
        g.fillStyle = gradient;
        g.shadowColor = this.accent;
        g.shadowBlur = 6;
      } else {
        g.fillStyle = 'rgba(255, 255, 255, 0.18)';
        g.shadowBlur = 0;
      }
      this.roundedBar(g, x, y, barW, barH, radius);
      g.fill();
    }
    g.shadowBlur = 0;
  }

  private roundedBar(
    g: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number
  ): void {
    const rr = Math.min(r, w / 2, h / 2);
    g.beginPath();
    g.moveTo(x + rr, y);
    g.lineTo(x + w - rr, y);
    g.quadraticCurveTo(x + w, y, x + w, y + rr);
    g.lineTo(x + w, y + h - rr);
    g.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
    g.lineTo(x + rr, y + h);
    g.quadraticCurveTo(x, y + h, x, y + h - rr);
    g.lineTo(x, y + rr);
    g.quadraticCurveTo(x, y, x + rr, y);
    g.closePath();
  }
}
