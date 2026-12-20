// ---------------------------------------------------------------------------
// preload.ts — bootstrap only.
//
// The YouTube Music page is the hidden engine; everything visible belongs to
// our own shell. YouTube enforces Trusted Types, so this file (and the modules
// it pulls in) never touches innerHTML — text nodes and createElement only.
// ---------------------------------------------------------------------------
import { ipcRenderer } from 'electron';
import { createAudioEngine } from './audioEngine';
import { MediaLayer } from './medialayer';
import { Shell } from './shell';
import * as engine from './engine';

const IS_YOUTUBE =
  (location.protocol === 'https:' || location.protocol === 'http:') &&
  (location.hostname === 'youtube.com' || location.hostname.endsWith('.youtube.com'));

/** Safe <style> writer: style.textContent is a Trusted Types sink. */
export function setStyleText(style: HTMLStyleElement, css: string): void {
  while (style.firstChild) style.removeChild(style.firstChild);
  style.appendChild(document.createTextNode(css));
}

function readShellCss(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fs = require('fs') as typeof import('fs');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const path = require('path') as typeof import('path');
    return fs.readFileSync(path.join(__dirname, 'widget.css'), 'utf8');
  } catch {
    return '';
  }
}

let installed = false;

function install(): void {
  if (installed || !document.body) return;
  installed = true;

  const base = document.createElement('style');
  base.id = 'ys-base';
  setStyleText(base, readShellCss());

  const themeStyle = document.createElement('style');
  themeStyle.id = 'ys-theme';

  document.head.appendChild(base);
  document.head.appendChild(themeStyle);
  document.body.classList.add('ys-full');

  let toast: (msg: string) => void = (msg) => console.info(`[youtube-storm] ${msg}`);
  const audio = createAudioEngine();
  const media = new MediaLayer((msg) => toast(msg));
  const shell = new Shell(media, audio);

  try {
    shell.build();
  } catch (err) {
    console.error('[youtube-storm] shell build failed:', err);
    return;
  }
  toast = (msg) => shell.toast(msg);
  console.info('[youtube-storm] custom glass shell injected');

  // Tap the engine's media element for the EQ. This can only happen after the
  // first real user gesture: createMediaElementSource into a suspended
  // AudioContext would mute playback, so we wait for a click or keypress.
  let tapped = false;
  let armed = false;
  const pump = (): void => {
    const m = engine.media();
    if (!m) return;
    if (tapped) {
      // YouTube Music occasionally swaps its media element; follow it, or the
      // EQ silently stops carrying the music.
      if (audio.attachedElement() === m) return;
      audio.detach();
      tapped = false;
      console.warn('[youtube-storm] engine swapped its media element — re-tapping the EQ');
    }
    if (audio.attach(m)) {
      tapped = true;
      console.info('[youtube-storm] playback routed through the 10-band EQ');
    }
  };
  const arm = (): void => {
    armed = true;
    if (tapped) void audio.resume();
    else pump();
  };
  window.addEventListener('pointerdown', arm, true);
  window.addEventListener('keydown', arm, true);
  window.setInterval(() => {
    if (armed) pump();
  }, 1500);

  // Hero + widget sync, progress, and auto-shuffle on song change.
  window.setInterval(() => {
    try {
      shell.tick();
    } catch {
      /* engine mid-navigation; try again next tick */
    }
  }, 1000);

  // Volume guard: YouTube Music rewrites the media element's volume on its own
  // (track boundaries, mid-track loudness ramps). Re-assert the user's slider
  // choice on a fast, cheap timer so a wrong-volume blip never outstays a few
  // hundred ms. This only reads/writes volume, never touches the heavy sync.
  window.setInterval(() => {
    try {
      shell.reassertVolume();
    } catch {
      /* element mid-swap; try again */
    }
  }, 250);

  // Let YouTube Music own document.title once a track starts — the window and
  // taskbar label then read like a real music player.
  document.title = 'V';

  ipcRenderer.on('storm:mode', (_e, mode: 'full' | 'widget') => shell.setMode(mode));
  ipcRenderer.on('storm:theme', (_e, payload: { name: string; css: string }) => {
    setStyleText(themeStyle, payload.css);
    shell.themeApplied();
    shell.toast(`Theme: ${payload.name}`);
    shell.markActiveTheme(payload.name);
  });
  ipcRenderer.on('storm:command', (_e, cmd: 'toggle' | 'prev' | 'next') => engine.command(cmd));
  ipcRenderer.on('storm:login-mode', (_e, on: boolean) => shell.setLoginMode(on));
  ipcRenderer.on('storm:toast', (_e, msg: string) => shell.toast(msg));
  // Driver trouble: the main process asks us to stop feeding it video frames.
  ipcRenderer.on('storm:gpu-lost', () => media.dropVideo());

  // Phone bridge: shell snapshots go to the main process, which writes them to
  // %APPDATA%\V\bridge.json for pc_host to relay to the V audio phone app;
  // commands from the phone are routed back into the shell.
  window.setInterval(() => {
    try {
      shell.collectBridge();
    } catch {
      /* engine mid-navigation; next pass */
    }
  }, 2000);
  ipcRenderer.on('bridge:cmd', (_e, cmd: { action?: string; href?: string }) => {
    try {
      shell.applyBridgeCommand(cmd);
    } catch {
      /* page mid-navigation; the command is dropped */
    }
  });

  void media.start();
  void shell.showWelcomeIfNeeded();

  // First paint of the grid once the engine is up, without ever navigating
  // away from a page the user may already be looking at.
  void engine.waitFor('ytmusic-app', 15000).then(() => {
    void shell.restoreView();
  });
}

// The preload runs before the document exists, so wait for <body> by polling;
// documentElement can be null at this point, which rules out MutationObserver.
function scheduleInstall(): void {
  const attempt = (): boolean => {
    if (!document.body) return false;
    install();
    return true;
  };
  if (attempt()) return;
  document.addEventListener(
    'DOMContentLoaded',
    () => {
      attempt();
    },
    { once: true }
  );
  const timer = window.setInterval(() => {
    if (attempt()) window.clearInterval(timer);
  }, 250);
  window.setTimeout(() => window.clearInterval(timer), 30000);
}

if (IS_YOUTUBE) scheduleInstall();
