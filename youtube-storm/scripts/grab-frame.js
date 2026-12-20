// Grabs a still frame from a video using the Electron runtime we already ship
// (no ffmpeg, no extra dependency) so the app can default to a static backdrop.
// The clip is served through a custom scheme, the same way the app itself feeds
// backgrounds to the page — a file:// subresource is not dependable here.
//
//   node_modules\electron\dist\electron.exe scripts\grab-frame.js <video> <out.jpg> [width]
const { app, BrowserWindow, protocol } = require('electron');
const fs = require('fs');
const path = require('path');

const video = process.argv[2];
const out = process.argv[3];
const width = Number(process.argv[4] || 1920);

if (!video || !out) {
  console.log('usage: electron scripts/grab-frame.js <video> <out.jpg> [width]');
  process.exit(1);
}

protocol.registerSchemesAsPrivileged([{ scheme: 'frame-video', privileges: { standard: true, secure: true, stream: true } }]);
app.disableHardwareAcceleration();

app.whenReady().then(() => {
  const file = path.resolve(video);
  if (!fs.existsSync(file)) {
    console.log('no such video: ' + file);
    app.exit(1);
    return;
  }
  protocol.handle('frame-video', (request) => {
    const url = new URL(request.url);
    const name = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
    if (name && name !== path.basename(file)) return new Response('not found', { status: 404 });
    const size = fs.statSync(file).size;
    const match = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') ?? '');
    const start = match && match[1] ? Number.parseInt(match[1], 10) : 0;
    const end = match && match[2] ? Number.parseInt(match[2], 10) : size - 1;
    const length = Math.max(1, end - start + 1);
    const buffer = Buffer.alloc(length);
    const fd = fs.openSync(file, 'r');
    try {
      fs.readSync(fd, buffer, 0, length, start);
    } finally {
      fs.closeSync(fd);
    }
    const headers = { 'Content-Type': 'video/mp4', 'Content-Length': String(length), 'Accept-Ranges': 'bytes' };
    if (match) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    return new Response(buffer, { status: match ? 206 : 200, headers });
  });

  const win = new BrowserWindow({
    width: 640,
    height: 360,
    x: -8000,
    y: -8000,
    show: true,
    skipTaskbar: true,
    webPreferences: { sandbox: false, backgroundThrottling: false },
  });

  const tmp = path.join(app.getPath('temp'), `ys-frame-${process.pid}.html`);
  fs.writeFileSync(
    tmp,
    `<!doctype html><meta charset="utf-8"><body style="margin:0;background:#000">
      <video id="v" src="frame-video:///${encodeURIComponent(path.basename(file))}" muted playsinline style="width:640px"></video>
      <canvas id="c"></canvas>
    </body>`
  );

  win.webContents.on('did-finish-load', () => {
    void win.webContents
      .executeJavaScript(`(async () => {
        const v = document.getElementById('v');
        const info = { canPlay: v.canPlayType('video/mp4') };
        // The clip is local and can be ready before this script even runs, so
        // only wait for data that has not arrived yet.
        if (v.readyState < 2) {
          await new Promise((res, rej) => {
            v.addEventListener('loadeddata', res, { once: true });
            v.addEventListener('error', () => rej(new Error('media error code ' + (v.error ? v.error.code : '?'))), { once: true });
            setTimeout(() => rej(new Error('no media (canplay=' + info.canPlay + ' networkState=' + v.networkState + ' ready=' + v.readyState + ')')), 20000);
          });
        }
        v.currentTime = Math.max(0.2, (v.duration || 4) * 0.35);
        await new Promise((res) => v.addEventListener('seeked', res, { once: true }));
        await new Promise((res) => setTimeout(res, 300));
        const scale = Math.min(1, ${width} / (v.videoWidth || ${width}));
        const c = document.getElementById('c');
        c.width = Math.round((v.videoWidth || ${width}) * scale);
        c.height = Math.round((v.videoHeight || 1080) * scale);
        c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
        return { data: c.toDataURL('image/jpeg', 0.9), w: c.width, h: c.height };
      })()`)
      .then((result) => {
        const b64 = String(result.data).replace(/^data:image\/jpeg;base64,/, '');
        fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
        fs.writeFileSync(path.resolve(out), Buffer.from(b64, 'base64'));
        console.log(`wrote ${out} (${result.w}x${result.h}, ${(fs.statSync(path.resolve(out)).size / 1024).toFixed(0)} KB)`);
        app.exit(0);
      })
      .catch((err) => {
        console.log('frame grab failed: ' + (err && err.message ? err.message : err));
        app.exit(1);
      });
  });

  void win.loadFile(tmp).then(() => fs.unlink(tmp, () => undefined));
});
