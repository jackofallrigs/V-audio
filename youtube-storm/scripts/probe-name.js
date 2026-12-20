// Prints the live document title and brand-bar text so the rename can be
// confirmed without opening DevTools.
//   node scripts/probe-name.js
const PORT = Number(process.env.YS_PROBE_PORT || 9223);

async function main() {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
  const page = list.find((t) => t.type === 'page' && (t.url || '').startsWith('https://music.youtube.com'));
  if (!page) throw new Error('no music.youtube.com target — is the app running with --remote-debugging-port?');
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
  await send('Runtime.enable');
  const m = await send('Runtime.evaluate', {
    expression:
      'JSON.stringify({title: document.title, brandHTML: (document.querySelector(".ys-brand") || {}).outerHTML})',
    returnByValue: true,
  });
  if (m.result?.exceptionDetails) throw new Error(m.result.exceptionDetails.exception?.description ?? 'page error');
  console.log(m.result?.result?.value);
  ws.close();
}

main().catch((e) => {
  console.error('PROBE FAILED:', e.message);
  process.exit(1);
});