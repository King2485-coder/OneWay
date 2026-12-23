'use strict';
// Owner-QA co-host only. No account/configuration/trust provisioning, approval
// creation, automatic retries or existing data migration is implemented here.
const fs = require('node:fs');
const {spawn} = require('node:child_process');
const ROOT = '/app/data/standard181';
const CONFIG = ROOT + '/protected/tuwunel.toml';
const DATA = ROOT + '/matrix-qa';
const UID = 1001;
const event = value => console.log(JSON.stringify({component: 'standard181-supervisor', ...value}));
const safeDirectory = name => {
  const s = fs.lstatSync(name);
  if (!s.isDirectory() || s.isSymbolicLink() || fs.realpathSync(name) !== name ||
      s.uid !== UID || (s.mode & 0o7777) !== 0o700) throw new Error('private_directory_unavailable');
};
function configDescriptor() {
  try {fs.lstatSync(CONFIG);} catch (error) {if (error.code === 'ENOENT') return null; throw error;}
  for (const name of [ROOT, ROOT + '/protected', DATA]) safeDirectory(name);
  const s = fs.lstatSync(CONFIG);
  if (!s.isFile() || s.isSymbolicLink() || fs.realpathSync(CONFIG) !== CONFIG || s.nlink !== 1 ||
      s.uid !== UID || ![0o400, 0o600].includes(s.mode & 0o7777) || s.size < 1 || s.size > 131072) throw new Error('private_configuration_unavailable');
  const fd = fs.openSync(CONFIG, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd);
    if (opened.dev !== s.dev || opened.ino !== s.ino || opened.size !== s.size ||
        opened.mtimeMs !== s.mtimeMs || opened.ctimeMs !== s.ctimeMs) throw new Error('configuration_changed');
    return fd;
  } catch (error) {fs.closeSync(fd); throw error;}
}
// CLI overrides take precedence over files/environment in the pinned Tuwunel.
// The child gets only this tiny explicit environment, never the API's secrets.
const MATRIX_OPTIONS = Object.freeze([
  'server_name="matrix-qa.oneway.is"', 'address=["127.0.0.1"]', 'port=17631',
  'database_path="' + DATA + '"', 'configuration.error_on_unknown_opts=true',
  'registration.enable=false', 'registration.grant_admin_to_first_user=false',
  'registration.shared_secret_file="' + ROOT + '/protected/registration-shared-secret"',
  'registration.guests.enable=false', 'federation.enable=false', 'jwt.enable=false',
  'rooms.federate_by_default=false', 'rooms.allow_creation=false', 'rooms.allow_alias_creation=false',
  'antispam.oneway.base_url="http://127.0.0.1:17632/callbacks"',
  'antispam.oneway.authorization_file="' + ROOT + '/protected/policy-callback-authorization"',
  'antispam.oneway.enabled_callbacks=["check_login_for_spam","check_event_for_spam","user_may_invite","user_may_join_room","user_may_create_room","user_may_create_room_alias","user_may_publish_room","federated_user_may_invite"]',
  'antispam.oneway.check_all_joins=true', 'antispam.oneway.timeout=2',
  'antispam.oneway.fail_open={check_login_for_spam=false,check_event_for_spam=false,user_may_invite=false,user_may_join_room=false,user_may_create_room=false,user_may_create_room_alias=false,user_may_publish_room=false,federated_user_may_invite=false,accept_make_join=false}',
  'cache.capacity_modifier=0.25', 'rocksdb.cache_capacity_mb=64.0',
  'rocksdb.write_buffer_capacity_mb=32.0', 'rocksdb.direct_io=false',
  'database.pool.affinity=false', 'database.pool.workers=2',
  'database.pool.workers_limit=2', 'database.pool.max_workers=4',
  'logging.filter="warn"', 'logging.colors=false',
]);

function startCohost() {
  if (process.getuid?.() !== 0) throw new Error('original_entrypoint_requires_root');
  let matrix = null, stopping = false, apiFinished = false, descriptor;
  const children = new Set();
  const forward = signal => {
    stopping = true;
    for (const child of children) {try {child.kill(signal);} catch {}}
  };
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => forward(signal));
  try {
    descriptor = configDescriptor();
    if (descriptor === null) event({matrix: 'HELD', reason: 'private_configuration_absent'});
  } catch {
    descriptor = null;
    event({matrix: 'HELD', reason: 'private_configuration_unavailable'});
  }
  if (descriptor !== null) {
    const args = ['oneway', '/usr/local/bin/tuwunel', ...MATRIX_OPTIONS.flatMap(value => ['-O', value])];
    try {
      matrix = spawn('/sbin/su-exec', args, {
        stdio: ['ignore', 'pipe', 'pipe', descriptor],
        env: {PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/home/oneway', TUWUNEL_CONFIG: '/proc/self/fd/3'},
      });
      children.add(matrix);
      // Application/configuration output is not forwarded into shared API logs.
      // Operator diagnostics must use a separate reviewed, protected mechanism.
      matrix.stdout?.resume(); matrix.stderr?.resume();
      matrix.once('spawn', () => event({matrix: 'PRIVATE_PROCESS_STARTED', releaseAdmission: 'UNCHANGED'}));
      matrix.once('error', () => event({matrix: 'HELD', reason: 'private_process_start_failed'}));
      matrix.once('close', (code, signal) => {
        children.delete(matrix);
        event({matrix: 'HELD', reason: stopping ? 'shutdown' : 'private_process_exited', exitCode: code, signal});
        // A Matrix failure denies Standard requests; it does not restart or stop
        // the pre-existing API/Custom service. The fixed private dispatch fails.
        if (apiFinished && children.size === 0) process.exitCode = process.exitCode ?? 0;
      });
    } finally {fs.closeSync(descriptor);}
  }
  // Exact original startup/migration script, unchanged and same root privileges.
  const api = spawn('/bin/sh', ['/app/scripts/render-entrypoint.sh'], {stdio: 'inherit', env: process.env});
  children.add(api);
  api.once('error', () => {event({api: 'EXITED', reason: 'original_entrypoint_start_failed'}); process.exitCode = 1; forward('SIGTERM');});
  api.once('close', (code, signal) => {
    children.delete(api); apiFinished = true;
    process.exitCode = typeof code === 'number' ? code : signal === 'SIGTERM' ? 143 : 1;
    event({api: 'EXITED', exitCode: code, signal}); forward('SIGTERM');
  });
  return Object.freeze({shutdown: () => forward('SIGTERM')});
}
module.exports = {startCohost, MATRIX_OPTIONS};
if (require.main === module) {
  try {startCohost();} catch {event({api: 'HELD', reason: 'supervisor_start_failed'}); process.exitCode = 1;}
}
