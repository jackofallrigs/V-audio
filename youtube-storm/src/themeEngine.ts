import * as fs from 'fs';
import * as path from 'path';
import type { BrowserWindow } from 'electron';
import chokidar from 'chokidar';

const DEFAULT_THEME_FILES: Record<string, string> = {
  'midnight-storm.css': `:root {
  --sky-top: #05070f;
  --sky-bottom: #101a30;
  --glass-bg: rgba(10, 13, 22, 0.56);
  --glass-bg-strong: rgba(6, 8, 15, 0.75);
  --glass-border: rgba(125, 211, 252, 0.18);
  --glass-blur: 26px;
  --accent-color: #7dd3fc;
  --accent-2: #38bdf8;
  --rain-color: rgba(125, 211, 252, 0.2);
  --lightning-color: #bae6fd;
}
`,
  'cyberpunk-rain.css': `:root {
  --sky-top: #0a0616;
  --sky-bottom: #221036;
  --glass-bg: rgba(12, 8, 24, 0.58);
  --glass-bg-strong: rgba(7, 4, 16, 0.76);
  --glass-border: rgba(255, 64, 220, 0.3);
  --glass-blur: 22px;
  --accent-color: #ff3ec8;
  --accent-2: #b39bff;
  --rain-color: rgba(0, 240, 255, 0.35);
  --lightning-color: #7df9ff;
}
`,
  'golden-dusk.css': `:root {
  --sky-top: #150a03;
  --sky-bottom: #30180a;
  --glass-bg: rgba(22, 13, 6, 0.56);
  --glass-bg-strong: rgba(13, 8, 3, 0.75);
  --glass-border: rgba(251, 191, 36, 0.22);
  --glass-blur: 26px;
  --accent-color: #fbbf24;
  --accent-2: #fb923c;
  --rain-color: rgba(251, 146, 60, 0.2);
  --lightning-color: #fcd34d;
}
`,
};

/**
 * Vencord-style live theme pairing.
 * - Watches themes/ for .css changes and hot-broadcasts the new CSS instantly.
 * - Supports an optional --bg-video: "filename.mp4"; variable inside a theme:
 *   when present, the renderer loads that video; the user can still override
 *   manually from the widget's Video Switcher button.
 */
export class ThemeEngine {
  private dir: string;
  private winFn: () => BrowserWindow | null;
  private watcher: chokidar.FSWatcher;
  private order: string[] = [];
  private current = 0;

  constructor(dir: string, winFn: () => BrowserWindow | null) {
    this.dir = dir;
    this.winFn = winFn;

    // Seed defaults on first run.
    if (!fs.existsSync(dir) || fs.readdirSync(dir).length === 0) {
      fs.mkdirSync(dir, { recursive: true });
      for (const [name, css] of Object.entries(DEFAULT_THEME_FILES)) {
        fs.writeFileSync(path.join(dir, name), css);
      }
    }
    this.refreshOrder();

    this.watcher = chokidar.watch(path.join(dir, '*.css'), {
      ignoreInitial: true,
      awaitWriteFinish: { stabilityThreshold: 80, pollInterval: 40 },
    });
    this.watcher.on('add', () => this.onFilesChanged());
    this.watcher.on('change', () => this.onFilesChanged());
    this.watcher.on('unlink', () => this.onFilesChanged());
  }

  names(): string[] {
    return this.order;
  }

  currentName(): string | null {
    return this.order[this.current] ?? null;
  }

  /** One-click switch used by the Settings modal. Returns false if unknown. */
  select(name: string): boolean {
    this.refreshOrder();
    const idx = this.order.findIndex((f) => f === name);
    if (idx < 0) return false;
    this.current = idx;
    this.broadcast(this.order[idx]);
    return true;
  }

  /** Broadcast the currently active theme (used at startup). */
  applyCurrent(): void {
    const name = this.order[this.current];
    if (name) this.broadcast(name);
  }

  private refreshOrder(): void {
    this.order = fs.readdirSync(this.dir).filter((f) => f.endsWith('.css')).sort();
    if (this.current >= this.order.length) this.current = 0;
  }

  private broadcast(name: string): void {
    const w = this.winFn();
    if (!w) return;
    let css = '';
    try {
      css = fs.readFileSync(path.join(this.dir, name), 'utf8');
    } catch {
      return;
    }
    w.webContents.send('storm:theme', { name, css });
  }

  private onFilesChanged(): void {
    this.refreshOrder();
    // Instant reload of whatever theme is currently active.
    const name = this.order[this.current];
    if (name) this.broadcast(name);
  }

  next(): void {
    this.refreshOrder();
    if (this.order.length === 0) return;
    this.current = (this.current + 1) % this.order.length;
    const name = this.order[this.current];
    if (name) this.broadcast(name);
  }

  dispose(): void {
    void this.watcher.close();
  }
}