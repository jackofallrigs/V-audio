// Confirms the custom installer dialog actually made it into the .exe:
// NSIS keeps its script strings in the header, in UTF-16LE or ANSI.
const fs = require('fs');
const path = require('path');

const exe = path.join(__dirname, '..', 'release', 'V-audio-1.3.0-setup.exe');
const buf = fs.readFileSync(exe);
console.log('installer size:', (buf.length / 1024 / 1024).toFixed(1), 'MB');

for (const needle of ['Welcome to V', 'SmartScreen', 'More info, then Run anyway', 'Ctrl + Shift + W']) {
  const enc = [];
  for (const encName of ['utf16le', 'latin1']) {
    const idx = buf.indexOf(Buffer.from(needle, encName));
    enc.push(`${encName}: ${idx >= 0 ? 'found at ' + idx : 'not found'}`);
  }
  console.log(`"${needle}" -> ${enc.join(' | ')}`);
}
