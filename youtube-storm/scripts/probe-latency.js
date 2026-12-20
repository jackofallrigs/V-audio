// Where does the pause after a tap actually go? Samples the page every 40 ms and
// splits the wait into: YouTube moving the address, YouTube having the content
// ready, our grid catching up, and audio actually starting.
//   electron . --remote-debugging-port=9223   &&   node scripts/probe-latency.js
const PORT = Number(process.env.YS_PROBE_PORT || 9223);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ROWS = 'ytmusic-song-renderer, ytmusic-responsive-list-item-renderer, ytmusic-data-bound-list-item-renderer';

async function connect() {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
  const page = list.find((t) => t.type === 'page' && (t.url || '').startsWith('https://music.youtube.com'));
  if (!page) throw new Error('no music.youtube.com target');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res);
    ws.addEventListener('error', () => rej(new Error('ws failed')));
  });
  let nextId = 1;
  const pending = new Map();
  ws.addEventListener('message', (e) => {
    const msg = JSON.parse(typeof e.data === 'string' ? e.data : String(e.data));
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  });
  const send = (method, params = {}) =>
    new Promise((res) => {
      const id = nextId++;
      pending.set(id, res);
      ws.send(JSON.stringify({ id, method, params }));
    });
  const ev = async (expression) => {
    const msg = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    const body = msg.result ?? {};
    if (body.exceptionDetails) throw new Error(body.exceptionDetails.exception?.description ?? 'page error');
    return body.result?.value;
  };
  await send('Runtime.enable');
  return { ws, ev };
}

/** Clicks card #index and reports the timeline of everything that follows. */
function timeTap(ev, index, mode, target) {
  return ev(`(async () => {
    const ROWS = ${JSON.stringify(ROWS)};
    const cards = [...document.querySelectorAll('.ys-grid .ys-card-tile, .ys-grid .ys-row-item')];
    const n = cards[${index}];
    if (!n) return null;
    const titleOf = (el) => (el.querySelector('.title, yt-formatted-string[data-title]')?.textContent ?? '').trim();
    const liveRows = () => [...document.querySelectorAll(ROWS)].filter((x) => x.getClientRects().length > 0);
    const beforePath = location.pathname;
    const beforeHead = titleOf(liveRows()[0] ?? document.createElement('div'));
    const t = ${JSON.stringify(target || '')}.toLowerCase();
    const t0 = performance.now();
    const at = (name) => Math.round(performance.now() - t0);
    const out = { title: (n.querySelector('.ys-tile-title,.ys-row-title')?.textContent ?? '').trim(), kind: n.dataset.kind };
    n.click();
    const until = performance.now() + 12000;
    while (performance.now() < until) {
      if (out.url === undefined && location.pathname !== beforePath) out.url = at();
      if (out.engineReady === undefined) {
        const h = titleOf(liveRows()[0] ?? document.createElement('div'));
        if (location.pathname !== beforePath && h && h !== beforeHead) out.engineReady = at();
      }
      if (out.grid === undefined && /songs|collections/.test(document.querySelector('.ys-strip-sub')?.textContent ?? '')) out.grid = at();
      if (out.hero === undefined && t) {
        const h = (document.querySelector('.ys-hero-title')?.textContent ?? '').trim().toLowerCase();
        if (h.includes(t.slice(0, 14))) out.hero = at();
      }
      if (out.player === undefined && t) {
        const p = (document.querySelector('ytmusic-player-bar #video-title, ytmusic-player-bar yt-formatted-string')?.textContent ?? '').trim().toLowerCase();
        if (p.includes(t.slice(0, 14))) out.player = at();
      }
      if (out.audio === undefined) {
        const m = document.querySelector('ytmusic-app audio, ytmusic-app video');
        if (m && !m.paused && m.currentTime > 0.4) out.audio = at();
      }
      const done = ${JSON.stringify(mode)} === 'song'
        ? out.player !== undefined && out.audio !== undefined
        : out.grid !== undefined && out.engineReady !== undefined;
      if (done) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    out.total = Math.round(performance.now() - t0);
    out.where = location.pathname + location.search.slice(0, 26);
    return out;
  })()`);
}

async function tap(ev, label, nav, index, mode) {
  await ev(`document.querySelector('.ys-navitem[data-nav="${nav}"]')?.click()`);
  await sleep(6500);
  const card = await ev(`(() => {
    const n = [...document.querySelectorAll('.ys-grid .ys-card-tile, .ys-grid .ys-row-item')][${index}];
    return n ? (n.querySelector('.ys-tile-title,.ys-row-title')?.textContent ?? '').trim() : null;
  })()`);
  if (!card) {
    console.log(`${label}: nothing at #${index}`);
    return;
  }
  const o = await timeTap(ev, index, mode, mode === 'song' ? card : '');
  if (!o) return;
  const parts = [];
  for (const k of ['url', 'engineReady', 'grid', 'hero', 'player', 'audio']) {
    if (o[k] !== undefined) parts.push(`${k} ${o[k]}ms`);
  }
  console.log(`${label} "${o.title}" [${o.kind}] -> ${o.where}`);
  console.log(`   ${parts.join(' · ')}${o.total !== undefined ? ` || waited ${o.total}ms` : ''}`);
  if (o.engineReady !== undefined && o.grid !== undefined) {
    console.log(`   our overhead after YouTube had it ready: ${o.grid - o.engineReady}ms`);
  }
  await sleep(600);
}

async function main() {
  const { ws, ev } = await connect();
  for (const i of [0, 2, 4]) await tap(ev, 'playlist ', 'library', i, 'playlist');
  for (const i of [1, 3]) await tap(ev, 'home     ', 'home', i, 'playlist');
  await tap(ev, 'song     ', 'library', 0, 'song');
  await tap(ev, 'song     ', 'library', 2, 'song');
  ws.close();
  process.exit(0);
}

main().catch((e) => {
  console.log(`probe failed: ${e.message}`);
  process.exit(1);
});
