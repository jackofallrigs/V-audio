// (a) Does YouTube offer "Remove from queue" anywhere reachable, and (b) repair
// the playlist changes my earlier probes caused. Selects are targeted by their
// option text — the first <select> in the modal is the audio output device.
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

const TOAST = `document.querySelector('#ys-toast .ys-toast-text')?.textContent?.trim() ?? '(no toast)'`;
const OPEN = `const openMenu = (row) => {
  const r = row.getBoundingClientRect();
  row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: Math.round(r.x + 60), clientY: Math.round(r.y + 12) }));
};`;

async function openPlaylist(name) {
  return ev(`(async () => {
    document.querySelector('.ys-navitem[data-nav="library"]')?.click();
    await new Promise((r) => setTimeout(r, 3000));
    const card = [...document.querySelectorAll('.ys-card-tile[data-kind="playlist"], .ys-row-item[data-kind="playlist"]')].find((n) => (n.getAttribute('title') || '') === ${JSON.stringify(name)});
    if (!card) return 'card not found: ${name}';
    card.click();
    await new Promise((r) => setTimeout(r, 7000));
    return JSON.stringify({ heading: document.querySelector('.ys-strip-title')?.textContent ?? '', sub: document.querySelector('.ys-strip-sub')?.textContent ?? '', rows: document.querySelectorAll('.ys-row-item[data-kind="song"]').length });
  })()`);
}

console.log('== 0. playback sanity (after that stray select change) ==');
console.log(
  await ev(`(async () => {
    const before = (() => { const m = document.querySelector('ytmusic-app audio, ytmusic-app video'); return m ? { paused: m.paused, src: (m.currentSrc || '').slice(0, 40), t: Math.round(m.currentTime) } : null; })();
    const play = [...document.querySelectorAll('ytmusic-player-bar button')].find((b) => /^play$/i.test(b.getAttribute('aria-label') || ''));
    play?.click();
    await new Promise((r) => setTimeout(r, 2600));
    const after = (() => { const m = document.querySelector('ytmusic-app audio, ytmusic-app video'); return m ? { paused: m.paused, src: (m.currentSrc || '').slice(0, 40), t: Math.round(m.currentTime) } : null; })();
    return JSON.stringify({ before, after, url: location.pathname });
  })()`)
);

console.log('== 1. is the queued row removable on the PLAYER page? ==');
console.log(await openPlaylist('Peak'));
console.log(
  await ev(`(async () => {
    ${OPEN}
    const rows = [...document.querySelectorAll('.ys-row-item[data-kind="song"]')];
    const row = rows[10] || rows[0];
    const title = row.getAttribute('title');
    openMenu(row);
    await new Promise((res) => setTimeout(res, 450));
    [...document.querySelectorAll('.ys-menu-item')].find((i) => i.textContent.includes('Add to queue'))?.click();
    await new Promise((res) => setTimeout(res, 2400));
    return JSON.stringify({ queued: title, toast: ${TOAST} });
  })()`)
);
console.log(
  await ev(`(async () => {
    const b = [...document.querySelectorAll('ytmusic-player-bar button')].find((x) => /open player page/i.test(x.getAttribute('aria-label') || ''));
    if (!b) return 'no Open player page button';
    b.click();
    await new Promise((res) => setTimeout(res, 3500));
    const rows = [...document.querySelectorAll('ytmusic-responsive-list-item-renderer, ytmusic-data-bound-list-item-renderer')].filter((n) => n.getClientRects().length);
    return JSON.stringify({ url: location.pathname, visibleListRows: rows.length, sample: rows.slice(0, 5).map((n) => (n.querySelector('.title')?.textContent || n.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 44)) }, null, 1);
  })()`)
);
console.log(
  await ev(`(async () => {
    const rows = [...document.querySelectorAll('ytmusic-responsive-list-item-renderer, ytmusic-data-bound-list-item-renderer')].filter((n) => n.getClientRects().length);
    const row = rows.find((n) => /sapana avalon remix/i.test(n.textContent || '')) || rows[1];
    if (!row) return 'no candidate row on the player page';
    const btn = row.querySelector('button[aria-label="Action menu"]') || row.querySelector('#button');
    if (!btn) return 'no menu handle';
    btn.click();
    await new Promise((res) => setTimeout(res, 1500));
    const items = [...document.querySelectorAll('ytmusic-menu-popup-renderer [role="menuitem"]')].filter((n) => n.getClientRects());
    return JSON.stringify({ row: (row.querySelector('.title')?.textContent || '').trim().slice(0, 50), items: items.map((i) => i.textContent.trim()) }, null, 1);
  })()`)
);
console.log(
  await ev(`(async () => {
    const items = [...document.querySelectorAll('ytmusic-menu-popup-renderer [role="menuitem"]')].filter((n) => n.getClientRects());
    const rm = items.find((i) => /remove from queue/i.test(i.textContent || ''));
    if (!rm) { document.body.click(); return 'no Remove-from-queue entry on the player page either'; }
    rm.click();
    await new Promise((res) => setTimeout(res, 2000));
    return 'removed it from the player page';
  })()`)
);

console.log('== 2. repair Test: remove the Goa track my probe added ==');
console.log(await openPlaylist('Test'));
console.log(
  await ev(`(async () => {
    const rows = [...document.querySelectorAll('ytmusic-responsive-list-item-renderer, ytmusic-data-bound-list-item-renderer')].filter((n) => n.getClientRects().length && !n.closest('ytmusic-player-queue'));
    const row = rows.find((n) => /goa on my mind/i.test(n.textContent || ''));
    if (!row) return 'not in Test after all';
    const btn = row.querySelector('button[aria-label="Action menu"]');
    btn?.click();
    await new Promise((res) => setTimeout(res, 1500));
    const rm = [...document.querySelectorAll('ytmusic-menu-popup-renderer [role="menuitem"]')].filter((n) => n.getClientRects()).find((i) => /remove from playlist/i.test(i.textContent || ''));
    if (!rm) { document.body.click(); return 'no Remove-from-playlist entry'; }
    rm.click();
    await new Promise((res) => setTimeout(res, 2200));
    return 'removed the Goa track from Test';
  })()`)
);
console.log('Test after repair:', await openPlaylist('Test'));

console.log('== 3. repair Peak: set the SAVE select (by option text) to Peak, add the track back ==');
console.log(
  await ev(`(async () => {
    const nav = [...document.querySelectorAll('button')].find((b) => /General/i.test(b.textContent || ''));
    nav?.click();
    await new Promise((r) => setTimeout(r, 1400));
    const selects = [...document.querySelectorAll('#ys-modal select')];
    const save = selects.find((s) => [...s.options].some((o) => /ask me each time/i.test(o.textContent || '')));
    if (!save) return 'save select not found; selects=' + selects.length + ' opts=' + selects.map((s) => [...s.options].slice(0, 3).map((o) => o.textContent.trim()).join('/')).join(' || ');
    const had = save.value;
    const opt = [...save.options].find((o) => (o.value || o.textContent).trim() === 'Peak');
    if (!opt) return 'Peak not in the save list: ' + [...save.options].map((o) => o.value || o.textContent.trim()).slice(0, 10).join(', ');
    save.value = opt.value;
    save.dispatchEvent(new Event('change', { bubbles: true }));
    return 'save select: ' + (had || '(ask)') + ' -> ' + save.value;
  })()`)
);
console.log(
  await ev(`(() => { const x = [...document.querySelectorAll('#ys-modal button, [aria-label="Close"]')].find((b) => /close|done/i.test((b.getAttribute('aria-label') || '') + b.textContent)); x?.click(); return 'modal closed'; })()`)
);
console.log(
  await ev(`(async () => {
    const input = document.querySelector('.ys-search-input');
    const go = document.querySelector('.ys-search-go');
    input.value = 'Goa On My Mind Part 2 Volcano On Mars';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    go.click();
    await new Promise((res) => setTimeout(res, 7000));
    const row = [...document.querySelectorAll('.ys-row-item[data-kind="song"]')].find((n) => /goa on my mind/i.test(n.getAttribute('title') || ''));
    if (!row) return 'search missed it';
    ${OPEN}
    openMenu(row);
    await new Promise((res) => setTimeout(res, 450));
    [...document.querySelectorAll('.ys-menu-item')].find((i) => i.textContent.includes('Add to playlist'))?.click();
    await new Promise((res) => setTimeout(res, 3400));
    return 'toast: ' + ${TOAST};
  })()`)
);
console.log('Peak after repair:', await openPlaylist('Peak'));

console.log('== 4. put the save default back to Test ==');
console.log(
  await ev(`(async () => {
    const nav = [...document.querySelectorAll('button')].find((b) => /General/i.test(b.textContent || ''));
    nav?.click();
    await new Promise((r) => setTimeout(r, 1400));
    const save = [...document.querySelectorAll('#ys-modal select')].find((s) => [...s.options].some((o) => /ask me each time/i.test(o.textContent || '')));
    if (!save) return 'save select not found';
    const opt = [...save.options].find((o) => (o.value || o.textContent).trim() === 'Test');
    save.value = opt ? opt.value : 'Test';
    save.dispatchEvent(new Event('change', { bubbles: true }));
    const stored = localStorage.getItem('ys-save-playlist');
    const x = [...document.querySelectorAll('#ys-modal button, [aria-label="Close"]')].find((b) => /close|done/i.test((b.getAttribute('aria-label') || '') + b.textContent));
    x?.click();
    return 'save -> ' + save.value + ' | stored: ' + stored;
  })()`)
);

ws.close();
process.exit(0);
