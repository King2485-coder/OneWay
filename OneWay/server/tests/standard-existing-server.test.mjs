import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync, sign} from 'node:crypto';
import {chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {createProtectedArtifactBindingReader} from '../src/standard-runtime/ReleaseAdmission/standard-release-admission.mjs';
const require = createRequire(import.meta.url);
const {createExistingOneWayStandardServices} = require('../src/services/standard/standard-host.js');
const {createCurrentMatrixRoomProof} = require('../src/services/standard/room-state-proof.js');
const {standardCommunicationsRouter} = require('../src/routes/standardCommunications.js');

// All identities, JWT-looking strings, reports, artifacts and authority keys in
// this file are disposable fictional fixtures. No network listener is opened.
const OWNER = '10000000-0000-4000-8000-000000000001', PEER = '20000000-0000-4000-8000-000000000002';
const CONVERSATION = '30000000-0000-4000-8000-000000000003';
const U = '@owner:matrix.example.test', P = '@peer:matrix.example.test', ROOM = '!fixture:matrix.example.test';
const NOW = Date.parse('2026-12-23T02:00:00Z');
const JWT = 'Bearer syntheticheader.syntheticbody.syntheticsignature';
const ADMIN = 'Bearer SYNTHETIC_DISPOSABLE_ADMIN_TOKEN';
const folders = []; after(() => folders.forEach(p => rmSync(p, {recursive: true, force: true})));
const sha = value => createHash('sha256').update(value).digest('hex');
function directory() {const p = realpathSync(mkdtempSync(join(tmpdir(), 'fictional-standard-host-'))); chmodSync(p, 0o700); folders.push(p); return p;}
const json = (body, status = 200) => new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}});
const privacy = {expirationMode: 'off', expirationDurationSeconds: null, allowForwarding: true, allowCopying: true, allowSavingAttachments: true, version: 1};
const config = () => ({enabled: true, releaseAuthorized: true, privateChatAvailable: true, privateCallsAvailable: true,
  homeserverURL: 'https://matrix.example.test', mappingRevision: 1, accounts: [{ownerID: OWNER, matrixUserID: U, enabled: true}, {ownerID: PEER, matrixUserID: P, enabled: true}],
  conversations: [{oneWayUserIDs: [OWNER, PEER], oneWayConversationID: CONVERSATION, roomID: ROOM, mappingRevision: 1, enabled: true}]});
function syntheticAdmission() {
  const artifacts = directory(), evidence = directory();
  writeFileSync(join(artifacts, 'server-source-commit.txt'), 'a'.repeat(40), {mode: 0o600});
  for (const name of ['server-artifact.bin', 'ios-executable.bin', 'ios-package.ipa', 'standard-sdk-manifest.json', 'homeserver-image-index.json', 'standard-policy-bundle.bin', 'standard-profile-manifest.json']) writeFileSync(join(artifacts, name), 'FICTIONAL ARTIFACT ' + name, {mode: 0o600});
  const reports = {security: Buffer.from('FICTIONAL SECURITY, NOT A REVIEW'), export: Buffer.from('FICTIONAL EXPORT, NOT A DETERMINATION'), binaryLicensing: Buffer.from('FICTIONAL LICENSE, NOT APPROVAL')};
  const scope = {kind: 'owner-qa', users: [OWNER, PEER], startsAtMilliseconds: NOW - 1, expiresAtMilliseconds: NOW + 1000};
  const claims = {version: 1, purpose: 'oneway-standard-release', audience: 'urn:oneway:standard:release:v1', profile: 'OneWayStandard', issuedAtMilliseconds: NOW - 1, scope,
    capabilities: {privateChat: true, privateCalls: true}, artifacts: {...createProtectedArtifactBindingReader({directory: artifacts})()},
    security: {approved: true, scope: 'owner-qa', reportSHA256: sha(reports.security), openCritical: 0, openHigh: 0, openMedium: 0},
    export: {approved: true, scope: 'owner-qa', reportSHA256: sha(reports.export)}, binaryLicensing: {permissiveOnly: true, scope: 'owner-qa', reportSHA256: sha(reports.binaryLicensing)}};
  const keys = generateKeyPairSync('ed25519');
  const header = {alg: 'Ed25519', kid: 'FICTIONAL_TEST_ONLY', typ: 'oneway-standard-release+jws'};
  const prefix = Buffer.from(JSON.stringify(header)).toString('base64url') + '.' + Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signature = sign(null, Buffer.from(prefix), keys.privateKey).toString('base64url');
  writeFileSync(join(evidence, 'approval.jws'), prefix + '.' + signature, {mode: 0o600});
  for (const [name, bytes] of Object.entries({'security-review.pdf': reports.security, 'export-determination.pdf': reports.export, 'binary-provenance.json': reports.binaryLicensing})) writeFileSync(join(evidence, name), bytes, {mode: 0o600});
  return {reviewedArtifactDirectory: artifacts, reviewedEvidenceDirectory: evidence, getTrustConfiguration: async () => ({enabled: true, keys: [{kid: header.kid, publicKeyPEM: keys.publicKey.export({type: 'spki', format: 'pem'}).toString(), approvedScopes: ['owner-qa']}]})};
}
function state({peer = 'join', extra = []} = {}) {
  const e = (type, content, key = '') => ({type, state_key: key, room_id: ROOM, content});
  return {state: [e('m.room.create', {'m.federate': false}), e('m.room.encryption', {algorithm: 'm.megolm.v1.aes-sha2'}),
    e('m.room.join_rules', {join_rule: 'invite'}), e('m.room.history_visibility', {history_visibility: 'joined'}),
    e('m.room.power_levels', {users: {[U]: 0, [P]: 0}, events: {}, users_default: 0, state_default: 100, invite: 100, kick: 100, ban: 100}),
    e('m.room.member', {membership: 'join', displayname: 'UNRELATED_PROFILE_NOT_RETURNED'}, U), e('m.room.member', {membership: peer}, P), ...extra]};
}
const proofInput = (operation = 'read') => ({ownerID: OWNER, peerID: PEER, ownerMatrixID: U, peerMatrixID: P, roomID: ROOM, homeserverURL: 'https://matrix.example.test', mappingRevision: 1, operation});
function fixture({admitted = true} = {}) {
  const calls = [], accountReads = [], vars = {blocked: false, ownerActive: true, snapshot: state(), time: NOW,
    accounts: new Map([OWNER, PEER].map(id => [id, {id, accountStatus: 'active', loginDisabledAt: null}]))};
  const policyDatabase = {user: {findUnique: async query => {
    assert.deepEqual(query.select, {id: true, accountStatus: true, loginDisabledAt: true});
    assert.deepEqual(Object.keys(query.where), ['id']); accountReads.push(query.where.id);
    return vars.accounts.get(query.where.id) ?? null;
  }}};
  const oneWayFetcher = async (url, options) => {
    calls.push({kind: 'oneway', url: String(url), options}); assert.equal(options.headers.authorization, JWT); assert.equal(options.method, 'GET'); assert.equal(options.redirect, 'error');
    const path = new URL(url).pathname;
    if (path === '/api/auth/me') return vars.ownerActive ? json({userId: OWNER, accountStatus: 'active', loginDisabledAt: null}) : json({}, 401);
    if (path === '/api/social/profiles/by-user/' + PEER) return json({profile: {userId: PEER, accountStatus: 'active'}});
    if (path === '/api/communication-hub/peers/' + PEER) return json({canMessage: !vars.blocked, canCall: !vars.blocked, canVideo: !vars.blocked, unavailable: vars.blocked});
    if (path === '/api/messages/conversations/' + CONVERSATION + '/privacy') return json({privacy});
    assert.fail('Unexpected OneWay request: ' + path);
  };
  const matrixFetcher = async (url, options) => {
    calls.push({kind: 'matrix', url: String(url), options}); assert.equal(options.headers.authorization, ADMIN); assert.equal(options.method, 'GET'); assert.equal(options.redirect, 'error');
    assert.equal(new URL(url).pathname, '/_synapse/admin/v1/rooms/' + encodeURIComponent(ROOM) + '/state');
    return json(vars.snapshot);
  };
  const options = {publicOrigin: 'https://oneway.example.test', oneWayAPIOrigin: 'https://oneway.example.test', matrixOrigin: 'https://matrix.example.test', getOperatorConfiguration: config,
    getMatrixAdminAuthorization: async () => ADMIN, policyDatabase, oneWayFetcher, matrixFetcher, now: () => vars.time, ...(admitted ? syntheticAdmission() : {})};
  return {services: createExistingOneWayStandardServices(options), calls, accountReads, vars, options};
}
async function invoke(services, suffix, patch = {}) {
  let status, headers, body;
  const response = {writeHead(s, h) {status = s; headers = h;}, end(b) {body = String(b);}};
  await services.handleStandardHTTP({url: '/api/communications/standard' + suffix, method: 'GET', headers: {authorization: JWT}, ...patch}, response);
  return {status, headers, body: JSON.parse(body)};
}

test('default host is held without trying any configured network service', async () => {
  const services = createExistingOneWayStandardServices({policyDatabase: {user: {findUnique: async () => assert.fail('Unconfigured host must not read accounts')}}});
  assert.equal((await invoke(services, '/account')).status, 503);
  assert.equal((await services.reconcileLifecycle({})).state, 'HELD');
});
test('raw operator true cannot bypass actual signed admission in the existing-server host', async () => {
  const f = fixture({admitted: false});
  const a = await invoke(f.services, '/account'); assert.equal(a.status, 200); assert.equal(a.body.releaseAuthorized, false); assert.equal(a.body.privateChatAvailable, false);
  assert.equal((await invoke(f.services, '/conversations')).status, 503);
  assert.equal(f.calls.filter(c => c.kind === 'matrix').length, 0);
});
test('actual frozen upstream reader and admitted host bind exact authenticated scope and live room proof', async () => {
  const f = fixture(), result = await invoke(f.services, '/conversations/' + PEER + '?operation=sendText&video=0');
  assert.equal(result.status, 200); assert.equal(result.body.ownerID, OWNER); assert.equal(result.body.peerID, PEER); assert.equal(result.body.roomID, ROOM); assert.deepEqual(result.body.privacySettings, privacy);
  assert.equal(Date.parse(result.body.validUntil) - NOW, 15000); assert.equal(result.headers['cache-control'], 'private, no-store');
  assert(!JSON.stringify(result).includes(ADMIN)); assert(!JSON.stringify(result).includes(JWT)); assert(!JSON.stringify(result).includes('UNRELATED_PROFILE'));
  assert.equal(f.calls.filter(c => c.kind === 'oneway').length, 4); assert.equal(f.calls.filter(c => c.kind === 'matrix').length, 1);
});
test('real owner authentication failure stops before any privileged Matrix read', async () => {
  const f = fixture(); f.vars.ownerActive = false;
  assert.equal((await invoke(f.services, '/conversations/' + PEER + '?operation=read')).status, 401);
  assert.equal(f.calls.filter(c => c.kind === 'matrix').length, 0);
});
test('configured Standard HTTP denies missing database and inactive, absent, unknown or mismatched owner metadata', async () => {
  for (const account of [null, {id: OWNER, accountStatus: 'deleted', loginDisabledAt: null},
    {id: OWNER, accountStatus: 'active', loginDisabledAt: new Date(NOW)},
    {id: OWNER, accountStatus: 'active'}, {id: OWNER, loginDisabledAt: null},
    {id: PEER, accountStatus: 'active', loginDisabledAt: null}]) {
    const f = fixture(); f.vars.accounts.set(OWNER, account);
    assert.equal((await invoke(f.services, '/account')).status, 401);
    assert.equal(f.calls.filter(c => c.kind === 'matrix').length, 0);
  }
  for (const policyDatabase of [undefined, {user: {findUnique: async () => {throw new Error('fictional read failure');}}}]) {
    const f = fixture(), services = createExistingOneWayStandardServices({...f.options, policyDatabase});
    assert.equal((await invoke(services, '/account')).status, 401);
    assert.equal(f.calls.filter(c => c.kind === 'matrix').length, 0);
  }
});
test('locally disabled peer denies every outbound operation while the active owner retains independently authorized history', async () => {
  for (const peer of [null, {id: PEER, accountStatus: 'disabled', loginDisabledAt: null},
    {id: PEER, accountStatus: 'active', loginDisabledAt: new Date(NOW)}]) {
    const f = fixture(); f.vars.accounts.set(PEER, peer);
    for (const operation of ['sendText', 'callSignaling', 'verifyDevices', 'readReceipt']) {
      assert.equal((await invoke(f.services, '/conversations/' + PEER + '?operation=' + operation)).status, 403);
    }
    assert.equal(f.calls.filter(c => c.kind === 'matrix').length, 0);
    assert.equal((await invoke(f.services, '/conversations/' + PEER + '?operation=callSignaling&video=1')).status, 403);
    for (const operation of ['read', 'redact']) assert.equal((await invoke(f.services, '/conversations/' + PEER + '?operation=' + operation)).status, 200);
  }
});
test('owner or outbound peer revocation during awaited upstream permission work cannot authorize a room read', async () => {
  for (const accountID of [OWNER, PEER]) {
    const f = fixture(), original = f.options.oneWayFetcher;
    const services = createExistingOneWayStandardServices({...f.options, oneWayFetcher: async (url, options) => {
      const result = await original(url, options);
      if (new URL(url).pathname.endsWith('/privacy')) f.vars.accounts.get(accountID).loginDisabledAt = new Date(NOW);
      return result;
    }});
    assert.equal((await invoke(services, '/conversations/' + PEER + '?operation=sendText')).status, 403);
    assert.equal(f.calls.filter(c => c.kind === 'matrix').length, 0);
  }
});
test('account revocation or a metadata read failure during awaited room proof is rechecked without extending proof lifetime', async () => {
  for (const mode of ['owner', 'peer', 'read-failure']) {
    const f = fixture(), original = f.options.matrixFetcher; let roomReturned = false;
    const policyDatabase = mode === 'read-failure' ? {user: {findUnique: async query => {
      if (roomReturned) throw new Error('fictional metadata outage');
      return f.options.policyDatabase.user.findUnique(query);
    }}} : f.options.policyDatabase;
    const services = createExistingOneWayStandardServices({...f.options, policyDatabase, matrixFetcher: async (url, options) => {
      const result = await original(url, options); roomReturned = true;
      if (mode !== 'read-failure') f.vars.accounts.get(mode === 'owner' ? OWNER : PEER).loginDisabledAt = new Date(NOW);
      return result;
    }});
    assert.equal((await invoke(services, '/conversations/' + PEER + '?operation=sendText')).status, 403);
    assert.equal(f.calls.filter(c => c.kind === 'matrix').length, 1);
  }
  const f = fixture(), original = f.options.matrixFetcher;
  const services = createExistingOneWayStandardServices({...f.options, matrixFetcher: async (...args) => {
    const result = await original(...args); f.vars.time += 500; return result;
  }});
  const result = await invoke(services, '/conversations/' + PEER + '?operation=sendText');
  assert.equal(result.status, 200); assert.equal(Date.parse(result.body.validUntil), NOW + 15000);
});
test('owner revocation during owned-history room proof still denies read and own-redaction', async () => {
  for (const operation of ['read', 'redact']) {
    const f = fixture(), original = f.options.matrixFetcher;
    const services = createExistingOneWayStandardServices({...f.options, matrixFetcher: async (...args) => {
      const result = await original(...args); f.vars.accounts.get(OWNER).accountStatus = 'deleted'; return result;
    }});
    assert.equal((await invoke(services, '/conversations/' + PEER + '?operation=' + operation)).status, 403);
  }
});
test('block denies sends, calls and verification but preserves independently authorized owned history', async () => {
  const f = fixture(); f.vars.blocked = true;
  for (const operation of ['sendText', 'callSignaling', 'verifyDevices', 'readReceipt']) assert.equal((await invoke(f.services, '/conversations/' + PEER + '?operation=' + operation)).status, 403);
  assert.equal(f.calls.filter(c => c.kind === 'matrix').length, 0);
  const history = await invoke(f.services, '/conversations/' + PEER + '?operation=read');
  assert.equal(history.status, 200); assert.equal(history.body.canMessage, false); assert.equal(history.body.canCall, false);
});
test('explicit peer-left proof preserves read and own-redaction paths while new writes stay denied', async () => {
  const f = fixture(); f.vars.snapshot = state({peer: 'leave'});
  for (const operation of ['read', 'redact']) assert.equal((await invoke(f.services, '/conversations/' + PEER + '?operation=' + operation)).status, 200);
  for (const operation of ['sendText', 'callSignaling', 'verifyDevices', 'readReceipt']) assert.equal((await invoke(f.services, '/conversations/' + PEER + '?operation=' + operation)).status, 403);
});
test('owner-QA expiry is rechecked before Matrix credentials are used again', async () => {
  const f = fixture(); assert.equal((await invoke(f.services, '/conversations')).status, 200); f.vars.time += 1000;
  assert.equal((await invoke(f.services, '/conversations')).status, 503); assert.equal(f.calls.filter(c => c.kind === 'matrix').length, 0);
});
test('HTTP adapter rejects wrong origin, duplicate query, dev headers and mutation', async () => {
  const f = fixture();
  assert.equal((await invoke(f.services, '/account', {url: 'https://other.example.test/api/communications/standard/account'})).status, 400);
  assert.equal((await invoke(f.services, '/conversations/' + PEER + '?operation=read&operation=read')).status, 400);
  assert.equal((await invoke(f.services, '/account', {headers: {authorization: JWT, 'x-dev-user-id': OWNER}})).status, 400);
  assert.equal((await invoke(f.services, '/account', {method: 'POST'})).status, 405);
  assert.equal(f.calls.length, 0);
});
test('Express route uses existing auth middleware and rejects dev mode even when it reports an owner', async () => {
  let middleware, handler;
  const authenticate = () => {};
  const router = {use(value) {middleware = value;}, all(_path, value) {handler = value;}};
  assert.equal(standardCommunicationsRouter({Router: () => router, authenticate}), router); assert.equal(middleware, authenticate);
  let status, result;
  await handler({authMode: 'dev'}, {status(value) {status = value; return this;}, json(value) {result = value;}});
  assert.equal(status, 401); assert.equal(result.error, 'authentication_required');
});
test('room proof denies malformed, changed-origin or duplicate-member requests before credentials', async () => {
  let credentials = 0;
  const proof = createCurrentMatrixRoomProof({matrixOrigin: 'https://matrix.example.test', getAdminAuthorization: async () => {credentials++; return ADMIN;}, fetcher: async () => assert.fail('No fetch expected'), now: () => NOW});
  for (const patch of [{homeserverURL: 'https://other.example.test'}, {ownerMatrixID: P}, {mappingRevision: 0}, {operation: 'unknown'}, {roomID: 'bad'}]) assert.equal(await proof({...proofInput(), ...patch}), null);
  assert.equal(credentials, 0);
});
test('room proof refuses outsiders, invites, unknown peer state, public history and duplicate state', async () => {
  for (const change of [
    s => s.state.push({type: 'm.room.member', state_key: '@other:matrix.example.test', content: {membership: 'join'}}),
    s => s.state.find(e => e.state_key === P).content.membership = 'invite',
    s => s.state = s.state.filter(e => e.state_key !== P),
    s => s.state.find(e => e.type === 'm.room.history_visibility').content.history_visibility = 'world_readable',
    s => s.state.push({...s.state[0]}),
    s => s.state.find(e => e.type === 'm.room.power_levels').content.users[U] = 100,
  ]) {
    const s = state(); change(s);
    const proof = createCurrentMatrixRoomProof({matrixOrigin: 'https://matrix.example.test', getAdminAuthorization: async () => ADMIN, fetcher: async () => json(s), now: () => NOW});
    assert.equal(await proof(proofInput()), null);
  }
});
test('only an explicitly vetted departed provisioner can remain in room-state history', async () => {
  const id = '@provisioner:matrix.example.test', snapshot = state({extra: [{type: 'm.room.member', state_key: id, content: {membership: 'leave'}}]});
  const options = {matrixOrigin: 'https://matrix.example.test', getAdminAuthorization: async () => ADMIN, fetcher: async () => json(snapshot), now: () => NOW};
  assert.equal(await createCurrentMatrixRoomProof(options)(proofInput()), null);
  assert(await createCurrentMatrixRoomProof({...options, formerProvisionerIDs: [id]})(proofInput()));
  snapshot.state.at(-1).content.membership = 'join';
  assert.equal(await createCurrentMatrixRoomProof({...options, formerProvisionerIDs: [id]})(proofInput()), null);
});
test('room proof holds after redirects, oversized/non-JSON responses or an expired observation window', async () => {
  for (const mode of ['redirect', 'oversize', 'invalid', 'expired']) {
    let time = NOW;
    const proof = createCurrentMatrixRoomProof({matrixOrigin: 'https://matrix.example.test', getAdminAuthorization: async () => ADMIN, now: () => time,
      fetcher: async () => {if (mode === 'expired') time += 15000; if (mode === 'redirect') return new Response('', {status: 302}); if (mode === 'oversize') return new Response('x'.repeat(262145), {headers: {'content-type': 'application/json'}}); if (mode === 'invalid') return new Response('not json', {headers: {'content-type': 'application/json'}}); return json(state());}});
    assert.equal(await proof(proofInput()), null, mode);
  }
});

test('private policy callbacks use existing OneWay account fields/contact decision and admission-gated Matrix role metadata', async () => {
  const f = fixture(), selected = [], decisions = []; let blocked = false;
  const db = {user: {findUnique: async query => {
    selected.push(query); assert.deepEqual(Object.keys(query.select).sort(), ['accountStatus', 'id', 'loginDisabledAt', 'publicProfileHiddenAt']);
    return {id: query.where.id, accountStatus: 'active', loginDisabledAt: null, publicProfileHiddenAt: null};
  }}};
  const callbackAuthorization = 'Bearer SYNTHETIC_CALLBACK_AUTHORIZATION';
  const services = createExistingOneWayStandardServices({...f.options, policyDatabase: db,
    mayCommunicate: async (database, owner, peer) => {assert.equal(database, db); decisions.push([owner, peer]); return !blocked;},
    policy: {verifyAuthorization: async value => value === callbackAuthorization}, lifecycle: {enabled: true, writesEnabled: false},
    matrixFetcher: async (url, options) => {
      assert.equal(options.method, 'GET'); assert.equal(options.headers.authorization, ADMIN);
      const match = new URL(url).pathname.match(/^\/_synapse\/admin\/v2\/users\/([^/]+)$/); assert(match);
      return json({name: decodeURIComponent(match[1]), admin: false, locked: false, deactivated: false});
    }});
  const request = authorization => new Request('https://private.example.test/callbacks/check_event_for_spam', {method: 'POST', headers: {'content-type': 'application/json', authorization}, body: JSON.stringify({event: {type: 'm.room.encrypted', sender: U, room_id: ROOM}})});
  assert.notEqual((await services.handlePolicyRequest(request('Bearer wrong'))).status, 200); assert.equal(selected.length, 0);
  assert.equal((await services.handlePolicyRequest(request(callbackAuthorization))).status, 200);
  assert.deepEqual(decisions, [[OWNER, PEER]]); assert(selected.every(query => [OWNER, PEER].includes(query.where.id)));
  blocked = true;
  assert.notEqual((await services.handlePolicyRequest(request(callbackAuthorization))).status, 200);
});
