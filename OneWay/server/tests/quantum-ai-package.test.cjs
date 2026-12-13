const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {spawnSync} = require('node:child_process');

test('runtime package preserves the compiled worker path and reviewed model checks', () => {
  const root = path.resolve(__dirname, '..');
  const destination = fs.mkdtempSync(path.join(os.tmpdir(), 'oneway-ai-package-'));
  try {
    const result = spawnSync(process.execPath, [path.join(root, 'scripts/package-quantum-ai.cjs'), destination], {encoding:'utf8'});
    assert.equal(result.status, 0, result.stderr);
    const settings = require(path.join(destination, 'dist/services/quantumAIToolSettings.js')).quantumAIToolSettings();
    assert.equal(fs.realpathSync(settings.worker), fs.realpathSync(path.join(destination, 'scripts/quantum-ai-worker.py')));
    assert.ok(fs.existsSync(settings.worker));
    assert.ok(fs.readFileSync(settings.worker, 'utf8').startsWith('"""Restricted document/image worker.'));
    const models = require(path.join(destination, 'dist/services/permissiveModels.js'));
    assert.equal(models.isPermissiveTextModel('qwen3:14b'), true);
    assert.equal(models.isPermissiveTextModel('qwen3:unreviewed'), false);
    assert.equal(models.isPermissiveImageModel(destination), false);
    assert.ok(fs.existsSync(path.join(destination, 'dist/services/quantumAIService.js')));
    assert.ok(fs.existsSync(path.join(destination, 'dist/quantumAIMain.js')));
    assert.equal(require(path.join(destination, 'package.json')).scripts['start:ai'], 'node dist/quantumAIMain.js');
    assert.ok(fs.existsSync(path.join(destination, 'scripts/requirements-quantum-ai-worker.lock')));
    assert.ok(fs.existsSync(path.join(destination, 'requirements-quantum-ai-documents.txt')));
    const bootstrap = spawnSync(process.execPath, ['-e', `
      const assert = require('node:assert/strict');
      const Module = require('node:module');
      const load = Module._load;
      Module._load = function(request, ...rest) {
        if (/middleware[\\\\/]auth(?:\\.js)?$/.test(request)) throw Error('Private AI must not load application account/database middleware');
        return load.call(this, request, ...rest);
      };
      const {createQuantumAIService} = require(${JSON.stringify(path.join(destination, 'dist/services/quantumAIService.js'))});
      const secret = 's'.repeat(64);
      const server = createQuantumAIService({secret}).listen(0, '127.0.0.1', async () => {
        try {
          const base = 'http://127.0.0.1:' + server.address().port;
          assert.equal((await fetch(base + '/health/live')).status, 200);
          assert.equal((await fetch(base + '/api/quantum-ai/config')).status, 401);
          const result = await fetch(base + '/api/quantum-ai/config', {headers: {authorization: 'Bearer ' + secret, 'x-oneway-gateway-user': 'synthetic-package-check'}});
          assert.equal(result.status, 200);
          assert.deepEqual(await result.json(), {available: false});
        } catch (error) { console.error(error.message); process.exitCode = 1; }
        finally {server.closeAllConnections(); server.close();}
      });
    `], {encoding:'utf8', timeout:15000, env:{...process.env, NODE_ENV:'test', NODE_PATH:path.join(root, 'node_modules'), ONEWAY_AI_ENABLED:'false', DATABASE_URL:''}});
    assert.equal(bootstrap.status, 0, bootstrap.stderr || bootstrap.error?.message);
    const second = spawnSync(process.execPath, [path.join(root, 'scripts/package-quantum-ai.cjs'), destination], {encoding:'utf8'});
    assert.notEqual(second.status, 0, 'packaging must not overwrite an existing delivery');
  } finally {fs.rmSync(destination, {recursive:true, force:true});}
});
