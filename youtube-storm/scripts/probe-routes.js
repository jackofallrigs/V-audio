// Why does a home -> playlist jump not settle? Watches the engine's own route
// events and counts how many row nodes are reused from the previous page.
//   electron . --remote-debugging-port=9223   &&   node scripts/probe-routes.js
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

async function main() {
  const { ws, ev } = await connect();

  // Arm a recorder inside the page: route events + reused-row counts over time.
  await ev(`(() => {
    const ROWS = ${JSON.stringify(ROWS)};
    window.__rec = { events: [], samples: [], snap: new Set(), t0: 0 };
    const note = (name) => window.__rec.events.push({ name, at: Date.now() - window.__rec.t0, url: location.pathname + location.search });
    for (const name of ['yt-navigate-start', 'yt-navigate-finish', 'yt-navigate-error', 'yt-page-data-updated', 'ytmusic-page-loaded', 'yt-command-executed']) {
      window.addEventListener(name, () => note(name), true);
      document.addEventListener(name, () => note(name + ' (doc)'), true);
    }
    document.addEventListener('click', (e) => { if (e.target.closest?.('.ys-card-tile, .ys-row-item')) note('our-card-click'); }, true);
    return 'armed';
  })()`);

  // Go home, snapshot rows, then tap the first Home playlist card.
  await ev(`document.querySelector('.ys-navitem[data-nav="home"]')?.click()`);
  await sleep(7000);
  console.log('home ready:', await ev(`document.querySelector('.ys-strip-sub')?.textContent`));

  await ev(`(() => {
    window.__rec.t0 = Date.now();
    window.__rec.snap = new Set(document.querySelectorAll(${JSON.stringify(ROWS)}));
    window.__rec.timer = setInterval(() => {
      const rows = [...document.querySelectorAll(${JSON.stringify(ROWS)})];
      window.__rec.samples.push({
        at: Date.now() - window.__rec.t0,
        url: location.pathname + location.search.replace(/(list=\\w{12})\\w+/, '$1'),
        rows: rows.length,
        reused: rows.filter((r) => window.__rec.snap.has(r)).length,
        head: (document.querySelector('#heading, ytmusic-browse-response h1, h1')?.textContent ?? '').replace(/\\s+/g, ' ').trim().slice(0, 30),
      });
    }, 500);
    return window.__rec.snap.size;
  })()`);

  const card = await ev(`(() => {
    const n = [...document.querySelectorAll('.ys-grid .ys-card-tile, .ys-grid .ys-row-item')][0];
    if (!n) return null;
    const t = (n.querySelector('.ys-tile-title,.ys-row-title')?.textContent ?? '').trim();
    n.click();
    return t;
  })()`);
  console.log(`tapped home card "${card}"`);
  await sleep(12000);

  const rec = await ev(`(() => { clearInterval(window.__rec.timer); return { events: window.__rec.events.slice(0, 20), samples: window.__rec.samples, header: document.querySelector('.ys-strip-title')?.textContent, sub: document.querySelector('.ys-strip-sub')?.textContent }; })()`);
  console.log('events:');
  for (const e of rec.events) console.log(`   +${e.at}ms ${e.name} @ ${e.url}`);
  console.log('samples (every 500ms):');
  for (const s of rec.samples) console.log(`   +${s.at}ms ${s.url} rows=${s.rows} reused=${s.reused} head="${s.head}"`);
  console.log(`app header "${rec.header}" sub "${rec.sub}"`);

  ws.close();
  process.exit(0);
}

main().catch((e) => {
  console.log(`probe failed: ${e.message}`);
  process.exit(1);
});
