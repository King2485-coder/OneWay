//190 integration: baseline admission regressions below retain their v1 fixtures.
//New v2 fixtures remain unselected, use ephemeral in-memory test-only keys,
//and delete all protected fictional artifact/report directories after tests.
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync, sign} from 'node:crypto';
import {chmodSync, linkSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createStandardReleaseAdmission, createAdmittedStandardBridge, readProtectedStandardApproval, createProtectedArtifactBindingReader, createAdmittedStandardConfiguration, requireAdmittedStandardConfiguration} from '../dist/standard-runtime/ReleaseAdmission/standard-release-admission.mjs';
import {createOneWayStandardAdmittedHost, createOneWayStandardAdmittedServices} from '../dist/standard-runtime/ReleaseAdmission/host-wiring.mjs';

const evidenceRoots = [];
after(() => evidenceRoots.forEach(path => rmSync(path, {recursive: true, force: true})));
function sharedServices(f, options = {}) {
  let directory;
  if (f) {
    directory = protectedDirectory(); evidenceRoots.push(directory);
    for (const [name, bytes] of Object.entries({'approval.jws': f.bundle.jws, 'security-review.pdf': f.bundle.reports.security, 'export-determination.pdf': f.bundle.reports.export, 'binary-provenance.json': f.bundle.reports.binaryLicensing})) writeFileSync(join(directory, name), bytes, {mode: 0o600});
  }
  const touched = {policy: 0, credentials: 0, provider: 0};
  const services = createOneWayStandardAdmittedServices({
    getOperatorConfiguration: config, getTrustConfiguration: async () => f?.trust,
    reviewedArtifactDirectory: artifactRoot, reviewedEvidenceDirectory: directory,
    authenticate: async () => ({ownerID: OWNER, active: true}), now: () => NOW,
    policy: {verifyAuthorization: async () => true,
      readAccountState: async ({ownerID}) => {touched.policy++; return {ownerID, active: true, deleted: false, disabled: false, matrixUserIsAdmin: false, checkedAt: new Date(NOW).toISOString(), validUntil: new Date(NOW + 15_000).toISOString()};},
      readPairState: async ({ownerID, peerID, mappingRevision}) => {touched.policy++; return {ownerID, peerID, mappingRevision, ownerActive: true, peerActive: true, connectionApproved: true, blocked: false, checkedAt: new Date(NOW).toISOString(), validUntil: new Date(NOW + 15_000).toISOString()};}},
    lifecycle: {enabled: true, writesEnabled: true, baseURL: 'https://matrix.example.test', serverName: 'matrix.example.test', getAdminAuthorization: async () => {touched.credentials++; return 'Bearer FICTIONAL_DISPOSABLE_ADMIN_TOKEN';}, fetcher: async () => {touched.provider++; throw new Error('No live provider in fixtures');}},
    ...options,
  });
  return {services, touched, directory};
}
const policyRequest = (sender = '@owner:matrix.example.test', room = '!fictional:matrix.example.test') => new Request('https://policy.example.test/callbacks/check_event_for_spam', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({event: {type: 'm.room.encrypted', sender, room_id: room}})});

// Synthetic disposable test authority, documents and artifact bytes only.
// They are never registered as production trust or genuine review evidence.
const NOW = Date.parse('2026-12-22T22:00:00.000Z');
const OWNER = '10000000-0000-4000-8000-000000000001', PEER = '20000000-0000-4000-8000-000000000002', OTHER = '30000000-0000-4000-8000-000000000003';
const HASH = text => createHash('sha256').update(text).digest('hex');
const AUTHORIZATION = 'Bearer fictionalheader.fictionalbody.fictionalsignature';
const report = kind => Buffer.from('NOT A REAL APPROVAL: FICTIONAL ' + kind);
const artifactRoot = protectedDirectory();
writeFileSync(join(artifactRoot, 'server-source-commit.txt'), 'a'.repeat(40), {mode: 0o600});
for (const name of ['server-artifact.bin', 'ios-executable.bin', 'ios-package.ipa', 'standard-sdk-manifest.json', 'homeserver-image-index.json', 'standard-policy-bundle.bin', 'standard-profile-manifest.json']) writeFileSync(join(artifactRoot, name), 'FICTIONAL DISPOSABLE ARTIFACT ' + name, {mode: 0o600});
after(() => rmSync(artifactRoot, {recursive: true, force: true}));
const actualReader = createProtectedArtifactBindingReader({directory: artifactRoot});
const artifact = () => ({...actualReader()});
function fixture({scope = {kind: 'production', accounts: 'all-compatible-direct-accounts'}, scopes = ['production', 'owner-qa'], version = 1} = {}) {
  const keys = generateKeyPairSync('ed25519');
  const reports = {security: report('SECURITY'), export: report('EXPORT'), binaryLicensing: report('LICENSING')};
  const claims = {version, purpose: 'oneway-standard-release', audience: 'urn:oneway:standard:release:v1', profile: 'OneWayStandard', issuedAtMilliseconds: NOW - 1, scope, capabilities: {privateChat: true, privateCalls: true}, artifacts: artifact(), security: {approved: true, scope: scope.kind, reportSHA256: HASH(reports.security), openCritical: 0, openHigh: 0, openMedium: 0}, export: {approved: true, scope: scope.kind, reportSHA256: HASH(reports.export)}, binaryLicensing: version === 1 ? {permissiveOnly: true, scope: scope.kind, reportSHA256: HASH(reports.binaryLicensing)} : {approved: true, policy: 'permissive-plus-reviewed-MPL-2.0-v1', obligationsSatisfied: true, scope: scope.kind, reportSHA256: HASH(reports.binaryLicensing)}};
  const trust = {enabled: true, keys: [{kid: 'fictional-disposable-test-authority', publicKeyPEM: keys.publicKey.export({type: 'spki', format: 'pem'}).toString(), approvedScopes: scopes}]};
  const encode = (value, header = {alg: 'Ed25519', kid: trust.keys[0].kid, typ: 'oneway-standard-release+jws'}) => {
    const prefix = Buffer.from(typeof header === 'string' ? header : JSON.stringify(header)).toString('base64url') + '.' + Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
    return prefix + '.' + sign(null, Buffer.from(prefix, 'ascii'), keys.privateKey).toString('base64url');
  };
  const bundle = {jws: encode(claims), reports};
  const options = {getTrustConfiguration: async () => trust, readApprovalBundle: async () => bundle, readActualArtifactBinding: actualReader, now: () => NOW};
  return {trust, claims, bundle, options, encode, gate: createStandardReleaseAdmission(options)};
}

const config = () => ({enabled: true, homeserverURL: 'https://matrix.example.test', mappingRevision: 3, releaseAuthorized: true, privateChatAvailable: true, privateCallsAvailable: true,
  accounts: [{ownerID: OWNER, matrixUserID: '@owner:matrix.example.test', enabled: true}, {ownerID: PEER, matrixUserID: '@peer:matrix.example.test', enabled: true}, {ownerID: OTHER, matrixUserID: '@other:matrix.example.test', enabled: true}],
  conversations: [{oneWayUserIDs: [OWNER, PEER], oneWayConversationID: '40000000-0000-4000-8000-000000000004', roomID: '!fictional:matrix.example.test', mappingRevision: 3, enabled: true}, {oneWayUserIDs: [OWNER, OTHER], oneWayConversationID: '50000000-0000-4000-8000-000000000005', roomID: '!other:matrix.example.test', mappingRevision: 3, enabled: true}]});
const request = suffix => new Request('https://oneway.example.test/api/communications/standard' + suffix, {headers: {authorization: AUTHORIZATION}});
const host = (options = {}) => createAdmittedStandardBridge({getOperatorConfiguration: config, authenticate: async () => ({ownerID: OWNER, active: true}), now: () => NOW, ...options});

test('shared effective configuration rejects forged providers and operator-authored approval objects', async () => {
  assert.throws(() => requireAdmittedStandardConfiguration(async () => config()));
  assert.throws(() => createAdmittedStandardBridge({getEffectiveConfiguration: async () => config()}));
  const read = createAdmittedStandardConfiguration({getOperatorConfiguration: config, getAdmission: async () => ({checkedAtMilliseconds: NOW, scope: {kind: 'production'}, capabilities: {privateChat: true, privateCalls: true}}), now: () => NOW});
  assert.equal(requireAdmittedStandardConfiguration(read), read);
  const value = await read();
  assert.equal(value.releaseAuthorized, false); assert.equal(value.privateChatAvailable, false); assert.equal(value.privateCallsAvailable, false);
});

test('operator-all-true with no admission denies HTTP conversations, callbacks and lifecycle credentials', async () => {
  const {services, touched} = sharedServices(null);
  assert.equal((await services.standard(request('/conversations'))).status, 503);
  const account = await (await services.standard(request('/account'))).json();
  assert.equal(account.releaseAuthorized, false); assert.equal(account.privateChatAvailable, false); assert.equal(account.privateCallsAvailable, false);
  assert.notEqual((await services.policy(policyRequest())).status, 200);
  assert.equal(await services.lifecycle.readUserMetadata('@owner:matrix.example.test'), null);
  const result = await services.lifecycle.reconcile({eventID: '90000000-0000-4000-8000-000000000009', ownerID: OWNER, type: 'accountDisabled', accountVersion: 1});
  assert.equal(result.state, 'HELD'); assert.deepEqual(touched, {policy: 0, credentials: 0, provider: 0});
});

test('shared genuine-test gate filters HTTP, policy and lifecycle to exactly the two scoped fixture owners', async () => {
  const f = fixture({scope: {kind: 'owner-qa', users: [OWNER, PEER], startsAtMilliseconds: NOW - 1, expiresAtMilliseconds: NOW + 1000}, scopes: ['owner-qa']});
  const {services, touched} = sharedServices(f);
  assert.deepEqual(await (await services.standard(request('/conversations'))).json(), {peerIDs: [PEER]});
  assert.equal((await services.policy(policyRequest())).status, 200);
  assert.notEqual((await services.policy(policyRequest('@other:matrix.example.test', '!other:matrix.example.test'))).status, 200);
  assert.equal(await services.lifecycle.readUserMetadata('@other:matrix.example.test'), null);
  assert.equal(touched.credentials, 0); assert.equal(touched.provider, 0);
});

test('invalid, expired and wrong-scope admissions close all shared consumers despite operator true', async () => {
  const qa = {kind: 'owner-qa', users: [OWNER, PEER], startsAtMilliseconds: NOW - 1, expiresAtMilliseconds: NOW + 1000};
  for (const kind of ['invalid', 'expired', 'wrong-scope']) {
    const f = fixture({scope: qa, scopes: kind === 'wrong-scope' ? ['production'] : ['owner-qa']});
    if (kind === 'invalid') f.bundle.jws = f.bundle.jws.slice(0, -8) + 'AAAAAAAA';
    const {services, touched} = sharedServices(f, {now: () => kind === 'expired' ? NOW + 1000 : NOW});
    assert.equal((await services.standard(request('/conversations'))).status, 503, kind);
    assert.notEqual((await services.policy(policyRequest())).status, 200, kind);
    assert.equal(await services.lifecycle.readUserMetadata('@owner:matrix.example.test'), null, kind);
    assert.equal((await services.lifecycle.reconcile({eventID: '90000000-0000-4000-8000-000000000009', ownerID: OWNER, type: 'accountDisabled', accountVersion: 1})).state, 'HELD', kind);
    assert.deepEqual(touched, {policy: 0, credentials: 0, provider: 0}, kind);
  }
});

test('a shared services instance rechecks the owner-QA deadline and cannot cache callback availability', async () => {
  let time = NOW;
  const f = fixture({scope: {kind: 'owner-qa', users: [OWNER, PEER], startsAtMilliseconds: NOW - 1, expiresAtMilliseconds: NOW + 1000}, scopes: ['owner-qa']});
  const {services, touched} = sharedServices(f, {now: () => time});
  assert.equal((await services.policy(policyRequest())).status, 200);
  const previous = {...touched}; time += 1000;
  assert.equal((await services.standard(request('/conversations'))).status, 503);
  assert.notEqual((await services.policy(policyRequest())).status, 200);
  assert.equal(await services.lifecycle.readUserMetadata('@owner:matrix.example.test'), null);
  assert.deepEqual(touched, previous);
});

test('a stale branded proof cannot keep a shared configuration provider authorized', async () => {
  const f = fixture(), proof = await f.gate(); let time = NOW;
  const read = createAdmittedStandardConfiguration({getOperatorConfiguration: config, getAdmission: async () => proof, now: () => time});
  assert.equal((await read()).releaseAuthorized, true);
  time += 1001; assert.equal((await read()).releaseAuthorized, false);
});

test('HTTP and policy decisions cannot outlive owner-QA expiry during awaited work', async () => {
  let time = NOW;
  const f = fixture({scope: {kind: 'owner-qa', users: [OWNER, PEER], startsAtMilliseconds: NOW - 1, expiresAtMilliseconds: NOW + 1000}, scopes: ['owner-qa']});
  const http = createAdmittedStandardBridge({getOperatorConfiguration: config, getAdmission: createStandardReleaseAdmission({...f.options, now: () => time}), now: () => time,
    authenticate: async () => {time += 1000; return {ownerID: OWNER, active: true};}});
  assert.equal((await http(request('/account'))).status, 503);
  time = NOW;
  const {services} = sharedServices(f, {now: () => time, policy: {verifyAuthorization: async () => true,
    readAccountState: async ({ownerID}) => {time += 1000; return {ownerID, active: true, deleted: false, disabled: false, matrixUserIsAdmin: false, checkedAt: new Date(time).toISOString(), validUntil: new Date(time + 15_000).toISOString()};},
    readPairState: async ({ownerID, peerID, mappingRevision}) => ({ownerID, peerID, mappingRevision, ownerActive: true, peerActive: true, connectionApproved: true, blocked: false, checkedAt: new Date(time).toISOString(), validUntil: new Date(time + 15_000).toISOString()})}});
  assert.notEqual((await services.policy(policyRequest())).status, 200);
});

test('a new valid approval or changed mapping cannot upgrade an in-flight earlier request', async () => {
  for (const kind of ['approval', 'mapping']) {
    const first = fixture(), second = fixture(); let changed = false;
    const currentConfig = () => {const value = config(); if (changed && kind === 'mapping') {value.mappingRevision++; for (const room of value.conversations) room.mappingRevision++;} return value;};
    const http = createAdmittedStandardBridge({getOperatorConfiguration: currentConfig, getAdmission: async () => changed && kind === 'approval' ? second.gate() : first.gate(), now: () => NOW,
      authenticate: async () => {changed = true; return {ownerID: OWNER, active: true};}});
    assert.equal((await http(request('/account'))).status, 503, kind);
  }
});

test('no default trust, evidence or actual artifacts can enable admission', async () => {
  assert.equal(await createStandardReleaseAdmission()(), null);
  for (const key of ['getTrustConfiguration', 'readApprovalBundle', 'readActualArtifactBinding']) {
    const f = fixture(); assert.equal(await createStandardReleaseAdmission({...f.options, [key]: async () => null})(), null);
  }
});

test('fresh exact-artifact signed production evidence is admitted without exposing reports or keys', async () => {
  const f = fixture(), proof = await f.gate();
  assert.equal(proof.scope.kind, 'production'); assert.equal(proof.checkedAtMilliseconds, NOW); assert(Object.isFrozen(proof));
  assert.deepEqual(proof.artifacts, artifact());
  assert(!JSON.stringify(proof).includes('NOT A REAL')); assert(!JSON.stringify(proof).includes('BEGIN PUBLIC KEY')); assert(!('jws' in proof));
});

test('only fully specified Ed25519 with independently configured kid is accepted', async () => {
  const f = fixture();
  for (const header of [{alg: 'none', kid: f.trust.keys[0].kid, typ: 'oneway-standard-release+jws'}, {alg: 'EdDSA', kid: f.trust.keys[0].kid, typ: 'oneway-standard-release+jws'}, {alg: 'Ed25519', kid: 'untrusted', typ: 'oneway-standard-release+jws'}, {alg: 'Ed25519', kid: f.trust.keys[0].kid, typ: 'other'}, {alg: 'Ed25519', kid: f.trust.keys[0].kid, typ: 'oneway-standard-release+jws', jwk: {}}, {alg: 'Ed25519', kid: f.trust.keys[0].kid, typ: 'oneway-standard-release+jws', crit: []}]) {
    f.bundle.jws = f.encode(f.claims, header); assert.equal(await f.gate(), null);
  }
  f.bundle.jws = f.encode(f.claims); const other = fixture(); f.trust.keys[0].publicKeyPEM = other.trust.keys[0].publicKeyPEM;
  assert.equal(await f.gate(), null);
});

test('tampered signatures, encodings, duplicate JSON members and oversized approvals are rejected', async () => {
  const f = fixture(), original = f.bundle.jws;
  for (const value of [original + '=', original.split('.').slice(0, 2).join('.') + '.' + Buffer.alloc(64).toString('base64url'), 'x'.repeat(32769), f.encode(JSON.stringify(f.claims).replace('"version":1', '"version":1,"version":1')), f.encode(f.claims, '{"alg":"none","alg":"Ed25519","kid":"' + f.trust.keys[0].kid + '","typ":"oneway-standard-release+jws"}')]) {
    f.bundle.jws = value; assert.equal(await f.gate(), null);
  }
});

test('native/custom purposes, wrong audience/profile and future issuance never authorize Standard', async () => {
  const f = fixture();
  for (const patch of [{purpose: 'oneway-native-production-release'}, {audience: 'urn:oneway:native:production:v1'}, {profile: 'OneWayCustom'}, {issuedAtMilliseconds: NOW + 1}, {extra: true}]) {f.bundle.jws = f.encode({...f.claims, ...patch}); assert.equal(await f.gate(), null);}
});

test('every server/app/SDK/service/policy/profile artifact must match actual deployment evidence', async () => {
  const f = fixture();
  for (const key of Object.keys(artifact())) {
    const changed = {...artifact(), [key]: key === 'serverSourceCommit' ? '9'.repeat(40) : '9'.repeat(64)};
    f.bundle.jws = f.encode({...f.claims, artifacts: changed});
    assert.equal(await f.gate(), null);
  }
  f.bundle.jws = f.encode(f.claims);
  assert.equal(await createStandardReleaseAdmission({...f.options, readActualArtifactBinding: async () => artifact()})(), null, 'operator-provided hash strings are not actual-artifact evidence');
});

test('a changed actual artifact closes previously valid admission on the next check', async () => {
  const f = fixture(), path = join(artifactRoot, 'ios-package.ipa'), original = readFileSync(path);
  try {
    assert(await f.gate());
    writeFileSync(path, 'CHANGED DISPOSABLE APP ARTIFACT');
    assert.equal(await f.gate(), null);
    writeFileSync(path, original);
    assert(await f.gate());
  } finally {writeFileSync(path, original);}
});

test('genuine-evidence hashes, approved scope, zero open findings and permissive-only evidence are mandatory', async () => {
  const f = fixture();
  for (const patch of [{security: {...f.claims.security, approved: false}}, {security: {...f.claims.security, openCritical: 1}}, {security: {...f.claims.security, openHigh: 1}}, {security: {...f.claims.security, openMedium: 1}}, {export: {...f.claims.export, approved: false}}, {export: {...f.claims.export, scope: 'owner-qa'}}, {binaryLicensing: {...f.claims.binaryLicensing, permissiveOnly: false}}]) {f.bundle.jws = f.encode({...f.claims, ...patch}); assert.equal(await f.gate(), null);}
  f.bundle.jws = f.encode(f.claims);
  for (const name of Object.keys(f.bundle.reports)) {const previous = f.bundle.reports[name]; f.bundle.reports[name] = report('FORGED OPERATOR DOCUMENT'); assert.equal(await f.gate(), null); f.bundle.reports[name] = previous;}
});

test('bounded two-owner QA scope cannot become production or outlive two hours', async () => {
  const qa = {kind: 'owner-qa', users: [OWNER, PEER], startsAtMilliseconds: NOW - 1, expiresAtMilliseconds: NOW + 3_600_000};
  const f = fixture({scope: qa, scopes: ['owner-qa']}); assert.equal((await f.gate()).scope.kind, 'owner-qa');
  for (const patch of [{users: [OWNER, OWNER]}, {users: [OWNER, PEER, OTHER]}, {startsAtMilliseconds: NOW + 1}, {expiresAtMilliseconds: NOW}, {expiresAtMilliseconds: NOW + 7_200_000}]) {f.bundle.jws = f.encode({...f.claims, scope: {...qa, ...patch}}); assert.equal(await f.gate(), null);}
  const production = fixture({scopes: ['owner-qa']}); assert.equal(await production.gate(), null);
});

test('operator true flags without verified admission yield false metadata capabilities and closed conversations', async () => {
  const handle = host();
  const response = await handle(request('/account')), value = await response.json(); assert.equal(response.status, 200);
  assert.equal(value.releaseAuthorized, false); assert.equal(value.privateChatAvailable, false); assert.equal(value.privateCallsAvailable, false);
  for (const suffix of ['/conversations', '/conversations/' + PEER + '?operation=sendText', '/conversations/' + PEER + '?operation=callSignaling']) assert.equal((await handle(request(suffix))).status, 503);
  const invented = host({getAdmission: async () => ({scope: {kind: 'production'}, checkedAtMilliseconds: NOW, capabilities: {privateChat: true, privateCalls: true}})});
  assert.equal((await invented(request('/conversations'))).status, 503);
});

test('prepared actual host wiring defaults closed even when operator asks to enable everything', async () => {
  const handle = createOneWayStandardAdmittedHost({getOperatorConfiguration: config, authenticate: async () => ({ownerID: OWNER, active: true}), now: () => NOW});
  const metadata = await (await handle(request('/account'))).json();
  assert.equal(metadata.releaseAuthorized, false); assert.equal(metadata.privateChatAvailable, false); assert.equal(metadata.privateCallsAvailable, false);
  assert.equal((await handle(request('/conversations'))).status, 503);
});

test('admitted host intersects operator caps and refreshes the gate on every request', async () => {
  const f = fixture(), handle = host({getAdmission: f.gate});
  assert.equal((await (await handle(request('/account'))).json()).releaseAuthorized, true);
  f.trust.enabled = false;
  assert.equal((await (await handle(request('/account'))).json()).releaseAuthorized, false);
  assert.equal((await handle(request('/conversations'))).status, 503);
  f.trust.enabled = true;
  const off = host({getAdmission: f.gate, getOperatorConfiguration: () => ({...config(), privateCallsAvailable: false})});
  const caps = await (await off(request('/account'))).json(); assert.equal(caps.privateChatAvailable, true); assert.equal(caps.privateCallsAvailable, false);
});

test('QA admission filters every account and room to the exact two approved owners', async () => {
  const f = fixture({scope: {kind: 'owner-qa', users: [OWNER, PEER], startsAtMilliseconds: NOW - 1, expiresAtMilliseconds: NOW + 3_600_000}});
  const handle = host({getAdmission: f.gate});
  assert.deepEqual(await (await handle(request('/conversations'))).json(), {peerIDs: [PEER]});
  const outsider = host({getAdmission: f.gate, authenticate: async () => ({ownerID: OTHER, active: true})});
  assert.equal((await outsider(request('/account'))).status, 403);
});

test('stale verified proofs cannot be replayed through a host callback', async () => {
  const f = fixture(), proof = await f.gate(), handle = host({getAdmission: async () => proof, now: () => NOW + 1001});
  assert.equal((await (await handle(request('/account'))).json()).releaseAuthorized, false);
});

function protectedDirectory() {const root = realpathSync(mkdtempSync(join(tmpdir(), 'oneway-standard-admission-fictional-'))); chmodSync(root, 0o700); return root;}
function writeBundle(root, f) {
  writeFileSync(join(root, 'approval.jws'), f.bundle.jws, {mode: 0o600});
  for (const [name, filename] of Object.entries({security: 'security-review.pdf', export: 'export-determination.pdf', binaryLicensing: 'binary-provenance.json'})) writeFileSync(join(root, filename), f.bundle.reports[name], {mode: 0o600});
}

test('protected genuine-evidence reader rejects missing, modified, linked and permissive evidence', async () => {
  const root = protectedDirectory(), f = fixture();
  try {
    writeBundle(root, f);
    const gate = createStandardReleaseAdmission({...f.options, readApprovalBundle: async () => readProtectedStandardApproval(root)});
    assert(await gate());
    chmodSync(join(root, 'approval.jws'), 0o644); assert.equal(await gate(), null); chmodSync(join(root, 'approval.jws'), 0o600);
    const file = join(root, 'export-determination.pdf'); unlinkSync(file); symlinkSync(join(root, 'security-review.pdf'), file); assert.equal(await gate(), null);
    unlinkSync(file); writeBundle(root, f); linkSync(file, join(root, 'fictional-extra-link')); assert.equal(await gate(), null);
    unlinkSync(join(root, 'fictional-extra-link')); writeFileSync(file, report('MODIFIED EVIDENCE')); assert.equal(await gate(), null);
  } finally {rmSync(root, {recursive: true, force: true});}
});

test('actual-artifact reader computes file hashes and invalidates changed or unsafe snapshots', () => {
  const root = protectedDirectory();
  try {
    writeFileSync(join(root, 'server-source-commit.txt'), 'a'.repeat(40), {mode: 0o600});
    const names = ['server-artifact.bin', 'ios-executable.bin', 'ios-package.ipa', 'standard-sdk-manifest.json', 'homeserver-image-index.json', 'standard-policy-bundle.bin', 'standard-profile-manifest.json'];
    for (const name of names) writeFileSync(join(root, name), 'FICTIONAL ACTUAL ARTIFACT ' + name, {mode: 0o600});
    const read = createProtectedArtifactBindingReader({directory: root}), first = read();
    assert.equal(first.serverSourceCommit, 'a'.repeat(40)); assert.equal(first.iosPackageSHA256, HASH(readFileSync(join(root, 'ios-package.ipa'))));
    assert(Object.isFrozen(first));
    writeFileSync(join(root, 'ios-package.ipa'), 'CHANGED FICTIONAL ARTIFACT');
    assert.notEqual(read().iosPackageSHA256, first.iosPackageSHA256);
    chmodSync(join(root, 'ios-package.ipa'), 0o644); assert.equal(read(), null);
    assert.equal(createProtectedArtifactBindingReader()(), null);
  } finally {rmSync(root, {recursive: true, force: true});}
});


test('v2 signed fictional production and owner-QA evidence uses the full unchanged verifier and exact shared scope', async () => {
  const production = fixture({version: 2});
  assert.equal((await production.gate()).scope.kind, 'production');
  const f = fixture({version: 2, scope: {kind: 'owner-qa', users: [OWNER, PEER], startsAtMilliseconds: NOW - 1, expiresAtMilliseconds: NOW + 1000}, scopes: ['owner-qa']});
  const {services, touched} = sharedServices(f);
  assert.deepEqual(await (await services.standard(request('/conversations'))).json(), {peerIDs: [PEER]});
  assert.equal((await services.policy(policyRequest())).status, 200);
  assert.notEqual((await services.policy(policyRequest('@other:matrix.example.test', '!other:matrix.example.test'))).status, 200);
  assert.equal(await services.lifecycle.readUserMetadata('@other:matrix.example.test'), null);
  assert.equal(touched.credentials, 0); assert.equal(touched.provider, 0);
});

test('v1 keeps permissive-only meaning and cannot consume a v2 licensing shape or silently convert versions', async () => {
  const old = fixture(), reviewed = fixture({version: 2});
  assert(await old.gate()); assert(await reviewed.gate());
  for (const claims of [{...old.claims, binaryLicensing: reviewed.claims.binaryLicensing}, {...reviewed.claims, binaryLicensing: old.claims.binaryLicensing}, {...reviewed.claims, version: 3}]) {
    old.bundle.jws = old.encode(claims); assert.equal(await old.gate(), null);
  }
  old.bundle.jws = old.encode({...old.claims, binaryLicensing: {...old.claims.binaryLicensing, permissiveOnly: false}});
  assert.equal(await old.gate(), null);
});

test('v2 requires exact reviewed-MPL policy, approved obligations and bound report without missing/extra fields', async () => {
  const f = fixture({version: 2}), original = f.claims.binaryLicensing;
  const changes = [{approved: false}, {obligationsSatisfied: false}, {policy: 'permissive-only'}, {policy: 'unreviewed-copyleft'}, {scope: 'owner-qa'}, {reportSHA256: '0'.repeat(64)}, {permissiveOnly: true}];
  for (const patch of changes) {f.bundle.jws = f.encode({...f.claims, binaryLicensing: {...original, ...patch}}); assert.equal(await f.gate(), null);}
  for (const key of Object.keys(original)) {const missing = {...original}; delete missing[key]; f.bundle.jws = f.encode({...f.claims, binaryLicensing: missing}); assert.equal(await f.gate(), null);}
});

test('v2 preserves security/export approval, exact scope and zero-open-finding requirements', async () => {
  const f = fixture({version: 2});
  for (const patch of [{security: {...f.claims.security, approved: false}}, ...['openCritical', 'openHigh', 'openMedium'].map(key => ({security: {...f.claims.security, [key]: 1}})), {security: {...f.claims.security, scope: 'owner-qa'}}, {export: {...f.claims.export, approved: false}}, {export: {...f.claims.export, scope: 'owner-qa'}}]) {
    f.bundle.jws = f.encode({...f.claims, ...patch}); assert.equal(await f.gate(), null);
  }
});

test('v2 keeps all eight actual artifact bindings and three report hashes mandatory', async () => {
  const f = fixture({version: 2});
  for (const key of Object.keys(artifact())) {
    f.bundle.jws = f.encode({...f.claims, artifacts: {...artifact(), [key]: key === 'serverSourceCommit' ? '9'.repeat(40) : '9'.repeat(64)}});
    assert.equal(await f.gate(), null);
  }
  f.bundle.jws = f.encode(f.claims);
  for (const key of Object.keys(f.bundle.reports)) {const previous = f.bundle.reports[key]; f.bundle.reports[key] = report('UNMATCHED FICTIONAL REPORT'); assert.equal(await f.gate(), null); f.bundle.reports[key] = previous;}
});

test('v2 cannot bypass trusted key scope, invalid signature or current trust disablement', async () => {
  const f = fixture({version: 2}); assert(await f.gate());
  f.trust.keys[0].approvedScopes = ['owner-qa']; assert.equal(await f.gate(), null);
  f.trust.keys[0].approvedScopes = ['production']; f.trust.enabled = false; assert.equal(await f.gate(), null);
  f.trust.enabled = true; f.bundle.jws = f.bundle.jws.slice(0, -8) + 'AAAAAAAA'; assert.equal(await f.gate(), null);
});

test('v2 retains exact two-owner maximum, two-hour ceiling and awaited expiry closure', async () => {
  const qa = {kind: 'owner-qa', users: [OWNER, PEER], startsAtMilliseconds: NOW - 1, expiresAtMilliseconds: NOW + 1000};
  const f = fixture({version: 2, scope: qa, scopes: ['owner-qa']});
  for (const patch of [{users: [OWNER, OWNER]}, {users: [OWNER, PEER, OTHER]}, {startsAtMilliseconds: NOW + 1}, {expiresAtMilliseconds: NOW}, {expiresAtMilliseconds: NOW + 7200000}]) {
    f.bundle.jws = f.encode({...f.claims, scope: {...qa, ...patch}}); assert.equal(await f.gate(), null);
  }
  f.bundle.jws = f.encode(f.claims); let time = NOW;
  const http = createAdmittedStandardBridge({getOperatorConfiguration: config, getAdmission: createStandardReleaseAdmission({...f.options, now: () => time}), now: () => time,
    authenticate: async () => {time += 1000; return {ownerID: OWNER, active: true};}});
  assert.equal((await http(request('/account'))).status, 503);
});

test('v2 signed fixture does not override operator-disabled capabilities or missing trust', async () => {
  const f = fixture({version: 2});
  const http = host({getAdmission: f.gate, getOperatorConfiguration: () => ({...config(), privateCallsAvailable: false})});
  const metadata = await (await http(request('/account'))).json();
  assert.equal(metadata.privateChatAvailable, true); assert.equal(metadata.privateCallsAvailable, false);
  const missing = sharedServices(null); assert.equal((await missing.services.standard(request('/conversations'))).status, 503);
  assert.deepEqual(missing.touched, {policy: 0, credentials: 0, provider: 0});
});
