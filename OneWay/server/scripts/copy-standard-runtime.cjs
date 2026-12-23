'use strict';
// Copies reviewed JS modules only; never discovers configuration or secrets.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const root = path.resolve(__dirname, '..');
const source = path.join(root, 'src/standard-runtime');
const manifest = JSON.parse(fs.readFileSync(path.join(source, 'reviewed-modules.json'), 'utf8'));
for (const [name, expected] of Object.entries(manifest.files)) {
  if (!/^(ServerBridge|ReleaseAdmission|MatrixService)\/[a-z-]+\.mjs$/.test(name)) throw new Error('Unexpected Standard runtime path');
  const input = path.join(source, name), info = fs.lstatSync(input);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || crypto.createHash('sha256').update(fs.readFileSync(input)).digest('hex') !== expected) throw new Error('Reviewed Standard runtime source changed');
  const output = path.join(root, 'dist/standard-runtime', name);
  fs.mkdirSync(path.dirname(output), {recursive: true}); fs.copyFileSync(input, output);
}
