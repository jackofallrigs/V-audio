// Live check of "does tapping a playlist open that playlist".
// Drives the running V audio window through Chrome DevTools Protocol:
//   electron . --remote-debugging-port=9223
//   node scripts/probe-playlists.js
// It reads only what the user sees: our glass grid, the view header, the
// engine's own URL, and what the player bar says is playing.
const PORT = Number(process.env.YS_PROBE_PORT || 9223);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ROWS_JS = 'ytmusic-song-renderer, ytmusic-responsive-list-item-renderer, ytmusic-data-bound-list-item-renderer';
const OUR_CARDS = '.ys-grid .ys-card-tile, .ys-grid .ys-row-item';

async function connect() {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
  const page = list.find((t) => t.type === 'page' && (t.url || '').startsWith('https://music.youtube.com'));
  if (!page) throw new Error(`no music.youtube.com target; saw: ${list.map((t) => t.url).join(' | ')}`);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res);
    ws.addEventListener('error', () => rej(new Error('cdp websocket failed')));
  });
  let nextId = 1;
  const pending = new Map();
  ws.addEventListener('message', (e) => {
    const msg = JSON.parse(typeof e.data === 'string' ? e.data : String(e.data));
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  });
  const send = (method, params = {}) =>
    new Promise((res) => {
      const id = nextId++;
      pending.set(id, res);
      ws.send(JSON.stringify({ id, method, params }));
    });
  const ev = async (expression) => {
    const msg = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (msg.error) throw new Error(`cdp error: ${JSON.stringify(msg.error)}`);
    const body = msg.result ?? {};
    if (body.exceptionDetails) {
      throw new Error(`page threw: ${body.exceptionDetails.exception?.description ?? JSON.stringify(body.exceptionDetails)}`);
    }
    return body.result?.value;
  };
  await send('Runtime.enable');
  return { ws, ev, url: page.url };
}

async function settleHeader(ev, timeoutMs = 12000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const sub = await ev(`document.querySelector('.ys-strip-sub')?.textContent ?? ''`);
    if (/songs|playlists/.test(sub)) return sub;
    await sleep(400);
  }
  return `TIMEOUT (${await ev(`document.querySelector('.ys-strip-sub')?.textContent ?? ''`)})`;
}

function readState(ev) {
  return ev(`(() => {
    const our = [...document.querySelectorAll(${JSON.stringify(OUR_CARDS)})];
    const titleOf = (n) => (n.querySelector('.ys-row-title,.ys-tile-title')?.textContent ?? n.getAttribute('title') ?? '').trim();
    const ytAll = [...document.querySelectorAll(${JSON.stringify(ROWS_JS)})];
    const live = ytAll.filter((n) => n.getClientRects().length > 0);
    const yt = live.map((n) => (n.querySelector('.title, yt-formatted-string[data-title]')?.textContent ?? '').trim()).filter(Boolean);
    let list = '';
    try { list = new URL(location.href).searchParams.get('list') ?? ''; } catch {}
    return {
      header: (document.querySelector('.ys-strip-title')?.textContent ?? '').trim(),
      sub: (document.querySelector('.ys-strip-sub')?.textContent ?? '').trim(),
      where: location.pathname + (list ? '?list=' + list : ''),
      list,
      ourCount: our.length,
      ourFirst: our.slice(0, 3).map(titleOf),
      ytCount: yt.length,
      ytHidden: ytAll.length - live.length,
      ytFirst: yt.slice(0, 3),
      ytHead: (document.querySelector('#heading, ytmusic-browse-response h1, h1')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
    };
  })()`);
}

/** The list id YouTube's own anchor for this title points at. */
function expectedList(ev, title) {
  return ev(`(() => {
    const want = ${JSON.stringify((title || '').toLowerCase())};
    const anchors = [...document.querySelectorAll('a[href*="playlist?list="]')];
    for (const a of anchors) {
      const host = a.closest('ytmusic-two-row-item-renderer, ytmusic-responsive-grid-item-renderer, ytmusic-playlist-shelf-renderer, ytmusic-data-bound-list-item-renderer, ytmusic-responsive-list-item-renderer') ?? a;
      const t = (host.querySelector('.title, yt-formatted-string, .heading, span')?.textContent ?? a.textContent ?? '').trim().toLowerCase();
      if (t === want) { try { return new URL(a.href, location.origin).searchParams.get('list') ?? ''; } catch { return ''; } }
    }
    return '';
  })()`);
}

function peekCard(ev, index) {
  return ev(`(() => {
    const n = [...document.querySelectorAll(${JSON.stringify(OUR_CARDS)})][${index}];
    if (!n) return null;
    return {
      title: (n.querySelector('.ys-tile-title,.ys-row-title')?.textContent ?? n.getAttribute('title') ?? '').trim(),
      kind: n.dataset.kind ?? '',
    };
  })()`);
}

async function openAndCheck(ev, nav, index, label) {
  await ev(`document.querySelector('.ys-navitem[data-nav="${nav}"]')?.click()`);
  await sleep(6000);
  await settleHeader(ev);
  const card = await peekCard(ev, index);
  if (!card) {
    console.log(`${label}: no card at #${index}`);
    return;
  }
  // Where YouTube's own anchor for this card leads — captured before the click,
  // because after it the source page is gone.
  const want = await expectedList(ev, card.title);
  const t0 = Date.now();
  await ev(`[...document.querySelectorAll(${JSON.stringify(OUR_CARDS)})][${index}].click()`);
  const sub = await settleHeader(ev);
  const took = Date.now() - t0;
  const st = await readState(ev);
  const listOk = !want || st.list === want;
  const titleOk = st.header.toLowerCase() === card.title.toLowerCase();
  const rowsOk = st.ourCount > 0 && st.ourCount === st.ytCount;
  const firstOk = !!st.ourFirst[0] && st.ourFirst[0] === st.ytFirst[0];
  console.log(`${label}: tapped [${card.kind}] "${card.title}" -> "${st.header}" (${st.where}, ${sub}) in ${took}ms`);
  console.log(`   expected list ${want || '(unknown)'} / got ${st.list || '(none)'} ${listOk ? 'LIST-OK' : 'WRONG-PLAYLIST'}`);
  console.log(`   header ${titleOk ? 'TITLE-OK' : 'TITLE-DIFFERS'} · rows app=${st.ourCount} engine-visible=${st.ytCount} (hidden leftovers ${st.ytHidden}) ${rowsOk ? 'ROWS-OK' : 'ROWS-DIFF'} ${firstOk ? 'FIRST-ROW-OK' : 'FIRST-ROW-DIFF'}`);
  if (!rowsOk || !listOk || !firstOk) {
    console.log(`   app rows:    ${JSON.stringify(st.ourFirst)}`);
    console.log(`   engine rows: ${JSON.stringify(st.ytFirst)}`);
    console.log(`   engine heading: ${st.ytHead}`);
  }
}

async function main() {
  const { ws, ev, url } = await connect();
  console.log(`attached: ${url}`);
  console.log(`glass shell: ${await ev('!!document.querySelector(".ys-grid")')}  engine: ${await ev('!!document.querySelector("ytmusic-app")')}\n`);

  // 1) Library: three different playlists, each opened from the same grid.
  for (const i of [0, 2, 4]) await openAndCheck(ev, 'library', i, `library #${i}`);

  // 2) Home shelves (mixes / album radio): the card's own list id must land.
  for (const i of [0, 1, 3]) await openAndCheck(ev, 'home', i, `home #${i}`);

  // 3) Playlist -> playlist without going anywhere else: open #2, then jump
  //    straight to another playlist from the library grid.
  await openAndCheck(ev, 'library', 2, 'hop A');
  await openAndCheck(ev, 'library', 5, 'hop B');

  // 4) Back button must leave the playlist it was on.
  await ev(`document.querySelector('.ys-wbtn')?.click()`);
  await sleep(2500);
  const back = await readState(ev);
  console.log(`back -> "${back.header}" (${back.where})`);

  // 5) A row inside the opened playlist must play that exact row.
  const song = await ev(`(() => {
    const n = [...document.querySelectorAll('.ys-grid .ys-row-item')][4];
    if (!n) return null;
    const t = (n.querySelector('.ys-row-title')?.textContent ?? '').trim();
    n.click();
    return t;
  })()`);
  if (song) {
    await sleep(5000);
    const now = await ev(`(() => {
      const bar = document.querySelector('ytmusic-player-bar');
      const t = bar?.querySelector('#video-title, .info yt-formatted-string, yt-formatted-string')?.textContent?.trim() ?? '';
      const m = document.querySelector('ytmusic-app audio, ytmusic-app video');
      return { title: t, playing: !!m && !m.paused, at: Math.round(m?.currentTime ?? -1) };
    })()`);
    const hit = now.title.toLowerCase().includes(song.toLowerCase().slice(0, 18));
    console.log(`row play "${song}" -> player "${now.title}" playing=${now.playing} at ${now.at}s ${hit ? 'PLAY-OK' : 'PLAY-WRONG-TRACK'}`);
  }

  ws.close();
}

setTimeout(() => {
  console.log('probe hit its hard timeout');
  process.exit(1);
}, 160000);

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.log(`probe failed: ${err.message}`);
    process.exit(1);
  });
