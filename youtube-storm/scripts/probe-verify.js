// Light post-fix verification: theme applied, photo mode, no welcome card,
// bar sync, console clean.   node scripts/probe-verify.js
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
  const errors = [];
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(typeof e.data === 'string' ? e.data : String(e.data));
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    }
    if (m.method === 'Runtime.exceptionThrown') {
      errors.push(m.params.exceptionDetails?.exception?.description ?? m.params.exceptionDetails?.text ?? 'exception');
    }
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      const text = (m.params.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ');
      errors.push(`console.error: ${text.slice(0, 200)}`);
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

  // Start playback if restored paused, so the sync sampling below is live.
  const startAttempt = await ev(`(() => {
    const scope = document.querySelector('ytmusic-app') ?? document;
    const cands = [...scope.querySelectorAll('video, audio')].filter((el) => !el.id.startsWith('bg-video'));
    let m = null;
    for (const c of cands) if (!m || (c.duration > 0 && (!m.duration || c.duration > m.duration))) m = c;
    if (m && m.paused && m.duration > 0) {
      const pb = [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? '') === 'Play / pause');
      if (pb) { pb.click(); return 'started'; }
    }
    return 'already-playing-or-none';
  })()`);
  await sleep(2500);

  const SNAP = `(() => {
    const scope = document.querySelector('ytmusic-app') ?? document;
    const cands = [...scope.querySelectorAll('video, audio')].filter((el) => !el.id.startsWith('bg-video'));
    const score = (m) => (m.currentSrc ? 1 : 0) + (m.duration > 0 ? 2 : 0) + (!m.paused ? 4 : 0) + (m.currentTime > 0 ? 1 : 0);
    let m = null;
    for (const c of cands) if (!m || score(c) > score(m)) m = c;
    const bar = document.querySelector('ytmusic-player-bar') ?? document.querySelector('#player');
    const t = (sel) => (bar ? (bar.querySelector(sel)?.textContent ?? '').trim() : '');
    const fill = document.querySelector('.ys-viz .ys-progress-fill');
    const times = document.querySelectorAll('.ys-viz-times span');
    return {
      engineTitle: t('.title') || t('#information .title'),
      heroTitle: (document.querySelector('.ys-hero-title')?.textContent ?? '').trim(),
      cardTitle: (document.querySelector('#ys-card .ys-title')?.textContent ?? '').trim(),
      now: m ? +m.currentTime.toFixed(2) : -1,
      dur: m ? +m.duration.toFixed(2) : -1,
      paused: m ? m.paused : null,
      vol: m ? m.volume : -1,
      fillPct: fill ? parseFloat(fill.style.width) : -1,
      timeNow: times[0] ? times[0].textContent : '',
      timeDur: times[1] ? times[1].textContent : '',
    };
  })()`;

  const out = {};
  const a = await ev(SNAP);
  await sleep(3200);
  const b = await ev(SNAP);
  out.sync = { a, b };
  out.checks = await ev(`(() => ({
    themeSkyTop: getComputedStyle(document.documentElement).getPropertyValue('--sky-top').trim(),
    welcomeCard: !!document.querySelector('.ys-welcome-backdrop'),
    videosOn: document.querySelectorAll('#bg-video-a.on, #bg-video-b.on').length,
    videoPaused: [...document.querySelectorAll('#bg-video-a, #bg-video-b')].map((v) => v.paused),
    posterOn: !!document.querySelector('.ys-poster.on'),
    spectrumCanvas: !!document.querySelector('#visualizer-scrubber'),
    sliderValue: document.querySelector('.ys-vol-input')?.value ?? '',
    storedVolume: localStorage.getItem('ys-user-volume'),
    rememberedClip: localStorage.getItem('ys-bg-clip'),
    posterSrc: document.querySelector('.ys-poster')?.style.backgroundImage?.slice(0, 80) ?? '',
  }))()`);
  out.errors = errors;
  console.log(JSON.stringify({ startAttempt, ...out }, null, 1));
  ws.close();
}

main().catch((e) => {
  console.error('PROBE FAILED:', e.message);
  process.exit(1);
});