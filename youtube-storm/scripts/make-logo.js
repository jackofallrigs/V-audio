// Generates the app logo (assets/icon.png + assets/app.ico) by drawing on a
// canvas inside the running app over CDP — same palette as the ColorOS 17
// theme: deep indigo sky, luminous blue-violet "V".
//   node scripts/make-logo.js        (app must run with --remote-debugging-port=9223)
const PORT = Number(process.env.YS_PROBE_PORT || 9223);
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

// Runs in the page: draws the icon on an offscreen canvas, returns a data URL.
const DRAW = `(size) => {
  const c = document.createElement('canvas');
  c.width = size; c.height = size;
  const x = c.getContext('2d');
  const r = size * 0.219; // rounded-square corner (~112/512)

  // Background: deep indigo sky, diagonal.
  const bg = x.createLinearGradient(0, 0, size, size);
  bg.addColorStop(0, '#011325');
  bg.addColorStop(1, '#2a2867');
  x.beginPath();
  if (x.roundRect) x.roundRect(0, 0, size, size, r);
  else x.rect(0, 0, size, size);
  x.fillStyle = bg;
  x.fill();

  // Soft luminous bloom behind the mark, upper middle.
  const glow = x.createRadialGradient(size * 0.5, size * 0.42, 0, size * 0.5, size * 0.42, size * 0.55);
  glow.addColorStop(0, 'rgba(111, 155, 255, 0.34)');
  glow.addColorStop(1, 'rgba(111, 155, 255, 0)');
  x.fillStyle = glow;
  x.fillRect(0, 0, size, size);

  // The V: two strokes meeting at the bottom point, round caps, gradient.
  const u = size / 512; // work in 512-space
  const stroke = x.createLinearGradient(150 * u, 140 * u, 362 * u, 372 * u);
  stroke.addColorStop(0, '#6f9bff');
  stroke.addColorStop(1, '#9680eb');
  x.strokeStyle = stroke;
  x.lineWidth = 64 * u;
  x.lineCap = 'round';
  x.lineJoin = 'round';
  x.shadowColor = 'rgba(150, 128, 235, 0.85)';
  x.shadowBlur = 42 * u;
  x.beginPath();
  x.moveTo(150 * u, 140 * u);
  x.lineTo(256 * u, 372 * u);
  x.lineTo(362 * u, 140 * u);
  x.stroke();
  // Second pass sharpens the core of the stroke over the glow.
  x.shadowBlur = 0;
  x.stroke();

  return c.toDataURL('image/png');
}`;

// Wraps a 256x256 PNG in a single-entry ICO container (Vista+ format).
function pngToIco(pngBuf) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(1, 4); // one image
  const entry = Buffer.alloc(16);
  entry.writeUInt8(0, 0); // width 0 => 256
  entry.writeUInt8(0, 1); // height 0 => 256
  entry.writeUInt8(0, 2); // palette
  entry.writeUInt8(0, 3); // reserved
  entry.writeUInt16LE(1, 4); // planes
  entry.writeUInt16LE(32, 6); // bpp
  entry.writeUInt32LE(pngBuf.length, 8); // image size
  entry.writeUInt32LE(22, 12); // data offset
  return Buffer.concat([header, entry, pngBuf]);
}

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
  const draw = async (size) => {
    const m = await send('Runtime.evaluate', {
      expression: `(${DRAW})(${size})`,
      returnByValue: true,
    });
    if (m.result?.exceptionDetails) throw new Error(m.result.exceptionDetails.exception?.description ?? 'page error');
    const url = m.result?.result?.value;
    if (typeof url !== 'string' || !url.startsWith('data:image/png')) throw new Error('canvas returned no PNG');
    return Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');
  };
  await send('Runtime.enable');

  const png512 = await draw(512);
  fs.writeFileSync(path.join(ROOT, 'assets', 'icon.png'), png512);
  console.log('assets/icon.png', (png512.length / 1024).toFixed(1), 'KB');

  const png256 = await draw(256);
  fs.writeFileSync(path.join(ROOT, 'assets', 'app.ico'), pngToIco(png256));
  console.log('assets/app.ico', 'wrapped', (png256.length / 1024).toFixed(1), 'KB png');

  ws.close();
}

main().catch((e) => {
  console.error('LOGO FAILED:', e.message);
  process.exit(1);
});