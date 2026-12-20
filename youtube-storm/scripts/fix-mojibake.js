// Repairs text that was read as CP1252 and written back out as UTF-8 (the
// classic "â€”" for an em dash). Round-trips each non-ASCII run back through the
// CP1252 byte table, which is exactly the encoding Windows PowerShell assumed.
const fs = require('fs');
const path = require('path');

const CP1252_EXTRA = {
  '€': 0x80, '‚': 0x82, 'ƒ': 0x83, '„': 0x84, '…': 0x85, '†': 0x86, '‡': 0x87,
  'ˆ': 0x88, '‰': 0x89, 'Š': 0x8a, '‹': 0x8b, 'Œ': 0x8c, 'Ž': 0x8e, '‘': 0x91,
  '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97, '˜': 0x98,
  '™': 0x99, 'š': 0x9a, '›': 0x9b, 'œ': 0x9c, 'ž': 0x9e, 'Ÿ': 0x9f,
};

function toBytes(s) {
  const out = [];
  for (const ch of s) {
    const code = ch.codePointAt(0);
    if (code < 0x100) out.push(code);
    else if (CP1252_EXTRA[ch] !== undefined) out.push(CP1252_EXTRA[ch]);
    else return null; // not a mojibake candidate
  }
  return Buffer.from(out);
}

function tryFix(text) {
  // Split into runs that contain at least one of the usual mojibake leads.
  return text.replace(/[ÂÃâð][\u00a0-\u00ff\u2018-\u201d\u2013-\u2026\u20ac\u0152\u0153]{1,6}/g, (run) => {
    const bytes = toBytes(run);
    if (!bytes) return run;
    const fixed = bytes.toString('utf8');
    if (!fixed || fixed.includes('\uFFFD') || fixed === run) return run;
    return fixed;
  });
}

const root = path.join(__dirname, '..');
const files = ['src/main.ts', 'src/shell.ts', 'src/engine.ts', 'src/preload.ts', 'src/medialayer.ts', 'src/themeEngine.ts', 'src/audioEngine.ts', 'src/widget.css'];
let changed = 0;
for (const f of files) {
  const p = path.join(root, f);
  if (!fs.existsSync(p)) continue;
  const before = fs.readFileSync(p, 'utf8');
  const after = tryFix(before);
  if (after !== before) {
    fs.writeFileSync(p, after, 'utf8');
    changed++;
    const diff = before
      .split('\n')
      .map((line, i) => ({ line, n: i + 1 }))
      .filter((x, i) => (after.split('\n')[i] ?? '') !== x.line)
      .slice(0, 12);
    console.log(`fixed ${f}`);
    for (const d of diff) console.log(`   L${d.n}: ${d.line.trim().slice(0, 110)}`);
  }
}
console.log(changed ? `${changed} file(s) repaired` : 'nothing to repair');
