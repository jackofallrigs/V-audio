// End-to-end check of the row action menu: Play next / Add to queue /
// Save to playlist, then where "Remove from queue" actually lives.
const PORT = Number(process.env.YS_PROBE_PORT || 9223);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
const page = list.find((t) => t.type === 'page' && (t.url || '').startsWith('https://music.youtube.com'));
if (!page) {
  console.log('no target');
  process.exit(1);
}
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
let id = 1;
const pending = new Map();
ws.addEventListener('message', (e) => {
  const m = JSON.parse(String(e.data));
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m);
    pending.delete(m.id);
  }
});
function send(method, params = {}) {
  return new Promise((r) => {
    const k = id++;
    pending.set(k, r);
    ws.send(JSON.stringify({ id: k, method, params }));
  });
}
const ev = async (x) => {
  const m = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true });
  if (m.result?.exceptionDetails) return 'ERR ' + (m.result.exceptionDetails.exception?.description ?? '');
  return m.result?.result?.value;
};
await send('Runtime.enable');

const vis = `[...document.querySelectorAll('ytmusic-responsive-list-item-renderer')].filter((n) => n.getClientRects().length)`;

console.log('1. row action menu items (Home row)');
console.log(
  await ev(`(async () => {
    const rows = ${vis}.filter((n) => n.querySelector('button[aria-label="Action menu"]'));
    const row = rows[0];
    if (!row) return 'no row with an Action menu';
    const title = (row.querySelector('.title')?.textContent ?? '').trim();
    row.querySelector('button[aria-label="Action menu"]').click();
    await new Promise((r) => setTimeout(r, 1300));
    const popups = [...document.querySelectorAll('ytmusic-menu-popup-renderer')].filter((n) => n.getClientRects().length);
    return JSON.stringify({ row: title, popups: popups.length, items: popups.flatMap((p) => [...p.querySelectorAll('[role="menuitem"]')].map((i) => (i.getAttribute('aria-label') || i.textContent || '').replace(/\\s+/g, ' ').trim())) }, null, 1);
  })()`)
);
await sleep(500);

console.log('2. click "Add to queue" on that row');
console.log(
  await ev(`(async () => {
    const rows = ${vis}.filter((n) => n.querySelector('button[aria-label="Action menu"]'));
    const row = rows[0];
    if (!row) return 'no row';
    const title = (row.querySelector('.title')?.textContent ?? '').trim();
    row.querySelector('button[aria-label="Action menu"]').click();
    await new Promise((r) => setTimeout(r, 1300));
    const item = [...document.querySelectorAll('ytmusic-menu-popup-renderer [role="menuitem"]')].filter((n) => n.getClientRects()).find((i) => /add to queue/i.test((i.getAttribute('aria-label') || '') + (i.textContent || '')));
    if (!item) return 'no Add-to-queue entry';
    item.click();
    await new Promise((r) => setTimeout(r, 1500));
    const toast = [...document.querySelectorAll('ytmusic-notification-text, tp-yt-paper-toast')].map((n) => n.textContent.replace(/\\s+/g, ' ').trim()).filter(Boolean);
    const q = document.querySelector('ytmusic-player-queue#queue');
    return JSON.stringify({ added: title, toast, queueRows: q ? [...q.querySelectorAll('ytmusic-responsive-list-item-renderer')].length : -1 }, null, 1);
  })()`)
);
await sleep(400);

console.log('3. where is the queue toggle now?');
console.log(
  await ev(`JSON.stringify([...document.querySelectorAll('ytmusic-player-bar button, ytmusic-player-bar ytmusic-menu-button-renderer, ytmusic-player-bar ytmusic-toggle-button-renderer')].map((b) => (b.tagName.toLowerCase() + (b.id ? '#' + b.id : '') + '[' + (b.getAttribute('aria-label') || '') + ']')).filter((s) => /queue/i.test(s)))`)
);
console.log(
  await ev(`(() => { const bar = document.querySelector('ytmusic-player-bar'); const right = bar?.querySelector('#right-controls, .center-controls, #controls'); return (right?.outerHTML ?? 'no right controls').replace(/\\s+/g, ' ').slice(0, 900); })()`)
);

console.log('4. open the queue panel via whatever toggle exists');
console.log(
  await ev(`(async () => {
    const cand = [...document.querySelectorAll('ytmusic-player-bar button, ytmusic-player-bar #button')].find((b) => /queue/i.test(b.getAttribute('aria-label') || ''));
    if (cand) { cand.click(); await new Promise((r) => setTimeout(r, 1500)); }
    const q = document.querySelector('ytmusic-player-queue#queue');
    const rows = q ? [...q.querySelectorAll('ytmusic-responsive-list-item-renderer')] : [];
    return JSON.stringify({ toggle: cand ? (cand.getAttribute('aria-label') || cand.id) : 'none', queueVisible: !!q && q.getClientRects().length > 0, queueRows: rows.length, firstRowText: (rows[0]?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60) }, null, 1);
  })()`)
);
await sleep(400);

console.log('5. queue row menu items (looking for Remove from queue)');
console.log(
  await ev(`(async () => {
    const q = document.querySelector('ytmusic-player-queue#queue');
    const row = q?.querySelector('ytmusic-responsive-list-item-renderer');
    if (!row) return 'no queue row to inspect';
    const btn = row.querySelector('button[aria-label="Action menu"]') || row.querySelector('#button');
    if (!btn) return 'no menu handle on queue row';
    btn.click();
    await new Promise((r) => setTimeout(r, 1300));
    const items = [...document.querySelectorAll('ytmusic-menu-popup-renderer [role="menuitem"]')].filter((n) => n.getClientRects());
    return JSON.stringify({ items: items.map((i) => (i.getAttribute('aria-label') || i.textContent || '').replace(/\\s+/g, ' ').trim()) }, null, 1);
  })()`)
);
await sleep(400);

console.log('6. click "Remove from queue"');
console.log(
  await ev(`(async () => {
    const before = document.querySelectorAll('ytmusic-player-queue#queue ytmusic-responsive-list-item-renderer').length;
    const item = [...document.querySelectorAll('ytmusic-menu-popup-renderer [role="menuitem"]')].filter((n) => n.getClientRects()).find((i) => /remove from queue/i.test((i.getAttribute('aria-label') || '') + (i.textContent || '')));
    if (!item) return 'no Remove-from-queue entry';
    item.click();
    await new Promise((r) => setTimeout(r, 1600));
    const after = document.querySelectorAll('ytmusic-player-queue#queue ytmusic-responsive-list-item-renderer').length;
    return JSON.stringify({ before, after }, null, 1);
  })()`)
);

ws.close();
process.exit(0);
