'use strict';
// Copies only byte-frozen Standard181 account/policy modules. Shared core pins
// are still verified independently by the unchanged existing build copier.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const root = path.resolve(__dirname, '..');
const source = path.join(root, 'src/services/standard181');
const manifest = JSON.parse(fs.readFileSync(path.join(source, 'frozen-modules.json'), 'utf8'));
if (!manifest || manifest.schemaVersion !== 1 || !manifest.files ||
    Object.keys(manifest.files).length < 2) throw new Error('Standard181 frozen module manifest required');
for (const [relative, expected] of Object.entries(manifest.files)) {
  if (!/^(account|policy)\/[a-z-]+\.mjs$/.test(relative) || !/^[a-f0-9]{64}$/.test(expected)) throw new Error('Unexpected Standard181 module');
  const input = path.join(source, relative), info = fs.lstatSync(input);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 ||
      crypto.createHash('sha256').update(fs.readFileSync(input)).digest('hex') !== expected) throw new Error('Standard181 frozen module changed');
  const output = path.join(root, 'dist/services/standard181', relative);
  fs.mkdirSync(path.dirname(output), {recursive: true}); fs.copyFileSync(input, output);
}
