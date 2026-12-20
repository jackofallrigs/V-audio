// Queue behaviour in a playlist context: open a playlist, start it, add a row to
// the queue, then read what ytmusic-player-queue#queue offers.
const PORT = Number(process.env.YS_PROBE_PORT || 9223);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
const page = list.find((t) => t.type === 'page' && (t.url || '').startsWith('https://music.youtube.com'));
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

console.log('1. open the Peak playlist through the Library (our own UI)');
console.log(
  await ev(`(async () => {
    document.querySelector('.ys-navitem[data-nav="library"]')?.click();
    await new Promise((r) => setTimeout(r, 2500));
    const rows = [...document.querySelectorAll('.ys-row-item[data-kind="playlist"]')];
    const hit = rows.find((r) => (r.getAttribute('title') || '') === 'Peak') || rows[0];
    if (!hit) return 'no playlist rows in our UI';
    hit.click();
    await new Promise((r) => setTimeout(r, 4500));
    return location.pathname + location.search.slice(0, 60) + ' | our rows=' + document.querySelectorAll('.ys-row-item').length;
  })()`)
);

console.log('2. start playback of this playlist from its own play button');
console.log(
  await ev(`(async () => {
    const header = document.querySelector('ytmusic-music-page-header, ytmusic-section-list-renderer');
    const play = [...document.querySelectorAll('ytmusic-play-button-renderer button, #play-button')].filter((n) => n.getClientRects().length)[0];
    if (!play) return 'no play button on the page';
    play.click();
    await new Promise((r) => setTimeout(r, 5000));
    const m = document.querySelector('ytmusic-app audio, ytmusic-app video');
    return 'playing=' + (!!m && !m.paused) + ' at ' + location.pathname;
  })()`)
);

console.log('3. add the 3rd row to the queue and read the queue panel');
console.log(
  await ev(`(async () => {
    const rows = [...document.querySelectorAll('ytmusic-responsive-list-item-renderer')].filter((n) => n.getClientRects() && n.querySelector('button[aria-label="Action menu"]'));
    const row = rows[2] || rows[0];
    const title = (row.querySelector('.title')?.textContent ?? '').trim();
    row.querySelector('button[aria-label="Action menu"]').click();
    await new Promise((r) => setTimeout(r, 1300));
    const item = [...document.querySelectorAll('ytmusic-menu-popup-renderer [role="menuitem"]')].filter((n) => n.getClientRects()).find((i) => /add to queue/i.test(i.textContent || ''));
    if (!item) return 'no Add-to-queue for ' + title;
    item.click();
    await new Promise((r) => setTimeout(r, 2000));
    const q = document.querySelector('ytmusic-player-queue#queue');
    const qRows = q ? [...q.querySelectorAll('ytmusic-responsive-list-item-renderer, ytmusic-data-bound-list-item-renderer, ytmusic-song-renderer')] : [];
    return JSON.stringify({ added: title, queueRows: qRows.length, queueText: (q?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 160) }, null, 1);
  })()`)
);

console.log('4. menu of a queue-panel row (if any) and of the source row');
console.log(
  await ev(`(async () => {
    const q = document.querySelector('ytmusic-player-queue#queue');
    const qRow = q?.querySelector('ytmusic-responsive-list-item-renderer, ytmusic-data-bound-list-item-renderer, ytmusic-song-renderer');
    let fromQueue = 'none';
    if (qRow) {
      const b = qRow.querySelector('button[aria-label="Action menu"], #menu-button, #button');
      if (b) {
        b.click();
        await new Promise((r) => setTimeout(r, 1300));
        fromQueue = [...document.querySelectorAll('ytmusic-menu-popup-renderer [role="menuitem"]')].filter((n) => n.getClientRects()).map((i) => (i.getAttribute('aria-label') || i.textContent || '').replace(/\\s+/g, ' ').trim());
        document.body.click();
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    const rows = [...document.querySelectorAll('ytmusic-responsive-list-item-renderer')].filter((n) => n.getClientRects() && n.querySelector('button[aria-label="Action menu"]'));
    const src = rows.find((n) => !!n.closest('ytmusic-player-queue')) || rows[3] || rows[0];
    src.querySelector('button[aria-label="Action menu"]').click();
    await new Promise((r) => setTimeout(r, 1300));
    const fromSource = [...document.querySelectorAll('ytmusic-menu-popup-renderer [role="menuitem"]')].filter((n) => n.getClientRects()).map((i) => (i.getAttribute('aria-label') || i.textContent || '').replace(/\\s+/g, ' ').trim());
    return JSON.stringify({ fromQueue, fromSource }, null, 1);
  })()`)
);

console.log('5. cleanup: is the queued song still there? remove it if offered');
console.log(
  await ev(`(async () => {
    const item = [...document.querySelectorAll('ytmusic-menu-popup-renderer [role="menuitem"]')].filter((n) => n.getClientRects()).find((i) => /remove from (queue|playlist)/i.test(i.textContent || ''));
    if (!item) return 'nothing to remove from this menu';
    const label = item.textContent.trim();
    item.click();
    await new Promise((r) => setTimeout(r, 1500));
    return 'clicked: ' + label;
  })()`)
);

ws.close();
process.exit(0);
