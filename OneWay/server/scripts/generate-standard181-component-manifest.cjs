'use strict';
// Public component identity at image build, not release or account authority.
const fs = require('node:fs'), crypto = require('node:crypto'), assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const binary = '/usr/local/bin/tuwunel', supervisor = '/app/scripts/standard181-supervisor.cjs';
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
assert.equal(process.platform, 'linux'); assert.equal(process.arch, 'x64');
const info = fs.lstatSync(binary); assert(info.isFile() && !info.isSymbolicLink());
const bytes = fs.readFileSync(binary);
assert(bytes.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])));
assert.equal(bytes[4], 2); assert.equal(bytes.readUInt16LE(18), 62);
const version = spawnSync(binary, ['--version'], {encoding: 'utf8', timeout: 10000, env: {PATH: '/usr/local/bin:/usr/bin:/bin'}});
assert.equal(version.status, 0); assert(/\b2\.1\.1(?:\s|$|[-+])/.test(version.stdout));
const {MATRIX_OPTIONS} = require(supervisor);
const manifest = {
  schemaVersion: 1, sourceCommit: 'a5cef0cbd84a516c4cc4275891abbadfd352ee6b', versionTag: 'v2.1.1',
  imageIndexDigest: 'sha256:9f6c4e472b63fb0be4c81ad346c32cd596adc9a4370e7b455a7d4c481d869c42',
  serverName: 'matrix-qa.oneway.is', binaryPath: binary, binaryBytes: info.size,
  binarySHA256: digest(bytes), supervisorSHA256: digest(fs.readFileSync(supervisor)),
  matrixOptionsSHA256: digest(JSON.stringify(MATRIX_OPTIONS)),
};
fs.writeFileSync('/app/standard181-component.json', JSON.stringify(manifest, null, 2) + '\n', {mode: 0o444});
fs.chmodSync('/app/standard181-component.json', 0o444);
