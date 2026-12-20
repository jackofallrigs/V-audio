// What is actually filling the document? Counts the element subtree size of every
// large container and marks the ones that are not rendered.
const PORT = Number(process.env.YS_PROBE_PORT || 9223);

async function main() {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
  const page = list.find((t) => t.type === 'page' && (t.url || '').startsWith('https://music.youtube.com'));
  if (!page) throw new Error('no music.youtube.com target');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res);
    ws.addEventListener('error', () => rej(new Error('ws failed')));
  });
  const send = (id, method, params = {}) =>
    new Promise((res) => {
      const on = (e) => {
        const m = JSON.parse(typeof e.data === 'string' ? e.data : String(e.data));
        if (m.id === id) {
          ws.removeEventListener('message', on);
          res(m);
        }
      };
      ws.addEventListener('message', on);
      ws.send(JSON.stringify({ id, method, params }));
    });
  const expr = `(() => {
    const total = document.getElementsByTagName('*').length;
    const rows = [];
    const seen = new Set();
    for (const n of document.querySelectorAll('ytmusic-app-layout *, #browse-page, ytmusic-app > *')) {
      if (seen.has(n)) continue;
      const size = n.getElementsByTagName('*').length;
      if (size < 400) continue;
      // only report the outermost such container
      for (let p = n.parentElement; p; p = p.parentElement) seen.add(p);
      const cs = getComputedStyle(n);
      rows.push({
        tag: n.tagName.toLowerCase() + (n.id ? '#' + n.id : '') + (typeof n.className === 'string' && n.className ? '.' + n.className.trim().split(/\\s+/)[0] : ''),
        size,
        rendered: n.getClientRects().length > 0,
        display: cs.display,
      });
    }
    rows.sort((a, b) => b.size - a.size);
    return { total, rows: rows.slice(0, 14) };
  })()`;
  const r = await send(1, 'Runtime.evaluate', { expression: expr, returnByValue: true });
  const v = r.result?.result?.value;
  console.log(`document elements: ${v.total}`);
  for (const row of v.rows) console.log(`  ${row.size.toString().padStart(7)}  ${row.rendered ? 'shown   ' : 'HIDDEN  '} ${row.display.padEnd(6)} ${row.tag}`);
  ws.close();
  process.exit(0);
}

main().catch((e) => {
  console.log(`probe failed: ${e.message}`);
  process.exit(1);
});
