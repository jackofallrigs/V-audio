// Finds how the engine marks the page that is actually showing, so scraping can
// ignore the previous page it leaves mounted in the DOM.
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
  await ev(`document.querySelector('.ys-navitem[data-nav="home"]')?.click()`);
  await sleep(7000);
  await ev(`(() => { const n=[...document.querySelectorAll(${JSON.stringify(ROWS)})][0]; window.__oldRow = n; return n ? n.querySelector('.title')?.textContent?.trim() : null; })()`);
  await ev(`[...document.querySelectorAll('.ys-grid .ys-card-tile, .ys-grid .ys-row-item')][0]?.click()`);
  await sleep(6000);

  const info = await ev(`(() => {
    const desc = (n) => n.tagName.toLowerCase() + (n.id ? '#' + n.id : '') + (n.className && typeof n.className === 'string' ? '.' + n.className.trim().split(/\\s+/).slice(0, 3).join('.') : '');
    const chain = (n) => { const out = []; for (let p = n; p && p !== document.body; p = p.parentElement) { const cs = getComputedStyle(p); out.push(desc(p) + (p.hidden ? ' [hidden]' : '') + (p.getAttribute('aria-hidden') === 'true' ? ' [aria-hidden]' : '') + ' display=' + cs.display + ' vis=' + cs.visibility + ' rects=' + p.getClientRects().length); } return out; };
    const rows = [...document.querySelectorAll(${JSON.stringify(ROWS)})];
    const old = window.__oldRow;
    const stillThere = !!old && document.contains(old);
    const fresh = rows.find((r) => r !== old && !(old && old.contains(r)));
    const roots = ['#main-panel', '#main-collapse', 'ytmusic-app-layout', 'ytmusic-browse-response', '#content', 'ytmusic-app'].map((sel) => {
      const all = [...document.querySelectorAll(sel)];
      return { sel, count: all.length, kinds: all.map((n) => desc(n) + ' rects=' + n.getClientRects().length + ' h=' + Math.round(n.getBoundingClientRect().height)) };
    });
    // Which of the row containers is the visible one?
    const holders = [...new Set(rows.map((r) => r.parentElement))].slice(0, 6).map((h) => {
      const kids = [...h.children].filter((c) => c.matches(${JSON.stringify(ROWS)}));
      return { holder: desc(h), rows: kids.length, rects: h.getClientRects().length, path: (() => { const p = []; for (let x = h; x && x !== document.body; x = x.parentElement) p.unshift(desc(x)); return p.join(' > '); })() };
    });
    return { url: location.pathname + location.search, rowCount: rows.length, oldStillInDocument: stillThere, oldChain: old ? chain(old) : [], freshChain: fresh ? chain(fresh) : [], freshTitle: fresh?.querySelector?.('.title')?.textContent?.trim(), roots, holders };
  })()`);

  console.log(`url ${info.url} · rows ${info.rowCount} · old row still in document: ${info.oldStillInDocument}`);
  console.log('\nold (stale) row chain:');
  for (const line of info.oldChain) console.log(`   ${line}`);
  console.log('\nfresh row chain:');
  for (const line of info.freshChain) console.log(`   ${line}`);
  console.log('\nroots:');
  for (const r of info.roots) console.log(`   ${r.sel} x${r.count}: ${r.kinds.join(' | ')}`);
  console.log('\nrow holders:');
  for (const h of info.holders) console.log(`   ${h.holder} rows=${h.rows} rects=${h.rects}\n      ${h.path}`);

  ws.close();
  process.exit(0);
}

main().catch((e) => {
  console.log(`probe failed: ${e.message}`);
  process.exit(1);
});
