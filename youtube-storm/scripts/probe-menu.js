// Verifies the new shell features against the running app: welcome card,
// static-frame backdrop (with auto-poster capture), and the right-click song
// menu driving the engine's own row actions.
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
const consoleLines = [];
ws.addEventListener('message', (e) => {
  const m = JSON.parse(String(e.data));
  if (m.method === 'Runtime.consoleAPICalled') {
    consoleLines.push(`${m.params.type}: ${(m.params.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ')}`);
  }
  if (m.method === 'Runtime.exceptionThrown') {
    consoleLines.push('EXCEPTION: ' + (m.params.exceptionDetails?.exception?.description ?? ''));
  }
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

console.log('== 1. welcome card on a fresh profile ==');
console.log(
  await ev(`(() => {
    const w = document.querySelector('.ys-welcome');
    if (!w) return 'NOT SHOWN';
    return JSON.stringify({
      title: w.querySelector('.ys-welcome-title')?.textContent ?? '',
      steps: [...w.querySelectorAll('.ys-welcome-step-title')].map((n) => n.textContent),
      whyWords: (w.querySelector('.ys-welcome-why')?.textContent ?? '').split(/\\s+/).length,
      buttons: [...w.querySelectorAll('.ys-welcome-btn')].map((b) => b.textContent.trim()),
      opacity: getComputedStyle(document.querySelector('.ys-welcome-backdrop')).opacity,
    }, null, 1);
  })()`)
);
console.log(
  await ev(`(() => {
    const b = [...document.querySelectorAll('.ys-welcome-btn')].find((x) => /Start Listening/i.test(x.textContent || ''));
    if (!b) return 'no Start Listening button';
    b.click();
    return 'clicked';
  })()`)
);
await sleep(800);
console.log('card gone:', await ev(`!document.querySelector('.ys-welcome')`));

console.log('== 2. backdrop layers ==');
console.log(
  await ev(`(() => {
    const poster = document.querySelector('#ys-bg .ys-poster');
    const fallback = document.querySelector('#ys-bg .ys-fallback');
    return JSON.stringify({
      posterOn: !!poster && poster.classList.contains('on'),
      posterBg: (poster?.style.backgroundImage || '').replace(/^url\\("local-video:\\/\\/\\/?/, '').slice(0, 46),
      fallbackDisplay: getComputedStyle(fallback).display,
      videos: [...document.querySelectorAll('#ys-bg video')].map((v) => ({ on: v.classList.contains('on'), playing: !v.paused && !!v.currentSrc, src: (v.currentSrc || '').split('/').pop() })),
    }, null, 1);
  })()`)
);

console.log('== 3. open a playlist through our UI so song rows exist ==');
console.log(
  await ev(`(async () => {
    const tiles = [...document.querySelectorAll('.ys-row-item[data-kind="playlist"], .ys-card-tile[data-kind="playlist"]')];
    if (!tiles.length) return 'no playlist cards in the current view: ' + document.querySelectorAll('.ys-row-item, .ys-card-tile').length + ' cards total';
    const pick = tiles.find((t) => (t.getAttribute('title') || '') === 'Peak') || tiles[0];
    const title = pick.getAttribute('title');
    pick.click();
    await new Promise((r) => setTimeout(r, 6000));
    return 'opened ' + title + ' | song rows=' + document.querySelectorAll('.ys-row-item[data-kind="song"]').length;
  })()`)
);

console.log('== 4. right-click menu ==');
console.log(
  await ev(`(async () => {
    const row = document.querySelectorAll('.ys-row-item[data-kind="song"]')[2];
    if (!row) return 'no song rows';
    const r = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: Math.round(r.x + 60), clientY: Math.round(r.y + 12) }));
    await new Promise((res) => setTimeout(res, 400));
    const menu = document.querySelector('.ys-menu');
    if (!menu) return 'NO MENU APPEARED';
    const b = menu.getBoundingClientRect();
    return JSON.stringify({
      row: row.getAttribute('title'),
      head: menu.querySelector('.ys-menu-title')?.textContent ?? '',
      items: [...menu.querySelectorAll('.ys-menu-item')].map((i) => i.textContent.trim()),
      inWindow: b.left >= 0 && b.top >= 0 && b.right <= innerWidth && b.bottom <= innerHeight,
      height: Math.round(b.height),
    }, null, 1);
  })()`)
);

for (const label of ['Add to queue', 'Play next']) {
  console.log(`== 5. menu action: ${label} ==`);
  console.log(
    await ev(`(async () => {
      const rows = [...document.querySelectorAll('.ys-row-item[data-kind="song"]')];
      const row = rows[4] || rows[0];
      const r = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: Math.round(r.x + 60), clientY: Math.round(r.y + 12) }));
      await new Promise((res) => setTimeout(res, 400));
      const item = [...document.querySelectorAll('.ys-menu-item')].find((i) => i.textContent.includes(${JSON.stringify(label)}));
      if (!item) return 'menu item missing';
      const wasPlaying = (document.querySelector('ytmusic-app audio, ytmusic-app video') || {}).paused;
      item.click();
      await new Promise((res) => setTimeout(res, 1900));
      return JSON.stringify({ toast: ${TOAST}, menuClosed: !document.querySelector('.ys-menu'), mediaPausedBefore: wasPlaying });
    })()`)
  );
}

console.log('== 6. Remove from queue on a row that is not queued (honest failure) ==');
console.log(
  await ev(`(async () => {
    const rows = [...document.querySelectorAll('.ys-row-item[data-kind="song"]')];
    const row = rows[2] || rows[0];
    const r = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: Math.round(r.x + 60), clientY: Math.round(r.y + 12) }));
    await new Promise((res) => setTimeout(res, 400));
    const item = [...document.querySelectorAll('.ys-menu-item')].find((i) => i.textContent.includes('Remove from queue'));
    if (!item) return 'menu item missing';
    item.click();
    await new Promise((res) => setTimeout(res, 3200));
    return 'toast: ' + ${TOAST};
  })()`)
);

console.log('== 7. Remove from queue on the queued row ==');
console.log(
  await ev(`(async () => {
    const rows = [...document.querySelectorAll('.ys-row-item[data-kind="song"]')];
    const row = rows[4] || rows[0];
    const title = row.getAttribute('title');
    const r = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: Math.round(r.x + 60), clientY: Math.round(r.y + 12) }));
    await new Promise((res) => setTimeout(res, 400));
    const item = [...document.querySelectorAll('.ys-menu-item')].find((i) => i.textContent.includes('Remove from queue'));
    if (!item) return 'menu item missing';
    item.click();
    await new Promise((res) => setTimeout(res, 3400));
    return JSON.stringify({ wanted: title, toast: ${TOAST} });
  })()`)
);

console.log('== 8. Escape closes the menu; Add to playlist opens the picker ==');
console.log(
  await ev(`(async () => {
    const rows = [...document.querySelectorAll('.ys-row-item[data-kind="song"]')];
    const row = rows[1] || rows[0];
    const r = row.getBoundingClientRect();
    const open = () => row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: Math.round(r.x + 40), clientY: Math.round(r.y + 12) }));
    open();
    await new Promise((res) => setTimeout(res, 300));
    const before = !!document.querySelector('.ys-menu');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await new Promise((res) => setTimeout(res, 250));
    const afterEsc = !!document.querySelector('.ys-menu');
    open();
    await new Promise((res) => setTimeout(res, 300));
    const outside = new MouseEvent('pointerdown', { bubbles: true });
    document.body.dispatchEvent(outside);
    await new Promise((res) => setTimeout(res, 250));
    const afterOutside = !!document.querySelector('.ys-menu');
    open();
    await new Promise((res) => setTimeout(res, 300));
    const item = [...document.querySelectorAll('.ys-menu-item')].find((i) => i.textContent.includes('Add to playlist'));
    if (!item) return 'no Add to playlist item';
    item.click();
    await new Promise((res) => setTimeout(res, 3000));
    return JSON.stringify({
      openedBeforeEscape: before,
      closedByEscape: !afterEsc,
      closedByOutsideClick: !afterOutside,
      picker: !!document.querySelector('.ys-picker'),
      pickerSub: document.querySelector('.ys-picker-sub')?.textContent ?? '',
      playlists: [...document.querySelectorAll('.ys-picker-item')].map((n) => n.textContent.trim()).slice(0, 4),
      toast: ${TOAST},
    }, null, 1);
  })()`)
);
console.log(
  await ev(`(() => {
    const b = [...document.querySelectorAll('.ys-picker-item')].find((n) => n.textContent.trim() === 'Test');
    if (!b) return 'no Test playlist in the picker';
    b.click();
    return 'picked Test';
  })()`)
);
await sleep(2500);
console.log('save toast:', await ev(TOAST));

console.log('== 9. Video mode switch ==');
console.log(
  await ev(`(async () => {
    const nav = [...document.querySelectorAll('button')].find((b) => /Background Videos/i.test(b.textContent || ''));
    nav?.click();
    await new Promise((r) => setTimeout(r, 1400));
    const sw = [...document.querySelectorAll('[role="switch"]')].find((s) => /Video Mode/i.test(s.closest('.ys-row')?.querySelector('.ys-label')?.textContent || ''));
    if (!sw) return 'no video mode switch';
    const wasOn = sw.classList.contains('on');
    sw.click();
    await new Promise((r) => setTimeout(r, 3500));
    const nowOn = sw.classList.contains('on');
    const state = { wasOn, nowOn, videos: [...document.querySelectorAll('#ys-bg video')].map((v) => ({ on: v.classList.contains('on'), playing: !v.paused && !!v.currentSrc })), posterOn: document.querySelector('#ys-bg .ys-poster')?.classList.contains('on'), toast: ${TOAST} };
    const sw2 = [...document.querySelectorAll('[role="switch"]')].find((s) => /Video Mode/i.test(s.closest('.ys-row')?.querySelector('.ys-label')?.textContent || ''));
    sw2?.click();
    await new Promise((r) => setTimeout(r, 2500));
    return JSON.stringify({ ...state, backOff: !(sw2?.classList.contains('on') ?? nowOn), afterOff: [...document.querySelectorAll('#ys-bg video')].map((v) => ({ on: v.classList.contains('on'), playing: !v.paused && !!v.currentSrc })) }, null, 1);
  })()`)
);

await sleep(400);
console.log('== console output from the page ==');
console.log(consoleLines.slice(-14).join('\n') || '(none)');

ws.close();
process.exit(0);
