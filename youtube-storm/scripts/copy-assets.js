// Copies runtime assets (widget.css, icon) next to the compiled JS in dist/.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const pairs = [
  ['src/widget.css', 'dist/widget.css'],
  ['assets/icon.png', 'dist/icon.png'],
];

for (const [from, to] of pairs) {
  const src = path.join(root, from);
  const dst = path.join(root, to);
  if (fs.existsSync(src)) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    console.log('copied', from, '->', to);
  }
}