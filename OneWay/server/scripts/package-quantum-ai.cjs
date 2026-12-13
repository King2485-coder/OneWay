// Runtime assets are explicit: TypeScript alone does not copy the Python worker.
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const destination = process.argv[2] && path.resolve(process.argv[2]);
const assets = ['dist', 'package.json', 'package-lock.json', 'scripts/quantum-ai-worker.py',
  'scripts/requirements-quantum-ai-worker.lock', 'requirements-quantum-ai-documents.txt', 'deploy/QUANTUM_AI.md'];
if (!destination || destination === root || root.startsWith(destination + path.sep) || destination.startsWith(root + path.sep)) {
  throw new Error('Provide an empty package directory outside the source checkout');
}
if (fs.existsSync(destination) && fs.readdirSync(destination).length) throw new Error('Package destination must be empty');
for (const asset of assets) if (!fs.existsSync(path.join(root, asset))) throw new Error('Build the service and verify runtime assets before packaging');
fs.mkdirSync(destination, {recursive:true, mode:0o700});
for (const asset of assets) {
  const target = path.join(destination, asset);
  fs.mkdirSync(path.dirname(target), {recursive:true});
  fs.cpSync(path.join(root, asset), target, {recursive:true});
}
if (!fs.existsSync(path.join(destination, 'scripts/quantum-ai-worker.py'))) throw new Error('Worker packaging failed');
console.log('Private AI service package prepared; dependencies, model/runtime and hosting require separate verification.');
