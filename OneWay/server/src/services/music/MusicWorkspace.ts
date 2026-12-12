// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import type { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { decryptJson, encryptJson, isFieldEncryptionEnabled } from '../privacy/EncryptionService';
import { readMusicPrivateTestPolicy } from './MusicPrivateTestAccess';

type Tx = Prisma.TransactionClient;
export class MusicWorkspaceError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}
function fail(status: number, code: string): never { throw new MusicWorkspaceError(status, code); }
export const MUSIC_FINANCIAL_CONTROLS = Object.freeze({ checkout: false, payouts: false, realTransfers: false });
export type MusicArtist = { ownerId: string; name: string; bio: string; genre: string; revision: number; updatedAt: string };
export type MusicGrants = { host: boolean; preview: boolean; download: boolean; playback: boolean };
export type MusicTrack = {
  id: string; title: string; audioAssetId: string | null; recordingOwner: string; compositionOwner: string;
  recordingEvidenceId: string | null; compositionEvidenceId: string | null;
  recordingAuthority: boolean; compositionAuthority: boolean; grants: MusicGrants;
  previewStart: number; previewDuration: number; startsOn: string; endsOn: string | null; territory: 'US'; thirdParty: boolean;
};
export type MusicRelease = {
  id: string; ownerId: string; title: string; kind: 'single' | 'album'; priceMinor: number; artworkAssetId: string | null;
  tracks: MusicTrack[]; revision: number; status: 'draft' | 'in_review' | 'needs_changes' | 'approved' | 'published';
  reviewNote: string | null; createdAt: string; updatedAt: string;
};
export type MusicPublicTrack = Omit<MusicTrack, 'recordingOwner' | 'compositionOwner' | 'recordingEvidenceId' | 'compositionEvidenceId' | 'recordingAuthority' | 'compositionAuthority'>;
export type MusicPublicRelease = Omit<MusicRelease, 'tracks' | 'reviewNote'> & { tracks: MusicPublicTrack[] };
export type MusicAssetRecord = {
  id: string; ownerId: string; kind: 'audio' | 'evidence' | 'artwork'; state: 'uploading' | 'ready'; duration: number | null;
};
type AssetReader = { init?(): Promise<void>; lookup(ownerId: string, id: string, tx?: Tx): Promise<MusicAssetRecord | null> };
/** Trusted server purchase adapter only. There is deliberately no grant/write method or HTTP endpoint. */
export type VerifiedMusicEntitlement = {
  userId: string; releaseId: string; releaseRevision: number; verified: true; revokedAt: string | null;
  receipt: { id: string; createdAt: string; currency: 'USD'; totalMinor: number };
};
export type MusicLibraryItem = {
  release: MusicPublicRelease; playbackAllowed: boolean; downloadAllowed: boolean;
} & (
  { receipt: VerifiedMusicEntitlement['receipt']; privateTestAccess?: never } |
  { receipt: null; privateTestAccess: { expiresAt: string } }
);
type InternalPrivateTestAccess = { id: string; expiresAt: string; releaseRevision: number; contentRevision: number };
export type MusicWorkspaceOptions = {
  enabled?: boolean; pilotUserIds?: ReadonlySet<string> | null; reviewerIds?: ReadonlySet<string>; clock?: () => number;
  entitlementReader?: (userId: string, tx: Tx) => Promise<readonly VerifiedMusicEntitlement[]>;
};
type PrivateRelease = {
  version: 1; release: MusicRelease; contentRevision: number;
  approval: { reviewerId: string; contentRevision: number; reviewedRevision: number; at: string } | null;
};
type Row = { id: string; ownerId: string; revision: number; status: string; sealedState: string };
const artistTable = 'CREATE TABLE IF NOT EXISTS "MusicArtistV1" ("ownerId" TEXT PRIMARY KEY NOT NULL,"revision" INTEGER NOT NULL,"sealedState" TEXT NOT NULL,FOREIGN KEY("ownerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE)';
const releaseTable = 'CREATE TABLE IF NOT EXISTS "MusicReleaseV1" ("id" TEXT PRIMARY KEY NOT NULL,"ownerId" TEXT NOT NULL,"revision" INTEGER NOT NULL,"status" TEXT NOT NULL,"sealedState" TEXT NOT NULL,FOREIGN KEY("ownerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE)';
const auditTable = 'CREATE TABLE IF NOT EXISTS "MusicAuditV1" ("id" TEXT PRIMARY KEY NOT NULL,"releaseId" TEXT NOT NULL,"ownerId" TEXT NOT NULL,"sealedState" TEXT NOT NULL,FOREIGN KEY("releaseId") REFERENCES "MusicReleaseV1"("id") ON DELETE CASCADE ON UPDATE CASCADE,FOREIGN KEY("ownerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE)';
// Read-only in this feature: only a future, separately approved server purchase
// integration may write verified purchase records. No client grant route exists.
const entitlementTable = 'CREATE TABLE IF NOT EXISTS "MusicPurchaseEntitlementV1" ("id" TEXT PRIMARY KEY NOT NULL,"userId" TEXT NOT NULL,"releaseId" TEXT NOT NULL,"sealedState" TEXT NOT NULL,FOREIGN KEY("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,FOREIGN KEY("releaseId") REFERENCES "MusicReleaseV1"("id") ON DELETE CASCADE ON UPDATE CASCADE)';
const schemas = [['MusicArtistV1', artistTable], ['MusicReleaseV1', releaseTable], ['MusicAuditV1', auditTable], ['MusicPurchaseEntitlementV1', entitlementTable]] as const;
const schemaReady = new WeakMap<PrismaClient, Promise<void>>();
const context = (domain: string, id: string, owner: string) => ({ domain: 'OneWay.Music.' + domain + '.1', id, owner, field: 'state' });
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export const validMusicId = (value: unknown): value is string => typeof value === 'string' && uuidPattern.test(value);
const id = (value: unknown): string => validMusicId(value) ? value : fail(400, 'music_invalid_id');
const isDay = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const record = (value: unknown, keys: readonly string[]): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail(400, 'music_invalid_body');
  const result = value as Record<string, unknown>;
  if (Object.keys(result).length !== keys.length || keys.some(k => !Object.hasOwn(result, k))) fail(400, 'music_invalid_fields');
  return result;
};
const text = (value: unknown, max: number, required = false): string => {
  if (typeof value !== 'string' || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) fail(400, 'music_invalid_text');
  const clean = (value as string).trim();
  if (required && !clean) fail(400, 'music_invalid_text');
  return clean;
};
const integer = (value: unknown, min = 0, max = 2147483646): number => Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max ? value as number : fail(400, 'music_invalid_number');
const flag = (value: unknown): boolean => typeof value === 'boolean' ? value : fail(400, 'music_invalid_boolean');
const nullableId = (value: unknown): string | null => value === null ? null : id(value);
const number = (value: unknown, max: number): number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max ? value : fail(400, 'music_invalid_number');
function parseTrack(input: unknown): MusicTrack {
  const v = record(input, ['id', 'title', 'audioAssetId', 'recordingOwner', 'compositionOwner', 'recordingEvidenceId', 'compositionEvidenceId', 'recordingAuthority', 'compositionAuthority', 'grants', 'previewStart', 'previewDuration', 'startsOn', 'endsOn', 'territory', 'thirdParty']);
  const g = record(v.grants, ['host', 'preview', 'download', 'playback']);
  if (v.startsOn !== '' && !isDay(v.startsOn)) fail(400, 'music_invalid_dates');
  if (v.endsOn !== null && !isDay(v.endsOn)) fail(400, 'music_invalid_dates');
  if (v.endsOn && v.startsOn && String(v.endsOn) < String(v.startsOn)) fail(400, 'music_invalid_dates');
  if (v.territory !== 'US') fail(400, 'music_us_only');
  return {
    id: id(v.id), title: text(v.title, 160), audioAssetId: nullableId(v.audioAssetId),
    recordingOwner: text(v.recordingOwner, 240), compositionOwner: text(v.compositionOwner, 240),
    recordingEvidenceId: nullableId(v.recordingEvidenceId), compositionEvidenceId: nullableId(v.compositionEvidenceId),
    recordingAuthority: flag(v.recordingAuthority), compositionAuthority: flag(v.compositionAuthority),
    grants: { host: flag(g.host), preview: flag(g.preview), download: flag(g.download), playback: flag(g.playback) },
    previewStart: number(v.previewStart, 86400), previewDuration: number(v.previewDuration, 86400),
    startsOn: v.startsOn as string, endsOn: v.endsOn as string | null, territory: 'US', thirdParty: flag(v.thirdParty),
  };
}
function parseRelease(input: unknown) {
  const v = record(input, ['revision', 'title', 'kind', 'priceMinor', 'artworkAssetId', 'tracks']);
  if (v.kind !== 'single' && v.kind !== 'album') fail(400, 'music_invalid_kind');
  if (!Array.isArray(v.tracks) || v.tracks.length > 30) fail(400, 'music_track_limit');
  const tracks = (v.tracks as unknown[]).map(parseTrack);
  if (new Set(tracks.map(t => t.id)).size !== tracks.length) fail(400, 'music_duplicate_track');
  return { revision: integer(v.revision), title: text(v.title, 160), kind: v.kind as 'single' | 'album',
    priceMinor: integer(v.priceMinor, 1, 19900), artworkAssetId: nullableId(v.artworkAssetId), tracks };
}
const envIds = (key: string): Set<string> => new Set((process.env[key] ?? '').split(',').map(v => v.trim()).filter(validMusicId));
const plain = <T>(value: T): T => structuredClone(value);
function publicRelease(r: MusicRelease): MusicPublicRelease {
  // Whitelist public fields; future private fields must not silently appear
  // merely because an internal DTO or stored record grows.
  return {
    id: r.id, ownerId: r.ownerId, title: r.title, kind: r.kind, priceMinor: r.priceMinor,
    artworkAssetId: r.artworkAssetId, revision: r.revision, status: r.status, createdAt: r.createdAt, updatedAt: r.updatedAt,
    tracks: r.tracks.map(t => ({
      id: t.id, title: t.title, audioAssetId: null,
      grants: { host: t.grants.host, preview: t.grants.preview, download: t.grants.download, playback: t.grants.playback },
      previewStart: t.previewStart, previewDuration: t.previewDuration,
      startsOn: t.startsOn, endsOn: t.endsOn, territory: t.territory, thirdParty: t.thirdParty,
    })),
  };
}
export async function ensureMusicWorkspace(db: PrismaClient): Promise<void> {
  if (!isFieldEncryptionEnabled()) fail(503, 'music_encryption_required');
  let promise = schemaReady.get(db);
  if (!promise) {
    promise = (async () => {
      for (const [name, definition] of schemas) {
        await db.$executeRawUnsafe(definition);
        const rows = await db.$queryRawUnsafe<{ sql: string }[]>('SELECT sql FROM sqlite_master WHERE name=?', name);
        const normalized = (v: string) => v.replace(/IF NOT EXISTS /g, '').replace(/[\s;]/g, '').toLowerCase();
        if (rows.length !== 1 || normalized(rows[0].sql) !== normalized(definition)) fail(503, 'music_schema_conflict');
      }
      await db.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS "MusicReleaseV1_owner" ON "MusicReleaseV1"("ownerId")');
      await db.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS "MusicReleaseV1_status" ON "MusicReleaseV1"("status")');
      await db.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS "MusicPurchaseEntitlementV1_user" ON "MusicPurchaseEntitlementV1"("userId")');
    })().catch(e => { schemaReady.delete(db); throw e; });
    schemaReady.set(db, promise);
  }
  await promise;
}
export class MusicWorkspace {
  constructor(private db: PrismaClient, private assets: AssetReader, private options: MusicWorkspaceOptions = {}) {}
  enabled(): boolean { return this.options.enabled ?? process.env.ONEWAY_MUSIC_ENABLED === 'true'; }
  private now() { return new Date((this.options.clock ?? Date.now)()).toISOString(); }
  private day() { return this.now().slice(0, 10); }
  private reviewers() { return this.options.reviewerIds ?? envIds('ONEWAY_MUSIC_REVIEWER_IDS'); }
  private pilot() {
    // Enabling the feature alone never admits the public. Missing/empty pilot
    // configuration admits nobody except separately allowlisted reviewers.
    // null is an explicit trusted constructor override, never an env value.
    return this.options.pilotUserIds !== undefined ? this.options.pilotUserIds : envIds('ONEWAY_MUSIC_PILOT_USER_IDS');
  }
  private async active(tx: Tx, userId: string): Promise<boolean> {
    const user = await tx.user.findUnique({ where: { id: userId }, select: { accountStatus: true, loginDisabledAt: true, publicProfileHiddenAt: true } });
    return !!user && user.accountStatus === 'active' && !user.loginDisabledAt && !user.publicProfileHiddenAt;
  }
  private async participant(tx: Tx, userId: string) {
    id(userId);
    if (!this.enabled()) fail(503, 'music_disabled');
    if (!await this.active(tx, userId)) fail(403, 'music_account_unavailable');
    const pilot = this.pilot();
    if (pilot && !pilot.has(userId) && !this.reviewers().has(userId)) fail(403, 'music_pilot_not_admitted');
  }
  private async reviewer(tx: Tx, userId: string) {
    await this.participant(tx, userId);
    if (!this.reviewers().has(userId)) fail(403, 'music_reviewer_required');
  }
  async requireParticipant(userId: string): Promise<void> { await this.participant(this.db, userId); }
  private async prepare() { await ensureMusicWorkspace(this.db); await this.assets.init?.(); }
  private async transaction<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    await this.prepare();
    for (let attempt = 0; ; attempt++) {
      try { return await this.db.$transaction(async tx => {
        // Acquire SQLite's writer reservation before reading revisions.
        await tx.$executeRawUnsafe('UPDATE "MusicReleaseV1" SET "revision"="revision" WHERE 0');
        return work(tx);
      }, { maxWait: 5000, timeout: 15000 }); }
      catch (e) {
        const error = e as any;
        const retryable = ['P2034', 'P1008', 'P2028'].includes(error?.code) || (error?.code === 'P2010' && /locked|busy/i.test(error?.meta?.message ?? ''));
        if (!retryable || attempt >= 2) throw e;
        await new Promise(resolve => setTimeout(resolve, 20 * (attempt + 1)));
      }
    }
  }
  private async artist(tx: Tx, ownerId: string): Promise<MusicArtist | null> {
    const rows = await tx.$queryRawUnsafe<{ revision: number; sealedState: string }[]>('SELECT "revision","sealedState" FROM "MusicArtistV1" WHERE "ownerId"=?', ownerId);
    if (!rows[0]) return null;
    try {
      const a = decryptJson<MusicArtist>(rows[0].sealedState, context('Artist', ownerId, ownerId));
      if (a.ownerId !== ownerId || a.revision !== rows[0].revision || typeof a.name !== 'string' || typeof a.bio !== 'string' || typeof a.genre !== 'string') throw Error();
      return a;
    } catch { return fail(503, 'music_state_unavailable'); }
  }
  private decode(row: Row): PrivateRelease {
    try {
      const state = decryptJson<PrivateRelease>(row.sealedState, context('Release', row.id, row.ownerId));
      if (state.version !== 1 || state.release.id !== row.id || state.release.ownerId !== row.ownerId || state.release.revision !== row.revision || state.release.status !== row.status || !Array.isArray(state.release.tracks) || !Number.isSafeInteger(state.contentRevision)) throw Error();
      return state;
    } catch { return fail(503, 'music_state_unavailable'); }
  }
  private async release(tx: Tx, releaseId: string, ownerId?: string): Promise<PrivateRelease> {
    const rows = await tx.$queryRawUnsafe<Row[]>('SELECT * FROM "MusicReleaseV1" WHERE "id"=?', id(releaseId));
    if (!rows[0] || (ownerId !== undefined && rows[0].ownerId !== ownerId)) fail(404, 'music_release_not_found');
    return this.decode(rows[0]);
  }
  private async audit(tx: Tx, state: PrivateRelease, actorId: string, action: string) {
    const auditId = randomUUID(), r = state.release;
    await tx.$executeRawUnsafe('INSERT INTO "MusicAuditV1" ("id","releaseId","ownerId","sealedState") VALUES (?,?,?,?)',
      auditId, r.id, r.ownerId, encryptJson({ version: 1, actorId, action, releaseRevision: r.revision, contentRevision: state.contentRevision, at: this.now(), reviewNote: r.reviewNote }, context('Audit', auditId, r.ownerId)));
  }
  private async persist(tx: Tx, state: PrivateRelease, expected: number, actor: string, action: string) {
    const r = state.release;
    r.revision = expected + 1; r.updatedAt = this.now();
    const changed = await tx.$executeRawUnsafe('UPDATE "MusicReleaseV1" SET "revision"=?,"status"=?,"sealedState"=? WHERE "id"=? AND "ownerId"=? AND "revision"=?',
      r.revision, r.status, encryptJson(state, context('Release', r.id, r.ownerId)), r.id, r.ownerId, expected);
    if (changed !== 1) fail(409, 'music_revision_conflict');
    await this.audit(tx, state, actor, action);
    return plain(r);
  }
  private expect(r: MusicRelease, expected: unknown) { if (r.revision !== integer(expected)) fail(409, 'music_revision_conflict'); }
  private async asset(tx: Tx, ownerId: string, assetId: string, kind: MusicAssetRecord['kind']) {
    const asset = await this.assets.lookup(ownerId, assetId, tx);
    if (!asset || asset.ownerId !== ownerId || asset.id !== assetId || asset.kind !== kind) fail(400, 'music_asset_not_owned');
    if (asset.state !== 'ready') fail(409, 'music_asset_not_ready');
    if (kind === 'audio' && (!Number.isFinite(asset.duration) || (asset.duration ?? 0) <= 0)) fail(409, 'music_audio_not_inspected');
    return asset;
  }
  private async referencedAssets(tx: Tx, r: MusicRelease) {
    if (r.artworkAssetId) await this.asset(tx, r.ownerId, r.artworkAssetId, 'artwork');
    for (const t of r.tracks) {
      const audio = t.audioAssetId ? await this.asset(tx, r.ownerId, t.audioAssetId, 'audio') : null;
      if (t.recordingEvidenceId) await this.asset(tx, r.ownerId, t.recordingEvidenceId, 'evidence');
      if (t.compositionEvidenceId) await this.asset(tx, r.ownerId, t.compositionEvidenceId, 'evidence');
      if (audio && t.previewStart + t.previewDuration > audio.duration!) fail(400, 'music_preview_out_of_bounds');
    }
  }
  private async rights(tx: Tx, r: MusicRelease, requireActive: boolean): Promise<boolean> {
    if (!r.title || !r.artworkAssetId || !r.tracks.length || r.tracks.length > 30 || (r.kind === 'single' && r.tracks.length !== 1) || !Number.isInteger(r.priceMinor) || r.priceMinor < 1 || r.priceMinor > 19900) return false;
    const day = this.day();
    for (const t of r.tracks) {
      if (!t.title || !t.audioAssetId || !t.recordingOwner || !t.compositionOwner || !t.recordingEvidenceId || !t.compositionEvidenceId || !t.recordingAuthority || !t.compositionAuthority || t.thirdParty || t.territory !== 'US' ||
        !Object.values(t.grants).every(Boolean) || Object.keys(t.grants).length !== 4 || !isDay(t.startsOn) || (t.endsOn !== null && (!isDay(t.endsOn) || t.endsOn < t.startsOn)) ||
        t.previewDuration <= 0 || !Number.isFinite(t.previewDuration) || t.previewStart < 0 || !Number.isFinite(t.previewStart) || (t.endsOn && t.endsOn < day) || (requireActive && t.startsOn > day)) return false;
    }
    try { await this.referencedAssets(tx, r); return true; }
    catch (e) { if (e instanceof MusicWorkspaceError && e.status < 500) return false; throw e; }
  }
  private async validApproval(tx: Tx, state: PrivateRelease) {
    const approval = state.approval;
    return !!approval && approval.contentRevision === state.contentRevision && approval.reviewerId !== state.release.ownerId && this.reviewers().has(approval.reviewerId) && await this.active(tx, approval.reviewerId);
  }
  async workspace(userId: string) {
    if (!this.enabled()) return { enabled: false, reviewer: false, artist: null, releases: [], financialControls: MUSIC_FINANCIAL_CONTROLS };
    await this.prepare(); await this.participant(this.db, userId);
    const rows = await this.db.$queryRawUnsafe<Row[]>('SELECT * FROM "MusicReleaseV1" WHERE "ownerId"=? ORDER BY "rowid" DESC LIMIT 100', userId);
    return { enabled: true, reviewer: this.reviewers().has(userId), artist: await this.artist(this.db, userId), releases: rows.map(row => this.decode(row).release), financialControls: MUSIC_FINANCIAL_CONTROLS };
  }
  async saveArtist(userId: string, input: unknown): Promise<MusicArtist> {
    const v = record(input, ['revision', 'name', 'bio', 'genre']), expected = integer(v.revision);
    const fields = { name: text(v.name, 80, true), bio: text(v.bio, 1200), genre: text(v.genre, 80, true) };
    return this.transaction(async tx => {
      await this.participant(tx, userId); const previous = await this.artist(tx, userId);
      if ((previous?.revision ?? 0) !== expected) fail(409, 'music_revision_conflict');
      const a: MusicArtist = { ownerId: userId, ...fields, revision: expected + 1, updatedAt: this.now() };
      const sealed = encryptJson(a, context('Artist', userId, userId));
      if (previous) {
        const changed = await tx.$executeRawUnsafe('UPDATE "MusicArtistV1" SET "revision"=?,"sealedState"=? WHERE "ownerId"=? AND "revision"=?', a.revision, sealed, userId, expected);
        if (changed !== 1) fail(409, 'music_revision_conflict');
      } else await tx.$executeRawUnsafe('INSERT INTO "MusicArtistV1" ("ownerId","revision","sealedState") VALUES (?,?,?)', userId, a.revision, sealed);
      return plain(a);
    });
  }
  async createRelease(userId: string, input: unknown): Promise<MusicRelease> {
    const v = record(input, ['id']), releaseId = id(v.id);
    return this.transaction(async tx => {
      await this.participant(tx, userId);
      const existing = await tx.$queryRawUnsafe<Row[]>('SELECT * FROM "MusicReleaseV1" WHERE "id"=?', releaseId);
      if (existing[0]) { if (existing[0].ownerId !== userId) fail(404, 'music_release_not_found'); return plain(this.decode(existing[0]).release); }
      const count = await tx.$queryRawUnsafe<{ count: bigint | number }[]>('SELECT COUNT(*) AS "count" FROM "MusicReleaseV1" WHERE "ownerId"=?', userId);
      if (Number(count[0].count) >= 100) fail(429, 'music_release_limit');
      const now = this.now(), r: MusicRelease = { id: releaseId, ownerId: userId, title: '', kind: 'album', priceMinor: 100, artworkAssetId: null, tracks: [], revision: 0, status: 'draft', reviewNote: null, createdAt: now, updatedAt: now };
      const state: PrivateRelease = { version: 1, release: r, contentRevision: 0, approval: null };
      await tx.$executeRawUnsafe('INSERT INTO "MusicReleaseV1" ("id","ownerId","revision","status","sealedState") VALUES (?,?,0,?,?)', r.id, userId, r.status, encryptJson(state, context('Release', r.id, userId)));
      await this.audit(tx, state, userId, 'created'); return plain(r);
    });
  }
  async saveRelease(userId: string, releaseId: string, input: unknown): Promise<MusicRelease> {
    const v = parseRelease(input);
    return this.transaction(async tx => {
      await this.participant(tx, userId); const state = await this.release(tx, releaseId, userId); this.expect(state.release, v.revision);
      state.release = { ...state.release, title: v.title, kind: v.kind, priceMinor: v.priceMinor, artworkAssetId: v.artworkAssetId, tracks: v.tracks, status: 'draft', reviewNote: null };
      state.contentRevision = v.revision + 1; state.approval = null;
      await this.referencedAssets(tx, state.release);
      return this.persist(tx, state, v.revision, userId, 'edited');
    });
  }
  async submit(userId: string, releaseId: string, input: unknown): Promise<MusicRelease> {
    const v = record(input, ['revision']), expected = integer(v.revision);
    return this.transaction(async tx => {
      await this.participant(tx, userId); const state = await this.release(tx, releaseId, userId); this.expect(state.release, expected);
      if (!['draft', 'needs_changes'].includes(state.release.status)) fail(409, 'music_invalid_transition');
      if (!await this.artist(tx, userId)) fail(409, 'music_artist_setup_required');
      if (!await this.rights(tx, state.release, false)) fail(409, 'music_rights_incomplete');
      state.release.status = 'in_review'; state.release.reviewNote = null; state.approval = null;
      return this.persist(tx, state, expected, userId, 'submitted');
    });
  }
  async reviews(userId: string) {
    await this.prepare(); await this.reviewer(this.db, userId);
    const rows = await this.db.$queryRawUnsafe<Row[]>('SELECT * FROM "MusicReleaseV1" WHERE "status"=? AND "ownerId"<>? ORDER BY "rowid" LIMIT 200', 'in_review', userId);
    const releases: MusicRelease[] = [];
    for (const row of rows) if (await this.active(this.db, row.ownerId)) releases.push(this.decode(row).release);
    return { releases };
  }
  async decide(userId: string, releaseId: string, input: unknown): Promise<MusicRelease> {
    const v = record(input, ['revision', 'decision', 'note']), expected = integer(v.revision), note = text(v.note, 4000, true);
    if (v.decision !== 'approve' && v.decision !== 'changes') fail(400, 'music_invalid_decision');
    return this.transaction(async tx => {
      await this.reviewer(tx, userId); const state = await this.release(tx, releaseId);
      if (state.release.ownerId === userId) fail(403, 'music_self_review_forbidden');
      if (!await this.active(tx, state.release.ownerId)) fail(404, 'music_release_not_found');
      this.expect(state.release, expected);
      if (state.release.status !== 'in_review') fail(409, 'music_invalid_transition');
      if (v.decision === 'approve') {
        if (!await this.artist(tx, state.release.ownerId) || !await this.rights(tx, state.release, false)) fail(409, 'music_rights_incomplete');
        state.approval = { reviewerId: userId, contentRevision: state.contentRevision, reviewedRevision: expected, at: this.now() };
        state.release.status = 'approved';
      } else { state.approval = null; state.release.status = 'needs_changes'; }
      state.release.reviewNote = note;
      return this.persist(tx, state, expected, userId, v.decision === 'approve' ? 'approved' : 'changes_requested');
    });
  }
  async publish(userId: string, releaseId: string, input: unknown): Promise<MusicRelease> {
    const v = record(input, ['revision']), expected = integer(v.revision);
    return this.transaction(async tx => {
      await this.participant(tx, userId); const state = await this.release(tx, releaseId, userId); this.expect(state.release, expected);
      if (state.release.status !== 'approved') fail(409, 'music_approval_required');
      if (!await this.validApproval(tx, state) || !await this.artist(tx, userId) || !await this.rights(tx, state.release, true)) fail(409, 'music_publication_blocked');
      state.release.status = 'published'; return this.persist(tx, state, expected, userId, 'published');
    });
  }
  private async published(tx: Tx, releaseId: string): Promise<PrivateRelease> {
    const state = await this.release(tx, releaseId);
    if (state.release.status !== 'published' || !await this.active(tx, state.release.ownerId) || !await this.validApproval(tx, state) || !await this.artist(tx, state.release.ownerId) || !await this.rights(tx, state.release, true)) fail(404, 'music_release_not_available');
    return state;
  }
  async catalog(userId: string) {
    await this.prepare(); await this.participant(this.db, userId);
    const rows = await this.db.$queryRawUnsafe<Row[]>('SELECT * FROM "MusicReleaseV1" WHERE "status"=? ORDER BY "rowid" DESC LIMIT 100', 'published');
    const releases: MusicPublicRelease[] = [], artists = new Map<string, MusicArtist>();
    for (const row of rows) {
      try {
        const state = await this.published(this.db, row.id);
        releases.push(publicRelease(state.release)); artists.set(row.ownerId, (await this.artist(this.db, row.ownerId))!);
      } catch (e) { if (!(e instanceof MusicWorkspaceError) || e.status !== 404) throw e; }
    }
    return { releases, artists: [...artists.values()] };
  }
  async reviewerAssetOwner(userId: string, assetId: string): Promise<string | null> {
    id(assetId); await this.prepare(); await this.reviewer(this.db, userId);
    const { releases } = await this.reviews(userId);
    for (const r of releases) {
      if (r.artworkAssetId === assetId || r.tracks.some(t => [t.audioAssetId, t.recordingEvidenceId, t.compositionEvidenceId].includes(assetId))) return r.ownerId;
    }
    return null;
  }
  async resolvePreview(userId: string, releaseId: string, trackId: string) {
    id(trackId); await this.prepare(); await this.participant(this.db, userId); const state = await this.published(this.db, releaseId);
    const t = state.release.tracks.find(t => t.id === trackId);
    if (!t?.audioAssetId || !t.grants.preview) fail(404, 'music_track_not_available');
    return { ownerId: state.release.ownerId, audioAssetId: t.audioAssetId, previewStart: t.previewStart, previewDuration: t.previewDuration };
  }
  async resolveCatalogArtwork(userId: string, releaseId: string) {
    await this.prepare(); await this.participant(this.db, userId); const state = await this.published(this.db, releaseId);
    return { ownerId: state.release.ownerId, artworkAssetId: state.release.artworkAssetId! };
  }
  private async entitlements(tx: Tx, userId: string) {
    let rows: readonly VerifiedMusicEntitlement[];
    try {
      if (this.options.entitlementReader) rows = await this.options.entitlementReader(userId, tx);
      else {
        const saved = await tx.$queryRawUnsafe<{ id: string; userId: string; releaseId: string; sealedState: string }[]>('SELECT * FROM "MusicPurchaseEntitlementV1" WHERE "userId"=? LIMIT 501', userId);
        rows = saved.map(row => {
          const state = decryptJson<{ version: 1; entitlement: VerifiedMusicEntitlement }>(row.sealedState, context('PurchaseEntitlement', row.id, userId));
          const e = state.entitlement;
          if (state.version !== 1 || !e || e.userId !== userId || e.userId !== row.userId || e.releaseId !== row.releaseId || e.receipt?.id !== row.id) throw Error();
          return e;
        });
      }
    }
    catch { return fail(503, 'music_entitlements_unavailable'); }
    if (!Array.isArray(rows) || rows.length > 500) fail(503, 'music_entitlements_unavailable');
    return rows.filter(e => e && e.verified === true && e.revokedAt === null && e.userId === userId && validMusicId(e.releaseId) && Number.isSafeInteger(e.releaseRevision) && e.releaseRevision >= 0 &&
      e.receipt && validMusicId(e.receipt.id) && typeof e.receipt.createdAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(e.receipt.createdAt) && Number.isFinite(Date.parse(e.receipt.createdAt)) &&
      new Date(e.receipt.createdAt).toISOString() === e.receipt.createdAt && e.receipt.currency === 'USD' && Number.isInteger(e.receipt.totalMinor) && e.receipt.totalMinor >= 1 && e.receipt.totalMinor <= 19900);
  }
  private async privateTestGrant(tx: Tx, userId: string, releaseId?: string): Promise<{ state: PrivateRelease; access: InternalPrivateTestAccess } | null> {
    const now = (this.options.clock ?? Date.now)(), policy = readMusicPrivateTestPolicy(now);
    if (!policy || !policy.userIds.includes(userId) || (releaseId !== undefined && policy.releaseId !== releaseId)) return null;
    // Reviewer access alone is not participant admission for a listening test.
    const pilot = this.pilot();
    if (!pilot || !policy.userIds.every(member => pilot.has(member))) return null;
    for (const member of policy.userIds) if (!await this.active(tx, member)) return null;
    let state: PrivateRelease;
    try { state = await this.published(tx, policy.releaseId); }
    catch (e) { if (e instanceof MusicWorkspaceError && e.status === 404) return null; throw e; }
    if (state.release.revision !== policy.releaseRevision || state.contentRevision !== policy.contentRevision) return null;
    // Check again after asynchronous account, approval and asset inspection.
    const fresh = readMusicPrivateTestPolicy((this.options.clock ?? Date.now)());
    if (!fresh || JSON.stringify(fresh) !== JSON.stringify(policy)) return null;
    return { state, access: { id: policy.id, expiresAt: policy.expiresAt, releaseRevision: policy.releaseRevision, contentRevision: policy.contentRevision } };
  }
  async library(userId: string) {
    await this.prepare(); await this.participant(this.db, userId);
    const items: MusicLibraryItem[] = [];
    for (const e of await this.entitlements(this.db, userId)) {
      try {
        const state = await this.release(this.db, e.releaseId), r = state.release;
        // A receipt for an earlier publication must not reveal a newly edited,
        // private draft. Immutable purchased snapshots can be integrated later.
        if (!await this.active(this.db, r.ownerId) || r.revision !== e.releaseRevision || r.status !== 'published') continue;
        const available = r.revision === e.releaseRevision && r.status === 'published' && await this.validApproval(this.db, state) && await this.rights(this.db, r, true);
        const receipt = { id: e.receipt.id, createdAt: e.receipt.createdAt, currency: e.receipt.currency, totalMinor: e.receipt.totalMinor };
        items.push({ release: publicRelease(r), receipt, playbackAllowed: available && r.tracks.every(t => t.grants.playback), downloadAllowed: available && r.tracks.every(t => t.grants.download) });
      } catch (error) { if (!(error instanceof MusicWorkspaceError) || error.status !== 404) throw error; }
    }
    const test = await this.privateTestGrant(this.db, userId);
    if (test && !items.some(item => item.release.id === test.state.release.id)) {
      const r = test.state.release;
      items.push({ release: publicRelease(r), receipt: null, privateTestAccess: { expiresAt: test.access.expiresAt },
        playbackAllowed: r.tracks.every(t => t.grants.playback), downloadAllowed: r.tracks.every(t => t.grants.download) });
    }
    return { items };
  }
  private async entitled(userId: string, releaseId: string) {
    await this.prepare(); await this.participant(this.db, userId);
    const state = await this.published(this.db, releaseId);
    const grants = await this.entitlements(this.db, userId);
    if (grants.some(e => e.releaseId === releaseId && e.releaseRevision === state.release.revision)) return { state };
    const test = await this.privateTestGrant(this.db, userId, releaseId);
    if (!test) fail(404, 'music_entitlement_required');
    return { state: test.state, privateTestAccess: test.access };
  }
  async resolveLibraryAudio(userId: string, releaseId: string, trackId: string, download: boolean) {
    id(trackId); const { state, privateTestAccess } = await this.entitled(userId, releaseId), t = state.release.tracks.find(t => t.id === trackId);
    if (!t?.audioAssetId || !(download ? t.grants.download : t.grants.playback)) fail(404, 'music_track_not_available');
    return { ownerId: state.release.ownerId, audioAssetId: t.audioAssetId, ...(privateTestAccess ? { privateTestAccess } : {}) };
  }
  async resolveLibraryArtwork(userId: string, releaseId: string) {
    const { state, privateTestAccess } = await this.entitled(userId, releaseId);
    return { ownerId: state.release.ownerId, artworkAssetId: state.release.artworkAssetId!, ...(privateTestAccess ? { privateTestAccess } : {}) };
  }
}
