import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash, generateKeyPairSync, sign} from 'node:crypto';
import {createRequire} from 'node:module';
import {createProtectedArtifactBindingReader} from '../src/standard-runtime/ReleaseAdmission/standard-release-admission.mjs';
const require = createRequire(import.meta.url);
const {createStandardDeploymentLoader} = require('../src/services/standard/standard-bootstrap.js');
const {standardCommunicationsRouter} = require('../src/routes/standardCommunications.js');
const {createExistingOneWayStandardServices} = require('../src/services/standard/standard-host.js');

// Explicitly fictional disposable temporary fixtures. No real trust, report,
// credential, account or service is read/created; no private key is persisted.
const roots = [];
after(() => roots.forEach(p => fs.rmSync(p, {recursive: true, force: true})));
const OWNER = '10000000-0000-4000-8000-000000000001', PEER = '20000000-0000-4000-8000-000000000002';
const CONVERSATION = '30000000-0000-4000-8000-000000000003';
const NOW = Date.parse('2026-12-23T02:00:00Z');
const HEADER = 'Bearer FICTIONAL_DISPOSABLE_METADATA_AUTHORIZATION';
const sha = b => createHash('sha256').update(b).digest('hex');
function folder(parent, name) {const p = join(parent, name); fs.mkdirSync(p, {mode: 0o700}); return p;}
function write(p, value) {fs.writeFileSync(p, typeof value === 'string' ? value : JSON.stringify(value), {mode: 0o600});}
function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'fictional-standard-bootstrap-')));
  fs.chmodSync(root, 0o700); roots.push(root);
  const operatorDir = folder(root, 'operator'), trustDir = folder(root, 'trust'), credentialDir = folder(root, 'credential');
  const evidence = folder(root, 'evidence'), artifacts = folder(root, 'artifacts');
  const operatorFile = join(operatorDir, 'operator.json'), trustFile = join(trustDir, 'trust.json'), credentialFile = join(credentialDir, 'authorization');
  const operator = {enabled: true, homeserverURL: 'https://matrix.example.test', mappingRevision: 1, ttlSeconds: 15,
    releaseAuthorized: true, privateChatAvailable: true, privateCallsAvailable: true,
    accounts: [{ownerID: OWNER, matrixUserID: '@owner:matrix.example.test', enabled: true}, {ownerID: PEER, matrixUserID: '@peer:matrix.example.test', enabled: true}],
    conversations: [{oneWayUserIDs: [OWNER, PEER], roomID: '!fixture:matrix.example.test', oneWayConversationID: CONVERSATION, mappingRevision: 1, enabled: true}]};
  write(operatorFile, operator); write(credentialFile, HEADER);
  write(join(artifacts, 'server-source-commit.txt'), 'a'.repeat(40));
  for (const name of ['server-artifact.bin', 'ios-executable.bin', 'ios-package.ipa', 'standard-sdk-manifest.json', 'homeserver-image-index.json', 'standard-policy-bundle.bin', 'standard-profile-manifest.json']) write(join(artifacts, name), 'FICTIONAL DISPOSABLE ARTIFACT ' + name);
  const reports = {security: Buffer.from('FICTIONAL NOT A SECURITY REVIEW'), export: Buffer.from('FICTIONAL NOT AN EXPORT DETERMINATION'), binaryLicensing: Buffer.from('FICTIONAL NOT RIGHTS APPROVAL')};
  const claims = {version: 1, purpose: 'oneway-standard-release', audience: 'urn:oneway:standard:release:v1', profile: 'OneWayStandard', issuedAtMilliseconds: NOW - 1,
    scope: {kind: 'owner-qa', users: [OWNER, PEER], startsAtMilliseconds: NOW - 1, expiresAtMilliseconds: NOW + 1000},
    capabilities: {privateChat: true, privateCalls: true}, artifacts: createProtectedArtifactBindingReader({directory: artifacts})(),
    security: {approved: true, scope: 'owner-qa', reportSHA256: sha(reports.security), openCritical: 0, openHigh: 0, openMedium: 0},
    export: {approved: true, scope: 'owner-qa', reportSHA256: sha(reports.export)},
    binaryLicensing: {permissiveOnly: true, scope: 'owner-qa', reportSHA256: sha(reports.binaryLicensing)}};
  const keys = generateKeyPairSync('ed25519'), kid = 'FICTIONAL_TEMP_FIXTURE';
  const protectedHeader = {alg: 'Ed25519', kid, typ: 'oneway-standard-release+jws'};
  const input = Buffer.from(JSON.stringify(protectedHeader)).toString('base64url') + '.' + Buffer.from(JSON.stringify(claims)).toString('base64url');
  write(join(evidence, 'approval.jws'), input + '.' + sign(null, Buffer.from(input), keys.privateKey).toString('base64url'));
  for (const [name, bytes] of Object.entries({'security-review.pdf': reports.security, 'export-determination.pdf': reports.export, 'binary-provenance.json': reports.binaryLicensing})) fs.writeFileSync(join(evidence, name), bytes, {mode: 0o600});
  const trust = {enabled: true, keys: [{kid, publicKeyPEM: keys.publicKey.export({type: 'spki', format: 'pem'}).toString(), approvedScopes: ['owner-qa']}]};
  write(trustFile, trust);
  const environment = {ONEWAY_STANDARD_PUBLIC_ORIGIN: 'https://api.example.test',
    ONEWAY_STANDARD_API_ORIGIN: 'https://api.example.test', ONEWAY_STANDARD_MATRIX_ORIGIN: 'https://matrix.example.test',
    ONEWAY_STANDARD_OPERATOR_FILE: operatorFile, ONEWAY_STANDARD_RELEASE_TRUST_FILE: trustFile,
    ONEWAY_STANDARD_REVIEWED_EVIDENCE_DIR: evidence, ONEWAY_STANDARD_REVIEWED_ARTIFACT_DIR: artifacts,
    ONEWAY_STANDARD_MATRIX_METADATA_AUTH_FILE: credentialFile};
  const vars = {time: NOW};
  return {root, operatorDir, trustDir, credentialDir, operatorFile, trustFile, credentialFile, evidence, artifacts, operator, trust,
    environment, vars, loader: () => createStandardDeploymentLoader(environment, {now: () => vars.time}),
    replaceApproval(update) {
      Object.assign(claims, update);
      const next = Buffer.from(JSON.stringify(protectedHeader)).toString('base64url') + '.' + Buffer.from(JSON.stringify(claims)).toString('base64url');
      write(join(evidence, 'approval.jws'), next + '.' + sign(null, Buffer.from(next), keys.privateKey).toString('base64url'));
    }};
}
async function credentialOpens(f, work, onRead) {
  const open = fs.openSync, read = fs.readSync, fds = new Set();
  let count = 0;
  fs.openSync = function(name, ...args) {const fd = open.call(this, name, ...args); if (name === f.credentialFile) {count++; fds.add(fd);} return fd;};
  fs.readSync = function(fd, ...args) {const n = read.call(this, fd, ...args); if (fds.has(fd) && n && onRead) onRead(); return n;};
  try {await work(() => count);} finally {fs.openSync = open; fs.readSync = read;}
}

test('missing explicit bootstrap stays held and does not open a file', async () => {
  const open = fs.openSync; let opens = 0;
  fs.openSync = function(...args) {opens++; return open.apply(this, args);};
  try {assert.equal(await createStandardDeploymentLoader({})(), null); assert.equal(opens, 0);}
  finally {fs.openSync = open;}
});
test('fixed origins and separate deployment-owned paths reject ambiguous/unsafe configuration', async () => {
  const f = fixture();
  for (const patch of [
    {ONEWAY_STANDARD_MATRIX_ORIGIN: 'http://matrix.example.test'},
    {ONEWAY_STANDARD_API_ORIGIN: 'https://name:password@api.example.test'},
    {ONEWAY_STANDARD_PUBLIC_ORIGIN: 'https://api.example.test/path'},
    {ONEWAY_STANDARD_OPERATOR_FILE: 'relative.json'},
    {ONEWAY_STANDARD_RELEASE_TRUST_FILE: f.operatorFile},
    {ONEWAY_STANDARD_RELEASE_TRUST_FILE: join(f.operatorDir, 'other.json')},
    {ONEWAY_STANDARD_MATRIX_METADATA_AUTH_FILE: f.trustFile},
  ]) {
    await credentialOpens(f, async count => {
      assert.equal(await createStandardDeploymentLoader({...f.environment, ...patch}, {now: () => NOW})(), null);
      assert.equal(count(), 0);
    });
  }
});
test('valid fictional admission loads deployment metadata without reading its credential', async () => {
  const f = fixture();
  await credentialOpens(f, async count => {
    const options = await f.loader()(); assert.ok(options); assert.equal(count(), 0);
    assert.equal(options.matrixOrigin, 'https://matrix.example.test');
    assert.equal(typeof options.getOperatorConfiguration, 'function');
    assert.equal(typeof options.getTrustConfiguration, 'function');
    assert.ok(!JSON.stringify(options).includes(HEADER));
    const authorization = await options.getMatrixAdminAuthorization();
    assert.ok(authorization === HEADER, 'fictional authorization must be read lazily');
    assert.equal(count(), 1);
  });
});
test('operator flags alone never bypass missing genuine-verifier inputs', async () => {
  const f = fixture(); fs.unlinkSync(join(f.evidence, 'approval.jws'));
  await credentialOpens(f, async count => {
    assert.equal(await f.loader()(), null); assert.equal(count(), 0);
  });
});
test('disabled or malformed current operator config is held before credential access', async () => {
  for (const value of [{enabled: false}, '{malformed', {...fixture().operator, unexpectedTrustPath: '/not/accepted'}, {...fixture().operator, homeserverURL: 'https://other.example.test'}]) {
    const f = fixture(); write(f.operatorFile, value);
    await credentialOpens(f, async count => {assert.equal(await f.loader()(), null); assert.equal(count(), 0);});
  }
});
test('revoked owner/conversation mappings cannot make bootstrap ready', async () => {
  const f = fixture();
  for (const update of [
    () => {for (const account of f.operator.accounts) account.revokedAt = 'fictional-revocation';},
    () => {for (const account of f.operator.accounts) delete account.revokedAt; f.operator.conversations[0].enabled = false;},
    () => {f.operator.conversations[0].enabled = true; f.operator.releaseAuthorized = false;},
  ]) {
    update(); write(f.operatorFile, f.operator);
    await credentialOpens(f, async count => {assert.equal(await f.loader()(), null); assert.equal(count(), 0);});
  }
});
test('a revoked peer does not globally erase the active owner mapping for owned-history checks', async () => {
  const f = fixture(); f.operator.accounts[1].enabled = false; write(f.operatorFile, f.operator);
  await credentialOpens(f, async count => {assert.ok(await f.loader()()); assert.equal(count(), 0);});
});
test('protected operator file rejects public mode, public parent, symlink and hardlink', async () => {
  for (const variant of ['file-mode', 'directory-mode', 'symlink', 'hardlink', 'not-regular']) {
    const f = fixture();
    if (variant === 'file-mode') fs.chmodSync(f.operatorFile, 0o644);
    if (variant === 'directory-mode') fs.chmodSync(f.operatorDir, 0o755);
    if (variant === 'symlink') {fs.renameSync(f.operatorFile, join(f.operatorDir, 'target.json')); fs.symlinkSync(join(f.operatorDir, 'target.json'), f.operatorFile);}
    if (variant === 'hardlink') fs.linkSync(f.operatorFile, join(f.operatorDir, 'linked.json'));
    if (variant === 'not-regular') {fs.unlinkSync(f.operatorFile); fs.mkdirSync(f.operatorFile, {mode: 0o700});}
    await credentialOpens(f, async count => {assert.equal(await f.loader()(), null); assert.equal(count(), 0);});
  }
});
test('protected opens use no-follow and nonblocking flags before descriptor checks', async () => {
  const f = fixture(), open = fs.openSync; let seen = false;
  fs.openSync = function(name, flags, ...rest) {
    if (name === f.operatorFile) {
      seen = true;
      assert.ok((flags & fs.constants.O_NOFOLLOW) !== 0);
      assert.ok((flags & fs.constants.O_NONBLOCK) !== 0);
    }
    return open.call(this, name, flags, ...rest);
  };
  try {assert.ok(await f.loader()()); assert.equal(seen, true);} finally {fs.openSync = open;}
});
test('protected operator file rejects empty, oversized and invalid UTF8', async () => {
  for (const contents of [Buffer.alloc(0), Buffer.alloc(1024 * 1024 + 1, 32), Buffer.from([0xff, 0xff])]) {
    const f = fixture(); fs.writeFileSync(f.operatorFile, contents);
    await credentialOpens(f, async count => {assert.equal(await f.loader()(), null); assert.equal(count(), 0);});
  }
});
test('trust is read separately and current trust revocation stops a prior loader', async () => {
  const f = fixture(), load = f.loader();
  await credentialOpens(f, async count => {
    const options = await load(); assert.ok(options); assert.equal(count(), 0);
    write(f.trustFile, {enabled: false, keys: []});
    assert.equal(await load(), null);
    assert.ok(await options.getMatrixAdminAuthorization() === null, 'revoked trust must deny authorization');
    assert.equal(count(), 0);
  });
});
test('unsafe, malformed or wrong-scope public trust cannot be replaced by operator data', async () => {
  for (const variant of ['mode', 'unknown-field', 'invalid-json', 'scope']) {
    const f = fixture();
    if (variant === 'mode') fs.chmodSync(f.trustFile, 0o644);
    if (variant === 'unknown-field') write(f.trustFile, {...f.trust, enroll: true});
    if (variant === 'invalid-json') write(f.trustFile, '{malformed');
    if (variant === 'scope') write(f.trustFile, {enabled: true, keys: [{...f.trust.keys[0], approvedScopes: ['production']}]});
    await credentialOpens(f, async count => {assert.equal(await f.loader()(), null); assert.equal(count(), 0);});
  }
});
test('QA expiry and removed approval stop lazy credential access without opening it', async () => {
  for (const variant of ['expired', 'removed']) {
    const f = fixture(), load = f.loader(), options = await load(); assert.ok(options);
    if (variant === 'expired') f.vars.time = NOW + 1000;
    else fs.unlinkSync(join(f.evidence, 'approval.jws'));
    await credentialOpens(f, async count => {
      assert.ok(await options.getMatrixAdminAuthorization() === null, 'unadmitted credential use must deny');
      assert.equal(count(), 0); assert.equal(await load(), null);
    });
  }
});
test('request preflight lease rejects later mapping or approval replacement before credential open', async () => {
  for (const variant of ['mapping', 'approval', 'owner-scope']) {
    const f = fixture(), load = f.loader(), options = await load(); assert.ok(options);
    if (variant === 'mapping') {f.operator.mappingRevision = 2; f.operator.conversations[0].mappingRevision = 2; write(f.operatorFile, f.operator);}
    if (variant === 'approval') f.replaceApproval({issuedAtMilliseconds: NOW - 2});
    if (variant === 'owner-scope') {
      const users = ['40000000-0000-4000-8000-000000000004', '50000000-0000-4000-8000-000000000005'];
      f.operator.accounts.forEach((account, i) => {account.ownerID = users[i]; account.matrixUserID = '@replacement' + i + ':matrix.example.test';});
      f.operator.conversations[0].oneWayUserIDs = users; write(f.operatorFile, f.operator);
      f.replaceApproval({scope: {kind: 'owner-qa', users, startsAtMilliseconds: NOW - 1, expiresAtMilliseconds: NOW + 1000}});
    }
    await credentialOpens(f, async count => {
      assert.ok(await options.getMatrixAdminAuthorization() === null, 'stale request must not read authorization under replacement scope');
      assert.equal(count(), 0);
      assert.ok(await load(), 'a new request may evaluate the new valid fictional configuration');
    });
  }
});
test('operator revocation during credential read discards the credential before return', async () => {
  const f = fixture(), options = await f.loader()(); assert.ok(options);
  let revoked = false;
  await credentialOpens(f, async count => {
    assert.ok(await options.getMatrixAdminAuthorization() === null, 'changed admission lease must discard authorization');
    assert.equal(count(), 1); assert.equal(revoked, true);
  }, () => {if (!revoked) {revoked = true; write(f.operatorFile, {enabled: false});}});
});
test('expired lease during credential read discards authorization', async () => {
  const f = fixture(), options = await f.loader()(); assert.ok(options);
  await credentialOpens(f, async count => {
    assert.ok(await options.getMatrixAdminAuthorization() === null, 'expired admission lease must discard authorization');
    assert.equal(count(), 1);
  }, () => {f.vars.time = NOW + 1000;});
});
test('credential paths stay protected and header injection is rejected', async () => {
  for (const variant of ['public-mode', 'symlink', 'multiline', 'trailing-double-newline']) {
    const f = fixture();
    if (variant === 'public-mode') fs.chmodSync(f.credentialFile, 0o644);
    if (variant === 'symlink') {fs.renameSync(f.credentialFile, join(f.credentialDir, 'target')); fs.symlinkSync(join(f.credentialDir, 'target'), f.credentialFile);}
    if (variant === 'multiline') write(f.credentialFile, HEADER + '\nInjected: forbidden');
    if (variant === 'trailing-double-newline') write(f.credentialFile, HEADER + '\n\n');
    const options = await f.loader()();
    if (options) assert.ok(await options.getMatrixAdminAuthorization() === null, 'invalid metadata authorization must deny');
    else assert.ok(['public-mode', 'symlink'].includes(variant));
  }
});
test('bootstrap readiness runs before auth, database or provider work', async () => {
  const stack = [], events = [], router = {use(fn) {stack.push(fn);}, all(_path, fn) {stack.push(fn);}};
  standardCommunicationsRouter({Router: () => router, authenticate: () => assert.fail('auth/DB must not run'),
    db: {user: {findUnique: () => assert.fail('DB must not run')}}, mayCommunicate: () => assert.fail('policy must not run'),
    getDeployment: createStandardDeploymentLoader({})});
  const res = {status(n) {events.push(n); return this;}, set() {return this;}, json(value) {events.push(value.error); return this;}};
  await stack[0]({}, res, () => assert.fail('held bootstrap must stop routing'));
  assert.deepEqual(events, [503, 'standard_not_configured']);
});
test('ready bootstrap retains existing auth and JWT-only routing', async () => {
  const f = fixture(), stack = [], router = {use(fn) {stack.push(fn);}, all(_path, fn) {stack.push(fn);}};
  let authCalls = 0;
  standardCommunicationsRouter({Router: () => router, authenticate: (_req, _res, next) => {authCalls++; next();},
    getDeployment: f.loader()});
  const req = {authMode: 'dev'}, statuses = [], res = {status(n) {statuses.push(n); return this;}, json() {return this;}};
  let nextCalled = false;
  await stack[0](req, res, () => {nextCalled = true;}); assert.equal(nextCalled, true);
  stack[1](req, res, () => {}); await stack[2](req, res);
  assert.equal(authCalls, 1); assert.deepEqual(statuses, [401]);
});

function metadataState() {
  const owner = '@owner:matrix.example.test', peer = '@peer:matrix.example.test', room = '!fixture:matrix.example.test';
  const e = (type, content, state_key = '') => ({type, state_key, content, room_id: room});
  return {state: [e('m.room.create', {'m.federate': false}), e('m.room.encryption', {algorithm: 'm.megolm.v1.aes-sha2'}),
    e('m.room.join_rules', {join_rule: 'invite'}), e('m.room.history_visibility', {history_visibility: 'joined'}),
    e('m.room.power_levels', {users: {[owner]: 0, [peer]: 0}, events: {}, users_default: 0, state_default: 100, invite: 100, kick: 100, ban: 100}),
    e('m.room.member', {membership: 'join'}, owner), e('m.room.member', {membership: 'join'}, peer)]};
}
async function serviceRequest(services) {
  let status, body;
  const res = {writeHead(value) {status = value;}, end(value) {body = JSON.parse(String(value));}};
  await services.handleStandardHTTP({url: '/api/communications/standard/conversations/' + PEER + '?operation=read',
    method: 'GET', headers: {authorization: 'Bearer fictionalheader.fictionalbody.fictionalsignature'}}, res);
  return {status, body};
}
function serviceOptions(options, duringPermission = () => {}) {
  let oneWay = 0, matrix = 0, database = 0;
  const response = body => new Response(JSON.stringify(body), {headers: {'content-type': 'application/json'}});
  return {options: {...options,
    policyDatabase: {user: {findUnique: async query => {database++; return {id: query.where.id, accountStatus: 'active', loginDisabledAt: null};}}},
    oneWayFetcher: async url => {
      oneWay++; const path = new URL(url).pathname;
      if (path === '/api/auth/me') return response({userId: OWNER, accountStatus: 'active', loginDisabledAt: null});
      if (path === '/api/social/profiles/by-user/' + PEER) return response({profile: {userId: PEER, accountStatus: 'active'}});
      if (path === '/api/communication-hub/peers/' + PEER) return response({canMessage: true, canCall: true, canVideo: true, unavailable: false});
      if (path === '/api/messages/conversations/' + CONVERSATION + '/privacy') {
        duringPermission();
        return response({privacy: {expirationMode: 'off', expirationDurationSeconds: null, allowForwarding: true,
          allowCopying: true, allowSavingAttachments: true, version: 1}});
      }
      assert.fail('Unexpected fictional metadata path');
    },
    matrixFetcher: async (_url, init) => {matrix++; assert.ok(init.headers.authorization === HEADER, 'metadata authorization mismatch'); return response(metadataState());}},
    counts: () => ({oneWay, matrix, database})};
}
test('ready loader reaches existing authenticated room proof with one lazy credential read', async () => {
  const f = fixture(), options = await f.loader()(); assert.ok(options);
  const adapter = serviceOptions(options), services = createExistingOneWayStandardServices(adapter.options);
  await credentialOpens(f, async count => {
    assert.equal(count(), 0);
    const result = await serviceRequest(services);
    assert.equal(result.status, 200); assert.equal(result.body.roomID, '!fixture:matrix.example.test');
    assert.equal(count(), 1); assert.equal(adapter.counts().matrix, 1); assert.ok(adapter.counts().database > 0);
    assert.ok(!JSON.stringify(result).includes(HEADER));
  });
});
test('approval replacement during awaited upstream permission work causes no privileged credential or Matrix read', async () => {
  const f = fixture(), options = await f.loader()(); assert.ok(options);
  const adapter = serviceOptions(options, () => f.replaceApproval({issuedAtMilliseconds: NOW - 2}));
  const services = createExistingOneWayStandardServices(adapter.options);
  await credentialOpens(f, async count => {
    const result = await serviceRequest(services);
    assert.ok(result.status >= 400); assert.equal(count(), 0); assert.equal(adapter.counts().matrix, 0);
  });
});


