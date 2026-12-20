// Theme-variable + screenshot probe.
//   node scripts/probe-theme.js [out.png]
// Reads the live computed theme custom properties off <html> and (optionally)
// saves a PNG of the page so the active theme can be eyeballed.
const PORT = Number(process.env.YS_PROBE_PORT || 9223);
const fs = require('fs');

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
  const ev = async (expression) => {
    const m = await send('Runtime.evaluate', { expression, returnByValue: true });
    if (m.result?.exceptionDetails) throw new Error(m.result.exceptionDetails.exception?.description ?? 'page error');
    return m.result?.result?.value;
  };
  await send('Runtime.enable');

  const vars = await ev(`(() => {
    const cs = getComputedStyle(document.documentElement);
    const g = (n) => cs.getPropertyValue(n).trim();
    return {
      themeStyleTag: !!document.querySelector('#ys-theme'),
      skyTop: g('--sky-top'),
      skyBottom: g('--sky-bottom'),
      glassBg: g('--glass-bg'),
      glassBorder: g('--glass-border'),
      glassBlur: g('--glass-blur'),
      accent: g('--accent-color'),
      accent2: g('--accent-2'),
      ink: g('--ink'),
    };
  })()`);
  console.log(JSON.stringify(vars, null, 1));

  const out = process.argv[2];
  if (out) {
    await send('Page.enable');
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    if (shot.result?.data) {
      fs.writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
      console.log('screenshot saved:', out);
    } else {
      console.log('screenshot failed:', JSON.stringify(shot).slice(0, 200));
    }
  }
  ws.close();
}

main().catch((e) => {
  console.error('PROBE FAILED:', e.message);
  process.exit(1);
});