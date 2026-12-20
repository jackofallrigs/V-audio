// Search path check + a quick look at what the page is holding in memory.
//   electron . --remote-debugging-port=9223   &&   node scripts/probe-search.js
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
  await send('Performance.enable');
  const metrics = async () => {
    const m = await send('Performance.getMetrics');
    const want = ['JSHeapUsedSize', 'JSHeapTotalSize', 'Nodes', 'Listeners', 'Scripts', 'TaskDuration'];
    const out = {};
    for (const d of m.result?.metrics ?? []) if (want.includes(d.name)) out[d.name] = d.value;
    return out;
  };
  return { ws, ev, metrics };
}

function state(ev) {
  return ev(`(() => {
    const our = [...document.querySelectorAll('.ys-grid .ys-row-item, .ys-grid .ys-card-tile')];
    const ytLive = [...document.querySelectorAll(${JSON.stringify(ROWS)})].filter((n) => n.getClientRects().length > 0);
    const t = (n) => (n.querySelector('.ys-row-title,.ys-tile-title')?.textContent ?? '').trim();
    const e = (n) => (n.querySelector('.title, yt-formatted-string[data-title]')?.textContent ?? '').trim();
    return {
      header: (document.querySelector('.ys-strip-title')?.textContent ?? '').trim(),
      sub: (document.querySelector('.ys-strip-sub')?.textContent ?? '').trim(),
      our: our.map(t),
      ytLive: ytLive.map(e).filter(Boolean),
      url: location.pathname + location.search.slice(0, 40),
    };
  })()`);
}

async function main() {
  const { ws, ev, metrics } = await connect();

  const queries = ['goa trance', 'sonic element'];
  let previous = [];
  for (const q of queries) {
    const t0 = Date.now();
    await ev(`(() => {
      const i = document.querySelector('.ys-search-input');
      i.value = ${JSON.stringify(q)};
      i.focus();
      i.dispatchEvent(new Event('input', { bubbles: true }));
      const go = document.querySelector('.ys-search-go');
      go.click();
      return true;
    })()`);
    let st = await state(ev);
    const until = Date.now() + 12000;
    while (Date.now() < until && !/songs/.test(st.sub)) {
      await sleep(400);
      st = await state(ev);
    }
    const took = Date.now() - t0;
    const fresh = st.our.length > 0 && st.our[0] !== previous[0];
    const agrees = st.our.length > 0 && st.our[0] === st.ytLive[0];
    console.log(`search "${q}" -> "${st.header}" (${st.sub}) in ${took}ms · rows app=${st.our.length} engine-visible=${st.ytLive.length}`);
    console.log(`   first app row: "${st.our[0]}" | first engine row: "${st.ytLive[0]}" ${agrees ? 'MATCHES-PAGE' : 'NOT-THE-PAGE'}`);
    console.log(`   changed from previous query: ${previous.length === 0 ? 'n/a' : fresh ? 'YES' : 'NO — stale results'}`);
    previous = st.our;
  }

  const song = await ev(`(() => {
    const n = document.querySelectorAll('.ys-grid .ys-row-item')[2];
    if (!n) return null;
    const t = (n.querySelector('.ys-row-title')?.textContent ?? '').trim();
    n.click();
    return t;
  })()`);
  if (song) {
    await sleep(5000);
    const now = await ev(`(() => {
      const m = document.querySelector('ytmusic-app audio, ytmusic-app video');
      const t = document.querySelector('ytmusic-player-bar #video-title, ytmusic-player-bar yt-formatted-string')?.textContent?.trim() ?? '';
      return { t, playing: !!m && !m.paused };
    })()`);
    console.log(`search row play "${song}" -> player "${now.t}" playing=${now.playing} ${now.t.toLowerCase().includes(song.toLowerCase().slice(0, 16)) ? 'PLAY-OK' : 'PLAY-WRONG-TRACK'}`);
  }

  const m = await metrics();
  console.log(
    `page cost: heap ${(m.JSHeapUsedSize / 1048576).toFixed(1)} MB of ${(m.JSHeapTotalSize / 1048576).toFixed(1)} MB · ${m.Nodes} DOM nodes · ${m.Listeners} listeners · ${m.Scripts} scripts · CPU ${(m.TaskDuration ?? 0).toFixed(1)}s total`
  );

  ws.close();
  process.exit(0);
}

main().catch((e) => {
  console.log(`probe failed: ${e.message}`);
  process.exit(1);
});
