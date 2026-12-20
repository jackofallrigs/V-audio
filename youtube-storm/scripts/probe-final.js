// Final acceptance probe for V audio.
//   electron . --remote-debugging-port=9223   &&   node scripts/probe-final.js
// Checks: media bar sync (hero + widget card vs the real media element), the
// volume guard across a track boundary, photo (still-frame) backdrop default,
// absence of the old spectrum canvas, stray "Play" row labels, widget mode
// round-trip, and any console/page errors raised during the run.
const PORT = Number(process.env.YS_PROBE_PORT || 9223);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    if (m.method === 'Runtime.consoleAPICalled' && (m.params.type === 'error' || m.params.type === 'warning')) {
      const text = (m.params.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ');
      errors.push(`console.${m.params.type}: ${text.slice(0, 200)}`);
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

  // One snapshot of everything the bar claims vs what the engine really carries.
  const SNAP = `(() => {
    const scope = document.querySelector('ytmusic-app') ?? document;
    const cands = [...scope.querySelectorAll('video, audio')].filter((el) => !el.id.startsWith('bg-video'));
    const score = (m) => (m.currentSrc ? 1 : 0) + (m.duration > 0 ? 2 : 0) + (!m.paused ? 4 : 0) + (m.currentTime > 0 ? 1 : 0);
    let m = null;
    for (const c of cands) if (!m || score(c) > score(m)) m = c;
    const bar = document.querySelector('ytmusic-player-bar') ?? document.querySelector('#player');
    const t = (sel) => (bar ? (bar.querySelector(sel)?.textContent ?? '').trim() : '');
    const rail = document.querySelector('.ys-viz .ys-progress');
    const fill = document.querySelector('.ys-viz .ys-progress-fill');
    const times = document.querySelectorAll('.ys-viz-times span');
    const vol = document.querySelector('.ys-vol-input');
    const volVal = document.querySelector('.ys-vol .ys-value');
    return {
      engineTitle: t('.title') || t('#information .title'),
      engineArtist: t('.byline').split('\\u2022')[0].trim(),
      heroTitle: (document.querySelector('.ys-hero-title')?.textContent ?? '').trim(),
      heroArtist: (document.querySelector('.ys-hero-artist')?.textContent ?? '').trim(),
      cardTitle: (document.querySelector('#ys-card .ys-title')?.textContent ?? '').trim(),
      now: m ? m.currentTime : -1,
      dur: m ? m.duration : -1,
      paused: m ? m.paused : null,
      vol: m ? m.volume : -1,
      fillPct: fill ? parseFloat(fill.style.width) : -1,
      ariaNow: rail ? rail.getAttribute('aria-valuenow') : '',
      timeNow: times[0] ? times[0].textContent : '',
      timeDur: times[1] ? times[1].textContent : '',
      slider: vol ? vol.value : '',
      sliderLabel: volVal ? volVal.textContent : '',
      heroPlayingClass: !!document.querySelector('.ys-ctl.primary.playing'),
    };
  })()`;

  const out = {};
  const s0 = await ev(SNAP);
  out.start = s0;

  // --- make sure something is actually playing for the sync/volume tests ---
  if (!s0.dur || s0.dur < 5 || s0.paused) {
    const started = await ev(`(() => {
      const row = document.querySelector('.ys-row-item');
      if (row) { row.click(); return 'row'; }
      const pb = [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? '') === 'Play / pause');
      if (pb) { pb.click(); return 'toggle'; }
      return 'none';
    })()`);
    out.startAttempt = started;
    await sleep(6000);
  }
  const s1 = await ev(SNAP);
  out.playing = s1;

  // --- 1) bar sync: fill/thumb/aria/times track the media element over time ---
  const a = await ev(SNAP);
  await sleep(3500);
  const b = await ev(SNAP);
  out.sync = { a, b };

  // --- 2) volume guard: pin 40%, cross a track boundary, mid-track re-asserts ---
  out.volSet = await ev(`(() => {
    const i = document.querySelector('.ys-vol-input');
    if (!i) return 'no slider';
    i.value = '40';
    i.dispatchEvent(new Event('input', { bubbles: true }));
    i.dispatchEvent(new Event('change', { bubbles: true }));
    return 'ok';
  })()`);
  await sleep(700);
  out.volBeforeNext = await ev(SNAP);
  out.nextPressed = await ev(`(() => {
    const b = [...document.querySelectorAll('button')].find((x) => (x.getAttribute('aria-label') ?? '') === 'Next track');
    if (!b) return 'MISSING';
    b.click();
    return 'ok';
  })()`);
  await sleep(9000); // boundary + the window where YTM re-asserts its own volume
  out.volAfterNext = await ev(SNAP);
  await sleep(4000); // mid-track re-assert window
  out.volLater = await ev(SNAP);

  // --- 3) static checks: backdrop mode, no spectrum canvas, no stray Play labels ---
  out.statics = await ev(`(() => ({
    videosOn: document.querySelectorAll('#bg-video-a.on, #bg-video-b.on').length,
    videoPaused: [...document.querySelectorAll('#bg-video-a, #bg-video-b')].map((v) => v.paused),
    posterOn: !!document.querySelector('.ys-poster.on'),
    fallbackShown: (document.querySelector('.ys-fallback')?.style.display ?? '') !== 'none',
    spectrumCanvas: !!document.querySelector('#visualizer-scrubber'),
    rows: document.querySelectorAll('.ys-row-item').length,
    playLabels: [...document.querySelectorAll('.ys-row-sub')].filter((x) => x.textContent.trim() === 'Play').length,
    bareRows: document.querySelectorAll('.ys-row-item.ys-row-bare').length,
  }))()`);

  // --- 4) widget mode round-trip ---
  out.widget = await ev(`(() => {
    const pill = document.querySelector('#ys-mode-pill');
    if (!pill) return 'no pill';
    pill.click();
    return 'clicked';
  })()`);
  await sleep(900);
  out.widgetState = await ev(`document.body.classList.contains('ys-widget') ? 'widget' : 'full'`);
  out.backToFull = await ev(`(() => {
    const b = [...document.querySelectorAll('button')].find((x) => (x.getAttribute('aria-label') ?? '') === 'Expanded app mode');
    if (!b) return 'MISSING';
    b.click();
    return 'ok';
  })()`);
  await sleep(900);
  out.finalState = await ev(`document.body.classList.contains('ys-widget') ? 'widget' : 'full'`);

  out.errors = errors;
  console.log(JSON.stringify(out, null, 1));
  ws.close();
}

main().catch((e) => {
  console.error('PROBE FAILED:', e.message);
  process.exit(1);
});