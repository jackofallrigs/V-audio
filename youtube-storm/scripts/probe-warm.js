// Does the tap paint immediately, and is what it paints the right thing?
// Cold open = first time this session; warm open = tapping the same playlist again.
//   electron . --remote-debugging-port=9223   &&   node scripts/probe-warm.js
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

/** Clicks card #index, then reports when the screen first reacts and when the right list is up. */
function tapAndWatch(ev, index) {
  return ev(`(async () => {
    const ROWS = ${JSON.stringify(ROWS)};
    const cards = [...document.querySelectorAll('.ys-grid .ys-card-tile, .ys-grid .ys-row-item')];
    const n = cards[${index}];
    if (!n) return null;
    const engineHead = () => {
      const live = [...document.querySelectorAll(ROWS)].filter((x) => x.getClientRects().length > 0);
      return (live[0]?.querySelector('.title, yt-formatted-string[data-title]')?.textContent ?? '').trim();
    };
    const ourHead = () => (document.querySelector('.ys-grid .ys-row-item .ys-row-title')?.textContent ?? '').trim();
    const before = { head: engineHead(), sub: document.querySelector('.ys-strip-sub')?.textContent ?? '', title: document.querySelector('.ys-strip-title')?.textContent ?? '' };
    const t0 = performance.now();
    const at = () => Math.round(performance.now() - t0);
    const out = { tapped: (n.querySelector('.ys-tile-title,.ys-row-title')?.textContent ?? '').trim() };
    n.click();
    const until = performance.now() + 12000;
    while (performance.now() < until) {
      const sub = document.querySelector('.ys-strip-sub')?.textContent ?? '';
      if (out.painted === undefined && (document.querySelector('.ys-skeleton') || (document.querySelector('.ys-grid .ys-row-item') && document.querySelector('.ys-strip-title')?.textContent !== before.title))) out.painted = at();
      if (out.titleSet === undefined && document.querySelector('.ys-strip-title')?.textContent !== before.title) out.titleSet = at();
      if (out.rightList === undefined && /songs/.test(sub) && ourHead() && ourHead() === engineHead()) out.rightList = at();
      if (out.rightList !== undefined) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    out.total = Math.round(performance.now() - t0);
    out.rows = document.querySelectorAll('.ys-grid .ys-row-item').length;
    out.header = (document.querySelector('.ys-strip-title')?.textContent ?? '').trim();
    out.headRow = ourHead();
    return out;
  })()`);
}

/** Taps a row out of a list that is only cached so far, and checks it plays. */
function tapRowDuringRefresh(ev, index, title) {
  return ev(`(async () => {
    const cards = [...document.querySelectorAll('.ys-grid .ys-row-item:not(.ys-skeleton)')];
    const n = cards[${index}];
    if (!n) return null;
    const want = (n.querySelector('.ys-row-title')?.textContent ?? '').trim();
    const t0 = performance.now();
    const at = () => Math.round(performance.now() - t0);
    n.click();
    const out = { row: want };
    const until = performance.now() + 14000;
    while (performance.now() < until) {
      if (out.marked === undefined && n.classList.contains('ys-starting')) out.marked = at();
      const m = document.querySelector('ytmusic-app audio, ytmusic-app video');
      const p = (document.querySelector('ytmusic-player-bar #video-title, ytmusic-app ytmusic-player-bar yt-formatted-string')?.textContent ?? '').trim();
      if (out.playing === undefined && p.toLowerCase().includes(want.toLowerCase().slice(0, 14)) && m && !m.paused && m.currentTime > 0.3) out.playing = at();
      if (out.playing !== undefined) break;
      await new Promise((r) => setTimeout(r, 60));
    }
    out.hero = (document.querySelector('.ys-hero-title')?.textContent ?? '').trim();
    out.toast = [...document.querySelectorAll('.ys-toast-text, .ys-toast div')].map((x) => x.textContent.trim()).filter(Boolean).slice(-1)[0] ?? '';
    return out;
  })()`);
}

async function openFromLibrary(ev, index, label) {
  await ev(`document.querySelector('.ys-navitem[data-nav="library"]')?.click()`);
  await sleep(7000);
  const o = await tapAndWatch(ev, index);
  if (!o) {
    console.log(`${label}: no card at #${index}`);
    return null;
  }
  console.log(`${label} "${o.tapped}" -> header "${o.header}" (${o.rows} rows, first "${o.headRow}")`);
  console.log(`   screen reacted: ${o.painted}ms · new title: ${o.titleSet}ms · correct list on screen: ${o.rightList}ms`);
  return o;
}

async function main() {
  const { ws, ev } = await connect();

  // Cold: first time this session.
  const first = await openFromLibrary(ev, 2, 'cold  ');
  // Warm: same playlist again — should paint from cache straight away.
  await sleep(1500);
  await openFromLibrary(ev, 2, 'warm  ');
  // Queue a song out of a warm list while it is still refreshing: same playlist
  // as above, so the rows on screen are the cached ones.
  await ev(`document.querySelector('.ys-navitem[data-nav="library"]')?.click()`);
  await sleep(7000);
  await ev(`(async () => {
    const n = [...document.querySelectorAll('.ys-grid .ys-card-tile, .ys-grid .ys-row-item')][2];
    n?.click();
    return !!n;
  })()`);
  await sleep(260); // grab a row while the cached list is still provisional
  const q = await tapRowDuringRefresh(ev, 3, '');
  if (q) {
    console.log(`queued row "${q.row}" -> marked starting at ${q.marked}ms, actually playing at ${q.playing}ms · hero "${q.hero}"${q.toast ? ` · toast "${q.toast}"` : ''}`);
  }
  // Correctness after all of this.
  const st = await ev(`(() => {
    const live = [...document.querySelectorAll(${JSON.stringify(ROWS)})].filter((x) => x.getClientRects().length > 0);
    return {
      header: (document.querySelector('.ys-strip-title')?.textContent ?? '').trim(),
      our: [...document.querySelectorAll('.ys-grid .ys-row-item .ys-row-title')].map((n) => n.textContent.trim()),
      engine: live.map((n) => (n.querySelector('.title, yt-formatted-string[data-title]')?.textContent ?? '').trim()).filter(Boolean),
      url: location.pathname + location.search.slice(0, 30),
    };
  })()`);
  console.log(`after: "${st.header}" @ ${st.url} · rows app=${st.our.length} engine=${st.engine.length} ${st.our.length === st.engine.length ? 'ROWS-OK' : 'ROWS-DIFF'} · first "${st.our[0]}" vs "${st.engine[0]}" ${st.our[0] === st.engine[0] ? 'MATCH' : 'DIFF'}`);

  // A plain song tap on a list that is already loaded: what the user waits for.
  const song = await ev(`(async () => {
    const rows = [...document.querySelectorAll('.ys-grid .ys-row-item[data-kind="song"]:not(.ys-skeleton)')];
    const n = rows[5] ?? rows[0];
    if (!n) return null;
    const want = (n.querySelector('.ys-row-title')?.textContent ?? '').trim();
    const t0 = performance.now();
    const at = () => Math.round(performance.now() - t0);
    n.click();
    const out = { row: want };
    const until = performance.now() + 9000;
    while (performance.now() < until) {
      if (out.hero === undefined && (document.querySelector('.ys-hero-title')?.textContent ?? '').trim().toLowerCase().includes(want.slice(0, 14).toLowerCase())) out.hero = at();
      if (out.mark === undefined && n.classList.contains('ys-starting')) out.mark = at();
      const m = document.querySelector('ytmusic-app audio, ytmusic-app video');
      const p = (document.querySelector('ytmusic-player-bar #video-title, ytmusic-player-bar yt-formatted-string')?.textContent ?? '').trim();
      if (out.player === undefined && p.toLowerCase().includes(want.slice(0, 14).toLowerCase())) out.player = at();
      if (out.audio === undefined && m && !m.paused && m.currentTime > 0.4) out.audio = at();
      if (out.player !== undefined) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    return out;
  })()`);
  if (song) {
    console.log(`song tap "${song.row}" -> row lit ${song.mark}ms · hero named it ${song.hero}ms · player bar named it ${song.player}ms · audio rolling at ${song.audio}ms`);
  }

  ws.close();
  process.exit(0);
}

main().catch((e) => {
  console.log(`probe failed: ${e.message}`);
  process.exit(1);
});
