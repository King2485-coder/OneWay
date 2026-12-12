// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { PrismaClient } from '@prisma/client';
import { MusicWorkspace, MusicWorkspaceError, MUSIC_FINANCIAL_CONTROLS, type MusicAssetRecord, type MusicRelease, type MusicTrack, type VerifiedMusicEntitlement } from '../src/services/music/MusicWorkspace';
import { decryptJson, encryptJson } from '../src/services/privacy/EncryptionService';
import { MUSIC_PRIVATE_TEST_MAX_MS, MUSIC_PRIVATE_TEST_MONEY_FLAGS, readMusicPrivateTestPolicy } from '../src/services/music/MusicPrivateTestAccess';

const folder = mkdtempSync(join(tmpdir(), 'oneway-music-workspace-'));
const database = 'file:' + join(folder, 'synthetic.db');
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = database;
process.env.FIELD_ENCRYPTION_ENABLED = 'true';
process.env.FIELD_ENCRYPTION_MASTER_KEY_BASE64 = randomBytes(32).toString('base64');
const db = new PrismaClient({ datasources: { db: { url: database } } });
const metadata = new Map<string, MusicAssetRecord>();
const assets = { async lookup(owner: string, assetId: string) { const a = metadata.get(assetId); return a?.ownerId === owner ? structuredClone(a) : null; } };
const BASE = Date.parse('2026-12-12T12:00:00.000Z');
const ctx = (domain: string, id: string, owner: string) => ({ domain: 'OneWay.Music.' + domain + '.1', id, owner, field: 'state' });
const error = (status: number, code?: string) => (e: unknown) => e instanceof MusicWorkspaceError && e.status === status && (!code || e.code === code);
async function user() { const id = randomUUID(); await db.user.create({ data: { id, displayName: 'Fictional music tester' } }); return id; }
async function fixture() {
  const owner = await user(), reviewer = await user(), viewer = await user();
  const reviewers = new Set([reviewer]), admitted = new Set([owner, viewer, reviewer]);
  let clock = BASE;
  const options = { enabled: true, reviewerIds: reviewers, pilotUserIds: admitted, clock: () => clock };
  const service = new MusicWorkspace(db, assets, options);
  const asset = (kind: MusicAssetRecord['kind'], overrides: Partial<MusicAssetRecord> = {}) => {
    const a: MusicAssetRecord = { id: randomUUID(), ownerId: owner, kind, state: 'ready', duration: kind === 'audio' ? 120 : null, ...overrides };
    metadata.set(a.id, a); return a.id;
  };
  const track = (): MusicTrack => ({
    id: randomUUID(), title: 'Original fictional single', audioAssetId: asset('audio'),
    recordingOwner: 'Private recording rightsholder', compositionOwner: 'Private composition rightsholder',
    recordingEvidenceId: asset('evidence'), compositionEvidenceId: asset('evidence'), recordingAuthority: true, compositionAuthority: true,
    grants: { host: true, preview: true, download: true, playback: true }, previewStart: 12, previewDuration: 15,
    startsOn: '2026-12-12', endsOn: null, territory: 'US', thirdParty: false,
  });
  const save = (r: MusicRelease, patch: Partial<MusicRelease> = {}) => {
    const v = { ...r, ...patch };
    return service.saveRelease(owner, r.id, { revision: r.revision, title: v.title, kind: v.kind, priceMinor: v.priceMinor, artworkAssetId: v.artworkAssetId, tracks: v.tracks });
  };
  const draft = async (tracks = [track()]) => {
    await service.saveArtist(owner, { revision: 0, name: 'Fictional Artist', bio: 'Private unreleased artist bio', genre: 'Soul' });
    const r = await service.createRelease(owner, { id: randomUUID() });
    return save(r, { title: 'Original release', kind: 'single', priceMinor: 150, artworkAssetId: asset('artwork'), tracks });
  };
  const reviewed = async () => {
    let r = await draft(); r = await service.submit(owner, r.id, { revision: r.revision });
    return service.decide(reviewer, r.id, { revision: r.revision, decision: 'approve', note: 'Checked both private recording/composition agreements, U.S. scope, licensed preview, download and playback uses.' });
  };
  const published = async () => { const r = await reviewed(); return service.publish(owner, r.id, { revision: r.revision }); };
  return { owner, reviewer, viewer, reviewers, admitted, options, service, asset, track, save, draft, reviewed, published, now: (time: number) => { clock = time; } };
}
before(async () => {
  writeFileSync(join(folder, 'synthetic.db'), '');
  const result = spawnSync(process.execPath, [resolve('node_modules/prisma/build/index.js'), 'db', 'push', '--skip-generate', '--schema', 'prisma/schema.prisma'], { env: process.env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});
after(async () => { await db.$disconnect(); rmSync(folder, { recursive: true, force: true }); });

test('feature and financial gates default closed, including empty admission and missing accounts', async () => {
  const owner = await user(), service = new MusicWorkspace(db, assets);
  const old = process.env.ONEWAY_MUSIC_ENABLED; delete process.env.ONEWAY_MUSIC_ENABLED;
  try {
    assert.deepEqual(await service.workspace(owner), { enabled: false, reviewer: false, artist: null, releases: [], financialControls: MUSIC_FINANCIAL_CONTROLS });
    await assert.rejects(service.createRelease(owner, { id: randomUUID() }), error(503, 'music_disabled'));
  } finally { if (old === undefined) delete process.env.ONEWAY_MUSIC_ENABLED; else process.env.ONEWAY_MUSIC_ENABLED = old; }
  const restricted = new MusicWorkspace(db, assets, { enabled: true, pilotUserIds: new Set(), reviewerIds: new Set() });
  await assert.rejects(restricted.workspace(owner), error(403, 'music_pilot_not_admitted'));
  await assert.rejects(restricted.workspace(randomUUID()), error(403, 'music_account_unavailable'));
  assert.ok(Object.isFrozen(MUSIC_FINANCIAL_CONTROLS));
  assert.deepEqual(MUSIC_FINANCIAL_CONTROLS, { checkout: false, payouts: false, realTransfers: false });
});

test('enabling music without explicit pilot participants does not admit all users', async () => {
  const owner = await user(), reviewer = await user();
  const previous = process.env.ONEWAY_MUSIC_PILOT_USER_IDS;
  delete process.env.ONEWAY_MUSIC_PILOT_USER_IDS;
  try {
    const service = new MusicWorkspace(db, assets, { enabled: true, reviewerIds: new Set([reviewer]) });
    await assert.rejects(service.workspace(owner), error(403, 'music_pilot_not_admitted'));
    assert.equal((await service.workspace(reviewer)).reviewer, true);
    process.env.ONEWAY_MUSIC_PILOT_USER_IDS = '';
    await assert.rejects(service.workspace(owner), error(403, 'music_pilot_not_admitted'));
    process.env.ONEWAY_MUSIC_PILOT_USER_IDS = owner;
    assert.equal((await service.workspace(owner)).enabled, true);
    const trustedOverride = new MusicWorkspace(db, assets, { enabled: true, pilotUserIds: null, reviewerIds: new Set() });
    assert.equal((await trustedOverride.workspace(owner)).enabled, true);
  } finally {
    if (previous === undefined) delete process.env.ONEWAY_MUSIC_PILOT_USER_IDS;
    else process.env.ONEWAY_MUSIC_PILOT_USER_IDS = previous;
  }
});

test('profile and drafts persist encrypted, creation is owner-idempotent and cross-owner isolated', async () => {
  const f = await fixture(), r = await f.draft();
  const restarted = new MusicWorkspace(db, assets, f.options);
  const workspace = await restarted.workspace(f.owner);
  assert.equal(workspace.artist?.name, 'Fictional Artist'); assert.equal(workspace.releases[0].id, r.id);
  assert.equal((await restarted.createRelease(f.owner, { id: r.id })).revision, r.revision);
  assert.deepEqual((await restarted.workspace(f.viewer)).releases, []);
  await assert.rejects(restarted.createRelease(f.viewer, { id: r.id }), error(404));
  await assert.rejects(restarted.saveRelease(f.viewer, r.id, { revision: r.revision, title: r.title, kind: r.kind, priceMinor: 150, artworkAssetId: null, tracks: [] }), error(404));
  const rows = await db.$queryRawUnsafe<any[]>('SELECT "sealedState" FROM "MusicReleaseV1" WHERE "id"=?', r.id);
  assert.equal(rows[0].sealedState.includes('Private recording rightsholder'), false);
  assert.equal(rows[0].sealedState.includes('Original release'), false);
  const artists = await db.$queryRawUnsafe<any[]>('SELECT "sealedState" FROM "MusicArtistV1" WHERE "ownerId"=?', f.owner);
  assert.equal(artists[0].sealedState.includes('Private unreleased artist bio'), false);
  await assert.rejects(f.service.saveArtist(f.owner, { revision: 0, name: 'Changed', bio: '', genre: 'Soul' }), error(409, 'music_revision_conflict'));
});

test('strict DTOs reject client ownership, reviewer, approval, entitlement and unknown nested fields', async () => {
  const f = await fixture(), r = await f.draft();
  for (const extra of [{ ownerId: f.viewer }, { status: 'published' }, { reviewer: true }, { approval: true }, { entitlement: true }]) {
    await assert.rejects(f.service.saveRelease(f.owner, r.id, { revision: r.revision, title: r.title, kind: r.kind, priceMinor: 150, artworkAssetId: r.artworkAssetId, tracks: r.tracks, ...extra }), error(400));
  }
  await assert.rejects(f.service.saveArtist(f.owner, { revision: 1, name: 'Artist', bio: '', genre: 'Soul', role: 'reviewer' }), error(400));
  await assert.rejects(f.save(r, { tracks: [{ ...r.tracks[0], grants: { ...r.tracks[0].grants, approved: true } } as MusicTrack] }), error(400));
  await assert.rejects(f.save(r, { tracks: [{ ...r.tracks[0], id: r.tracks[0].id.toUpperCase() }] }), error(400));
  await assert.rejects(f.save(r, { tracks: [r.tracks[0], r.tracks[0]] }), error(400, 'music_duplicate_track'));
  for (const priceMinor of [0, 0.001, 1.5, 19901, Number.NaN]) await assert.rejects(f.save(r, { priceMinor }), error(400));
});

test('atomic optimistic revisions permit one concurrent writer and reject stale edits', async () => {
  const f = await fixture(), r = await f.draft(), second = new PrismaClient({ datasources: { db: { url: database } } });
  try {
    const restarted = new MusicWorkspace(second, assets, f.options);
    const packet = { revision: r.revision, title: 'Concurrent title', kind: r.kind, priceMinor: r.priceMinor, artworkAssetId: r.artworkAssetId, tracks: r.tracks };
    const results = await Promise.allSettled([f.service.saveRelease(f.owner, r.id, packet), restarted.saveRelease(f.owner, r.id, packet)]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    const rejected = results.find(r => r.status === 'rejected') as PromiseRejectedResult;
    assert.ok(error(409, 'music_revision_conflict')(rejected.reason));
    assert.equal((await f.service.workspace(f.owner)).releases[0].revision, r.revision + 1);
  } finally { await second.$disconnect(); }
});

test('unfinished rights stay private; foreign, unready and wrong-kind asset references fail closed', async () => {
  const f = await fixture(), r = await f.draft();
  const incomplete = await f.save(r, { tracks: [{ ...r.tracks[0], recordingEvidenceId: null, recordingAuthority: false }] });
  await assert.rejects(f.service.submit(f.owner, r.id, { revision: incomplete.revision }), error(409, 'music_rights_incomplete'));
  assert.equal((await f.service.catalog(f.viewer)).releases.length, 0);
  const foreign = f.asset('evidence', { ownerId: f.viewer }), unready = f.asset('evidence', { state: 'uploading' }), wrongKind = f.asset('artwork');
  for (const evidence of [foreign, wrongKind]) await assert.rejects(f.save(incomplete, { tracks: [{ ...r.tracks[0], recordingEvidenceId: evidence }] }), error(400, 'music_asset_not_owned'));
  await assert.rejects(f.save(incomplete, { tracks: [{ ...r.tracks[0], recordingEvidenceId: unready }] }), error(409, 'music_asset_not_ready'));
  await assert.rejects(f.save(incomplete, { artworkAssetId: f.asset('artwork', { ownerId: f.viewer }) }), error(400));
  await assert.rejects(f.save(incomplete, { tracks: [{ ...r.tracks[0], previewStart: 115, previewDuration: 10 }] }), error(400, 'music_preview_out_of_bounds'));
});

test('every offered right, third-party hold and album track must pass independent evidence gates', async () => {
  for (const field of ['recordingOwner', 'compositionOwner', 'recordingEvidenceId', 'compositionEvidenceId', 'recordingAuthority', 'compositionAuthority', 'thirdParty', 'host', 'preview', 'download', 'playback']) {
    const f = await fixture(), r = await f.draft(), t = structuredClone(r.tracks[0]);
    if (field in t.grants) (t.grants as any)[field] = false;
    else if (field === 'thirdParty') t.thirdParty = true;
    else (t as any)[field] = field.endsWith('Id') ? null : field.endsWith('Authority') ? false : '';
    const changed = await f.save(r, { tracks: [t] });
    await assert.rejects(f.service.submit(f.owner, r.id, { revision: changed.revision }), error(409, 'music_rights_incomplete'), field);
  }
  const f = await fixture(), r = await f.draft();
  const two = await f.save(r, { tracks: [...r.tracks, f.track()] });
  await assert.rejects(f.service.submit(f.owner, r.id, { revision: two.revision }), error(409));
  const none = await f.save(two, { kind: 'album', tracks: [] });
  await assert.rejects(f.service.submit(f.owner, r.id, { revision: none.revision }), error(409));
});

test('only a server-allowlisted separate reviewer can inspect submitted evidence and approve', async () => {
  const f = await fixture(); let r = await f.draft();
  await assert.rejects(f.service.reviews(f.viewer), error(403, 'music_reviewer_required'));
  assert.equal(await f.service.reviewerAssetOwner(f.reviewer, r.tracks[0].recordingEvidenceId!), null);
  await assert.rejects(f.service.decide(f.reviewer, r.id, { revision: r.revision, decision: 'approve', note: 'Checked' }), error(409, 'music_invalid_transition'));
  r = await f.service.submit(f.owner, r.id, { revision: r.revision });
  assert.ok((await f.service.reviews(f.reviewer)).releases.some(x => x.id === r.id));
  assert.equal(await f.service.reviewerAssetOwner(f.reviewer, r.tracks[0].recordingEvidenceId!), f.owner);
  assert.equal(await f.service.reviewerAssetOwner(f.reviewer, f.asset('evidence')), null);
  f.reviewers.add(f.owner);
  assert.equal((await f.service.reviews(f.owner)).releases.length, 0);
  await assert.rejects(f.service.decide(f.owner, r.id, { revision: r.revision, decision: 'approve', note: 'Self review' }), error(403, 'music_self_review_forbidden'));
  await assert.rejects(f.service.decide(f.viewer, r.id, { revision: r.revision, decision: 'approve', note: 'Forged role' }), error(403));
  await assert.rejects(f.service.decide(f.reviewer, r.id, { revision: r.revision, decision: 'approve', note: ' ' }), error(400));
  r = await f.service.decide(f.reviewer, r.id, { revision: r.revision, decision: 'approve', note: 'Private reviewed recording and composition evidence; permitted uses and U.S. dates checked.' });
  assert.equal(r.status, 'approved');
  assert.equal((await f.service.catalog(f.viewer)).releases.length, 0);
  assert.equal(await f.service.reviewerAssetOwner(f.reviewer, r.tracks[0].recordingEvidenceId!), null);
  const rows = await db.$queryRawUnsafe<any[]>('SELECT * FROM "MusicReleaseV1" WHERE "id"=?', r.id);
  const privateState = decryptJson<any>(rows[0].sealedState, ctx('Release', r.id, f.owner));
  assert.equal(privateState.approval.reviewerId, f.reviewer);
  assert.equal(privateState.approval.contentRevision, privateState.contentRevision);
  const audit = await db.$queryRawUnsafe<any[]>('SELECT * FROM "MusicAuditV1" WHERE "releaseId"=?', r.id);
  assert.ok(audit.length >= 4);
  assert.ok(audit.every(x => !x.sealedState.includes('Private reviewed')));
  assert.ok(audit.map(x => decryptJson<any>(x.sealedState, ctx('Audit', x.id, f.owner))).some(x => x.actorId === f.reviewer && x.action === 'approved'));
});

test('request changes requires correction and resubmission; any later edit invalidates publication', async () => {
  const f = await fixture(); let r = await f.draft();
  r = await f.service.submit(f.owner, r.id, { revision: r.revision });
  r = await f.service.decide(f.reviewer, r.id, { revision: r.revision, decision: 'changes', note: 'Clarify recording authority.' });
  assert.equal(r.status, 'needs_changes');
  await assert.rejects(f.service.decide(f.reviewer, r.id, { revision: r.revision, decision: 'approve', note: 'Now approved' }), error(409));
  r = await f.save(r, { title: 'Corrected release' });
  r = await f.service.submit(f.owner, r.id, { revision: r.revision });
  r = await f.service.decide(f.reviewer, r.id, { revision: r.revision, decision: 'approve', note: 'Corrected authority reviewed with composition and all uses.' });
  const approvedRevision = r.revision;
  r = await f.service.publish(f.owner, r.id, { revision: r.revision });
  assert.equal(r.status, 'published');
  await assert.rejects(f.service.publish(f.owner, r.id, { revision: approvedRevision }), error(409, 'music_revision_conflict'));
  assert.ok((await f.service.catalog(f.viewer)).releases.some(x => x.id === r.id));
  r = await f.save(r, { title: 'Unreviewed new title' });
  assert.equal(r.status, 'draft');
  assert.equal((await f.service.catalog(f.viewer)).releases.length, 0);
  await assert.rejects(f.service.publish(f.owner, r.id, { revision: r.revision }), error(409, 'music_approval_required'));
  await assert.rejects(f.service.resolvePreview(f.viewer, r.id, r.tracks[0].id), error(404));
});

test('catalog and media reads expose only published active rights and never private review/evidence', async () => {
  const f = await fixture(), r = await f.published();
  const c = await f.service.catalog(f.viewer), safe = c.releases.find(x => x.id === r.id)!;
  assert.ok(safe);
  const serialized = JSON.stringify(safe);
  for (const value of ['recordingOwner', 'compositionOwner', 'recordingEvidenceId', 'compositionEvidenceId', 'recordingAuthority', 'compositionAuthority', 'reviewNote', 'Private recording rightsholder', r.tracks[0].recordingEvidenceId!, r.tracks[0].compositionEvidenceId!]) assert.equal(serialized.includes(value), false, value);
  assert.equal(safe.tracks[0].audioAssetId, null);
  assert.deepEqual(await f.service.resolvePreview(f.viewer, r.id, r.tracks[0].id), { ownerId: f.owner, audioAssetId: r.tracks[0].audioAssetId, previewStart: 12, previewDuration: 15 });
  assert.deepEqual(await f.service.resolveCatalogArtwork(f.viewer, r.id), { ownerId: f.owner, artworkAssetId: r.artworkAssetId });
  await assert.rejects(f.service.resolvePreview(f.viewer, r.id, randomUUID()), error(404));
  f.reviewers.clear();
  assert.equal((await f.service.catalog(f.viewer)).releases.some(x => x.id === r.id), false);
  await assert.rejects(f.service.resolvePreview(f.viewer, r.id, r.tracks[0].id), error(404));
});

test('UTC expiry, future start, malformed days and owner disabling fail closed', async () => {
  const f = await fixture(); let r = await f.draft();
  await assert.rejects(f.save(r, { tracks: [{ ...r.tracks[0], startsOn: '2026-02-31' }] }), error(400, 'music_invalid_dates'));
  r = await f.save(r, { tracks: [{ ...r.tracks[0], startsOn: '2026-12-13', endsOn: '2026-12-14' }] });
  r = await f.service.submit(f.owner, r.id, { revision: r.revision });
  r = await f.service.decide(f.reviewer, r.id, { revision: r.revision, decision: 'approve', note: 'Future U.S. dates and both rights chains reviewed.' });
  await assert.rejects(f.service.publish(f.owner, r.id, { revision: r.revision }), error(409, 'music_publication_blocked'));
  f.now(Date.parse('2026-12-13T00:00:00Z')); r = await f.service.publish(f.owner, r.id, { revision: r.revision });
  assert.ok((await f.service.catalog(f.viewer)).releases.some(x => x.id === r.id));
  f.now(Date.parse('2026-12-15T00:00:00Z'));
  assert.equal((await f.service.catalog(f.viewer)).releases.some(x => x.id === r.id), false);
  await assert.rejects(f.service.resolvePreview(f.viewer, r.id, r.tracks[0].id), error(404));
  const g = await fixture(), published = await g.published();
  await db.user.update({ where: { id: g.owner }, data: { loginDisabledAt: new Date(BASE) } });
  assert.equal((await g.service.catalog(g.viewer)).releases.some(x => x.id === published.id), false);
  await assert.rejects(g.service.workspace(g.owner), error(403));
});

async function seedPurchase(userId: string, r: MusicRelease, patch: Partial<VerifiedMusicEntitlement> = {}) {
  const entitlement: VerifiedMusicEntitlement = { userId, releaseId: r.id, releaseRevision: r.revision, verified: true, revokedAt: null, receipt: { id: randomUUID(), createdAt: new Date(BASE).toISOString(), currency: 'USD', totalMinor: r.priceMinor }, ...patch };
  await db.$executeRawUnsafe('INSERT INTO "MusicPurchaseEntitlementV1" ("id","userId","releaseId","sealedState") VALUES (?,?,?,?)', entitlement.receipt.id, userId, r.id, encryptJson({ version: 1, entitlement }, ctx('PurchaseEntitlement', entitlement.receipt.id, userId)));
  return entitlement;
}
test('My Music is empty without verified server records; durable purchase reads survive restart and honor revocation', async () => {
  const f = await fixture(), r = await f.published();
  assert.deepEqual(await f.service.library(f.viewer), { items: [] });
  await assert.rejects(f.service.resolveLibraryAudio(f.viewer, r.id, r.tracks[0].id, false), error(404, 'music_entitlement_required'));
  const e = await seedPurchase(f.viewer, r);
  const restarted = new PrismaClient({ datasources: { db: { url: database } } });
  try {
    const service = new MusicWorkspace(restarted, assets, f.options), library = await service.library(f.viewer);
    assert.equal(library.items.length, 1); assert.equal(library.items[0].receipt.id, e.receipt.id); assert.equal(library.items[0].playbackAllowed, true); assert.equal(library.items[0].downloadAllowed, true);
    assert.deepEqual(await service.resolveLibraryAudio(f.viewer, r.id, r.tracks[0].id, true), { ownerId: f.owner, audioAssetId: r.tracks[0].audioAssetId });
    assert.deepEqual(await service.resolveLibraryArtwork(f.viewer, r.id), { ownerId: f.owner, artworkAssetId: r.artworkAssetId });
    assert.deepEqual(await service.library(f.owner), { items: [] });
    const raw = (await db.$queryRawUnsafe<any[]>('SELECT * FROM "MusicPurchaseEntitlementV1" WHERE "id"=?', e.receipt.id))[0];
    assert.equal(raw.sealedState.includes('"verified"'), false); assert.equal(raw.sealedState.includes('"totalMinor"'), false);
    await db.$executeRawUnsafe('UPDATE "MusicPurchaseEntitlementV1" SET "sealedState"=? WHERE "id"=?', encryptJson({ version: 1, entitlement: { ...e, revokedAt: new Date(BASE).toISOString() } }, ctx('PurchaseEntitlement', e.receipt.id, f.viewer)), e.receipt.id);
    assert.deepEqual(await service.library(f.viewer), { items: [] });
    await assert.rejects(service.resolveLibraryAudio(f.viewer, r.id, r.tracks[0].id, false), error(404));
  } finally { await restarted.$disconnect(); }
});

test('an earlier purchase cannot expose a newly edited private draft or authorize its audio', async () => {
  const f = await fixture(), r = await f.published(); await seedPurchase(f.viewer, r);
  const draft = await f.save(r, { title: 'Secret next release', tracks: [f.track()] });
  assert.deepEqual(await f.service.library(f.viewer), { items: [] });
  await assert.rejects(f.service.resolveLibraryAudio(f.viewer, draft.id, draft.tracks[0].id, true), error(404));
});

test('account deletion cascades private profile, releases, audit and purchase records', async () => {
  const f = await fixture(), r = await f.published(); const e = await seedPurchase(f.viewer, r);
  await db.user.delete({ where: { id: f.owner } });
  for (const table of ['MusicArtistV1', 'MusicReleaseV1', 'MusicAuditV1']) assert.equal((await db.$queryRawUnsafe<any[]>('SELECT * FROM "' + table + '" WHERE "ownerId"=?', f.owner)).length, 0);
  assert.equal((await db.$queryRawUnsafe<any[]>('SELECT * FROM "MusicPurchaseEntitlementV1" WHERE "id"=?', e.receipt.id)).length, 0);
  assert.deepEqual(await f.service.library(f.viewer), { items: [] });
});

test('tampered or ciphertext-swapped state fails closed without disclosing private content', async () => {
  const f = await fixture(), r = await f.draft();
  await db.$executeRawUnsafe('UPDATE "MusicReleaseV1" SET "sealedState"=? WHERE "id"=?', JSON.stringify({ private: 'untrusted plaintext' }), r.id);
  await assert.rejects(f.service.workspace(f.owner), error(503, 'music_state_unavailable'));
  const g = await fixture(), valid = await g.draft(), h = await fixture(), target = await h.draft();
  const row = (await db.$queryRawUnsafe<any[]>('SELECT "sealedState" FROM "MusicReleaseV1" WHERE "id"=?', valid.id))[0];
  await db.$executeRawUnsafe('UPDATE "MusicReleaseV1" SET "sealedState"=? WHERE "id"=?', row.sealedState, target.id);
  await assert.rejects(h.service.workspace(h.owner), error(503));
});

test('disabled field encryption cannot persist even when feature admission is enabled', async () => {
  const owner = randomUUID();
  const script = [
    'const {PrismaClient}=require("@prisma/client");',
    'const {MusicWorkspace}=require("./src/services/music/MusicWorkspace.ts");',
    'const db=new PrismaClient();',
    'new MusicWorkspace(db,{lookup:async()=>null},{enabled:true}).workspace(' + JSON.stringify(owner) + ')',
    '.then(()=>{process.exitCode=1},e=>{if(e.code!=="music_encryption_required")throw e;console.log(e.code)})',
    '.finally(()=>db.$disconnect());',
  ].join('');
  const result = spawnSync(process.execPath, ['--import', 'tsx', '-e', script], { env: { ...process.env, FIELD_ENCRYPTION_ENABLED: 'false' }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'music_encryption_required');
});

test('an incompatible preexisting SQLite table fails closed rather than writing plaintext', async () => {
  const conflict = new PrismaClient({ datasources: { db: { url: 'file:' + join(folder, 'schema-conflict.db') } } });
  try {
    await conflict.$executeRawUnsafe('CREATE TABLE "MusicArtistV1" ("ownerId" TEXT PRIMARY KEY,"plaintext" TEXT)');
    const service = new MusicWorkspace(conflict, assets, { enabled: true });
    await assert.rejects(service.workspace(randomUUID()), error(503, 'music_schema_conflict'));
    assert.equal((await conflict.$queryRawUnsafe<any[]>('SELECT * FROM "MusicArtistV1"')).length, 0);
  } finally { await conflict.$disconnect(); }
});

test('a stale reviewer decision cannot overwrite a concurrent owner correction', async () => {
  const f = await fixture(); let r = await f.draft();
  r = await f.service.submit(f.owner, r.id, { revision: r.revision });
  const correction = await f.save(r, { tracks: [{ ...r.tracks[0], thirdParty: true }] });
  await assert.rejects(f.service.decide(f.reviewer, r.id, { revision: r.revision, decision: 'approve', note: 'Stale old review' }), error(409, 'music_revision_conflict'));
  const current = (await f.service.workspace(f.owner)).releases.find(x => x.id === r.id)!;
  assert.equal(current.revision, correction.revision); assert.equal(current.status, 'draft'); assert.equal(current.tracks[0].thirdParty, true);
  await assert.rejects(f.service.publish(f.owner, r.id, { revision: current.revision }), error(409));
});

test('buyer deletion cascades its purchases and never deletes the artist release', async () => {
  const f = await fixture(), r = await f.published(), e = await seedPurchase(f.viewer, r);
  await db.user.delete({ where: { id: f.viewer } });
  assert.equal((await db.$queryRawUnsafe<any[]>('SELECT * FROM "MusicPurchaseEntitlementV1" WHERE "id"=?', e.receipt.id)).length, 0);
  assert.equal((await db.$queryRawUnsafe<any[]>('SELECT * FROM "MusicReleaseV1" WHERE "id"=?', r.id)).length, 1);
});

test('purchase ciphertext is owner-bound and corrupted records cannot unlock media', async () => {
  const f = await fixture(), r = await f.published(), e = await seedPurchase(f.viewer, r);
  await db.$executeRawUnsafe('UPDATE "MusicPurchaseEntitlementV1" SET "sealedState"=? WHERE "id"=?', '{"verified":true}', e.receipt.id);
  await assert.rejects(f.service.library(f.viewer), error(503, 'music_entitlements_unavailable'));
  await assert.rejects(f.service.resolveLibraryAudio(f.viewer, r.id, r.tracks[0].id, true), error(503, 'music_entitlements_unavailable'));
});

async function privatePolicyFixture(f: Awaited<ReturnType<typeof fixture>>, r: MusicRelease, work: (policy: any) => Promise<void>) {
  const keys = ['ONEWAY_MUSIC_PRIVATE_TEST_ACCESS_ENABLED', 'ONEWAY_MUSIC_PRIVATE_TEST_ACCESS_JSON', ...MUSIC_PRIVATE_TEST_MONEY_FLAGS];
  const previous = new Map(keys.map(key => [key, process.env[key]]));
  const row = (await db.$queryRawUnsafe<any[]>('SELECT "sealedState" FROM "MusicReleaseV1" WHERE "id"=?', r.id))[0];
  const state = decryptJson<any>(row.sealedState, ctx('Release', r.id, r.ownerId));
  const policy = { version: 1, id: randomUUID(), userIds: [f.owner, f.reviewer], releaseId: r.id, releaseRevision: r.revision,
    contentRevision: state.contentRevision, issuedAt: new Date(BASE).toISOString(), expiresAt: new Date(BASE + MUSIC_PRIVATE_TEST_MAX_MS).toISOString() };
  process.env.ONEWAY_MUSIC_PRIVATE_TEST_ACCESS_ENABLED = 'true';
  for (const key of MUSIC_PRIVATE_TEST_MONEY_FLAGS) process.env[key] = 'false';
  process.env.ONEWAY_MUSIC_PRIVATE_TEST_ACCESS_JSON = JSON.stringify(policy);
  try { await work(policy); }
  finally { for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value; }
}

test('private listening access is separate from purchases, exact-account scoped and never creates receipts or purchase rows', async () => {
  const f = await fixture(), r = await f.published();
  const purchaseRowsBefore = (await db.$queryRawUnsafe<any[]>('SELECT * FROM "MusicPurchaseEntitlementV1"')).length;
  await privatePolicyFixture(f, r, async policy => {
    for (const member of [f.owner, f.reviewer]) {
      const library = await f.service.library(member); assert.equal(library.items.length, 1);
      const item = library.items[0]; assert.equal(item.receipt, null); assert.deepEqual(item.privateTestAccess, { expiresAt: policy.expiresAt });
      assert.equal(item.playbackAllowed, true); assert.equal(item.downloadAllowed, true);
      const expected = { ownerId: f.owner, audioAssetId: r.tracks[0].audioAssetId, privateTestAccess: { id: policy.id, expiresAt: policy.expiresAt, releaseRevision: r.revision, contentRevision: policy.contentRevision } };
      assert.deepEqual(await f.service.resolveLibraryAudio(member, r.id, r.tracks[0].id, false), expected);
      assert.deepEqual(await f.service.resolveLibraryAudio(member, r.id, r.tracks[0].id, true), expected);
      assert.equal((await f.service.resolveLibraryArtwork(member, r.id)).artworkAssetId, r.artworkAssetId);
      assert.deepEqual((await f.service.workspace(member)).financialControls, { checkout: false, payouts: false, realTransfers: false });
    }
    assert.deepEqual(await f.service.library(f.viewer), { items: [] });
    await assert.rejects(f.service.resolveLibraryAudio(f.viewer, r.id, r.tracks[0].id, false), error(404, 'music_entitlement_required'));
    await assert.rejects(f.service.resolveLibraryAudio(f.owner, r.id, randomUUID(), false), error(404));
    assert.equal((await db.$queryRawUnsafe<any[]>('SELECT * FROM "MusicPurchaseEntitlementV1"')).length, purchaseRowsBefore);
    assert.equal((await db.$queryRawUnsafe<any[]>('SELECT * FROM "MusicPurchaseEntitlementV1" WHERE "releaseId"=?', r.id)).length, 0);
    assert.equal((await db.$queryRawUnsafe<any[]>('SELECT name FROM sqlite_master WHERE type=? AND name LIKE ?', 'table', '%PrivateTest%')).length, 0);
  });
});

test('private access requires an explicit flag, exact schema, two distinct IDs and at most two hours', async () => {
  const f = await fixture(), r = await f.published();
  await privatePolicyFixture(f, r, async policy => {
    for (const patch of [
      { version: 2 }, { id: 'invalid' }, { userIds: [f.owner] }, { userIds: [f.owner, f.owner] },
      { userIds: [f.owner, f.reviewer, f.viewer] }, { userIds: [f.owner, f.reviewer.toUpperCase()] },
      { issuedAt: '2026-12-12' }, { issuedAt: '2026-02-31T12:00:00.000Z' },
      { issuedAt: new Date(BASE + 1).toISOString() }, { expiresAt: new Date(BASE).toISOString() },
      { expiresAt: new Date(BASE + MUSIC_PRIVATE_TEST_MAX_MS + 1).toISOString() },
      { ownerId: f.owner }, { checkout: true }, { receipt: { paid: true } },
    ]) {
      process.env.ONEWAY_MUSIC_PRIVATE_TEST_ACCESS_JSON = JSON.stringify({ ...policy, ...patch });
      assert.equal(readMusicPrivateTestPolicy(BASE), null);
      assert.deepEqual(await f.service.library(f.owner), { items: [] });
    }
    for (const raw of ['', '{', 'null', '[]', 'x'.repeat(4097)]) {
      process.env.ONEWAY_MUSIC_PRIVATE_TEST_ACCESS_JSON = raw;
      assert.equal(readMusicPrivateTestPolicy(BASE), null);
    }
    process.env.ONEWAY_MUSIC_PRIVATE_TEST_ACCESS_JSON = JSON.stringify(policy);
    process.env.ONEWAY_MUSIC_PRIVATE_TEST_ACCESS_ENABLED = 'false';
    assert.deepEqual(await f.service.library(f.owner), { items: [] });
    delete process.env.ONEWAY_MUSIC_PRIVATE_TEST_ACCESS_ENABLED;
    assert.deepEqual(await f.service.library(f.owner), { items: [] });
  });
});

test('private access expiry is strict and a service restart cannot renew the window', async () => {
  const f = await fixture(), r = await f.published();
  await privatePolicyFixture(f, r, async policy => {
    f.now(BASE + MUSIC_PRIVATE_TEST_MAX_MS - 1); assert.equal((await f.service.library(f.owner)).items.length, 1);
    f.now(BASE + MUSIC_PRIVATE_TEST_MAX_MS);
    assert.deepEqual(await f.service.library(f.owner), { items: [] });
    await assert.rejects(f.service.resolveLibraryAudio(f.owner, r.id, r.tracks[0].id, true), error(404));
    const restarted = new MusicWorkspace(db, assets, f.options);
    assert.deepEqual(await restarted.library(f.owner), { items: [] });
    f.now(BASE); process.env.ONEWAY_MUSIC_PRIVATE_TEST_ACCESS_JSON = '';
    assert.deepEqual(await f.service.library(f.owner), { items: [] });
    assert.ok(policy.expiresAt);
  });
});

test('private access is pinned to exact release, publication and content revisions', async () => {
  const f = await fixture(), r = await f.published();
  await privatePolicyFixture(f, r, async policy => {
    for (const patch of [{ releaseId: randomUUID() }, { releaseRevision: r.revision - 1 }, { contentRevision: policy.contentRevision + 1 }]) {
      process.env.ONEWAY_MUSIC_PRIVATE_TEST_ACCESS_JSON = JSON.stringify({ ...policy, ...patch });
      assert.deepEqual(await f.service.library(f.owner), { items: [] });
      await assert.rejects(f.service.resolveLibraryAudio(f.owner, r.id, r.tracks[0].id, false), error(404));
    }
    process.env.ONEWAY_MUSIC_PRIVATE_TEST_ACCESS_JSON = JSON.stringify(policy);
    const changed = await f.save(r, { title: 'New private draft' });
    assert.deepEqual(await f.service.library(f.owner), { items: [] });
    await assert.rejects(f.service.resolveLibraryAudio(f.owner, changed.id, changed.tracks[0].id, true), error(404));
  });
});

test('private grant membership cannot replace explicit pilot admission, account activity or current reviewer approval', async () => {
  const f = await fixture(), r = await f.published();
  await privatePolicyFixture(f, r, async () => {
    f.admitted.delete(f.reviewer);
    assert.equal((await f.service.workspace(f.reviewer)).reviewer, true);
    assert.deepEqual(await f.service.library(f.owner), { items: [] });
    await assert.rejects(f.service.resolveLibraryAudio(f.reviewer, r.id, r.tracks[0].id, false), error(404));
    f.admitted.add(f.reviewer);
    await db.user.update({ where: { id: f.reviewer }, data: { loginDisabledAt: new Date(BASE) } });
    assert.deepEqual(await f.service.library(f.owner), { items: [] });
    await db.user.update({ where: { id: f.reviewer }, data: { loginDisabledAt: null } });
    f.reviewers.clear();
    assert.deepEqual(await f.service.library(f.owner), { items: [] });
    await assert.rejects(f.service.resolveLibraryArtwork(f.owner, r.id), error(404));
  });
});

test('every financial hold must be absent or literal false for private test access; ordinary purchase behavior is independent', async () => {
  const f = await fixture(), r = await f.published();
  await privatePolicyFixture(f, r, async () => {
    for (const key of MUSIC_PRIVATE_TEST_MONEY_FLAGS) {
      for (const value of ['true', '1', '', 'FALSE', ' false ']) {
        process.env[key] = value;
        assert.deepEqual(await f.service.library(f.owner), { items: [] }, key + '=' + value);
        await assert.rejects(f.service.resolveLibraryAudio(f.owner, r.id, r.tracks[0].id, false), error(404));
      }
      delete process.env[key]; assert.equal((await f.service.library(f.owner)).items.length, 1);
      process.env[key] = 'false';
    }
    const purchase = await seedPurchase(f.viewer, r);
    process.env.ONEWAY_MUSIC_CHECKOUT_ENABLED = 'true';
    const ordinary = await f.service.library(f.viewer);
    assert.equal(ordinary.items.length, 1); assert.equal(ordinary.items[0].receipt?.id, purchase.receipt.id); assert.equal(ordinary.items[0].privateTestAccess, undefined);
    assert.deepEqual(await f.service.resolveLibraryAudio(f.viewer, r.id, r.tracks[0].id, false), { ownerId: f.owner, audioAssetId: r.tracks[0].audioAssetId });
  });
});

test('private playback and download recheck current asset grants, rights dates and source readiness', async () => {
  const f = await fixture(), r = await f.draft();
  const dated = await f.save(r, { tracks: [{ ...r.tracks[0], endsOn: '2026-12-12' }] });
  let live = await f.service.submit(f.owner, dated.id, { revision: dated.revision });
  live = await f.service.decide(f.reviewer, live.id, { revision: live.revision, decision: 'approve', note: 'Private test rights and expiry checked.' });
  live = await f.service.publish(f.owner, live.id, { revision: live.revision });
  await privatePolicyFixture(f, live, async policy => {
    // Test just across midnight, while a fresh two-hour policy itself is active.
    f.now(Date.parse('2026-12-13T00:00:00.000Z'));
    process.env.ONEWAY_MUSIC_PRIVATE_TEST_ACCESS_JSON = JSON.stringify({ ...policy, issuedAt: '2026-12-12T23:30:00.000Z', expiresAt: '2026-12-13T01:30:00.000Z' });
    assert.deepEqual(await f.service.library(f.owner), { items: [] });
    await assert.rejects(f.service.resolveLibraryAudio(f.owner, live.id, live.tracks[0].id, true), error(404));
    f.now(BASE); process.env.ONEWAY_MUSIC_PRIVATE_TEST_ACCESS_JSON = JSON.stringify(policy);
    metadata.get(live.tracks[0].audioAssetId!)!.state = 'uploading';
    assert.deepEqual(await f.service.library(f.owner), { items: [] });
  });
});
