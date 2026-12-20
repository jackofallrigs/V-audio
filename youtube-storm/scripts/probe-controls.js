// Transport sanity: previous / next / play-pause still behave after the grid work.
//   electron . --remote-debugging-port=9223   &&   node scripts/probe-controls.js
const PORT = Number(process.env.YS_PROBE_PORT || 9223);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
  const page = list.find((t) => t.type === 'page' && (t.url || '').startsWith('https://music.youtube.com'));
  if (!page) throw new Error('no music.youtube.com target');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res);
    ws.addEventListener('error', () => rej(new Error('ws failed')));
  });
  let id = 1;
  const pending = new Map();
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(typeof e.data === 'string' ? e.data : String(e.data));
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    }
  });
  const send = (method, params = {}) =>
    new Promise((res) => {
      const k = id++;
      pending.set(k, res);
      ws.send(JSON.stringify({ id: k, method, params }));
    });
  const ev = async (expression) => {
    const m = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (m.result?.exceptionDetails) throw new Error(m.result.exceptionDetails.exception?.description ?? 'page error');
    return m.result?.result?.value;
  };
  await send('Runtime.enable');

  const now = () =>
    ev(`(() => {
      const m = document.querySelector('ytmusic-app audio, ytmusic-app video');
      return {
        title: (document.querySelector('.ys-hero-title')?.textContent ?? '').trim(),
        card: (document.querySelector('#ys-card .ys-title')?.textContent ?? '').trim(),
        playing: !!m && !m.paused,
        at: Math.round(m?.currentTime ?? -1),
        dur: Math.round(m?.duration ?? -1),
      };
    })()`);
  const press = (label) =>
    ev(`(() => {
      const b = [...document.querySelectorAll('button')].find((x) => (x.getAttribute('aria-label') ?? '') === ${JSON.stringify(label)});
      if (!b) return 'MISSING';
      b.click();
      return 'ok';
    })()`);

  console.log('start:', JSON.stringify(await now()));
  console.log('next:', await press('Next track'), JSON.stringify(await (async () => { await sleep(4500); return now(); })()));
  console.log('toast after next:', await ev(`document.querySelector('#ys-toast .ys-toast-text')?.textContent ?? ''`));
  console.log('previous:', await press('Previous'), JSON.stringify(await (async () => { await sleep(3500); return now(); })()));
  console.log('toast after previous:', await ev(`document.querySelector('#ys-toast .ys-toast-text')?.textContent ?? ''`));
  console.log('previous again:', await press('Previous'), JSON.stringify(await (async () => { await sleep(3500); return now(); })()));
  console.log('toast:', await ev(`document.querySelector('#ys-toast .ys-toast-text')?.textContent ?? ''`));

  ws.close();
  process.exit(0);
}

main().catch((e) => {
  console.log(`probe failed: ${e.message}`);
  process.exit(1);
});
