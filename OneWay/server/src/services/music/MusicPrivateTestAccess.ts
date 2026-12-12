// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
/** Read-only operator configuration. There is no client grant or purchase writer. */
export type MusicPrivateTestPolicy = {
  version: 1; id: string; userIds: [string, string]; releaseId: string;
  releaseRevision: number; contentRevision: number; issuedAt: string; expiresAt: string;
};
export const MUSIC_PRIVATE_TEST_MAX_MS = 2 * 60 * 60 * 1000;
export const MUSIC_PRIVATE_TEST_MONEY_FLAGS = [
  'ONEWAY_WALLET_REAL_TRANSFERS_ENABLED', 'ONEWAY_BANK_ENABLED', 'BANK_TRANSFER_EXECUTION_ENABLED',
  'ONEWAY_LIVE_CHECKOUT_ENABLED', 'ONEWAY_CARD_MANAGEMENT_ENABLED', 'ONEWAY_MUSIC_CHECKOUT_ENABLED',
  'ONEWAY_MUSIC_PAYOUTS_ENABLED', 'ONEWAY_MUSIC_REAL_TRANSFERS_ENABLED',
] as const;
const uuid = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v);
const timestamp = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v) &&
  Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
export function readMusicPrivateTestPolicy(now: number): MusicPrivateTestPolicy | null {
  if (!Number.isFinite(now) || process.env.ONEWAY_MUSIC_PRIVATE_TEST_ACCESS_ENABLED !== 'true' ||
    MUSIC_PRIVATE_TEST_MONEY_FLAGS.some(key => process.env[key] !== undefined && process.env[key] !== 'false')) return null;
  const raw = process.env.ONEWAY_MUSIC_PRIVATE_TEST_ACCESS_JSON;
  if (!raw || Buffer.byteLength(raw) > 4096) return null;
  try {
    const v = JSON.parse(raw);
    const keys = ['version', 'id', 'userIds', 'releaseId', 'releaseRevision', 'contentRevision', 'issuedAt', 'expiresAt'];
    if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).length !== keys.length || keys.some(key => !Object.hasOwn(v, key)) ||
      v.version !== 1 || !uuid(v.id) || !uuid(v.releaseId) || !Array.isArray(v.userIds) || v.userIds.length !== 2 || !v.userIds.every(uuid) || v.userIds[0] === v.userIds[1] ||
      !Number.isSafeInteger(v.releaseRevision) || v.releaseRevision < 1 || !Number.isSafeInteger(v.contentRevision) || v.contentRevision < 1 ||
      !timestamp(v.issuedAt) || !timestamp(v.expiresAt)) return null;
    const start = Date.parse(v.issuedAt), end = Date.parse(v.expiresAt);
    if (start > now || end <= now || end <= start || end - start > MUSIC_PRIVATE_TEST_MAX_MS) return null;
    return { version: 1, id: v.id, userIds: [v.userIds[0], v.userIds[1]], releaseId: v.releaseId,
      releaseRevision: v.releaseRevision, contentRevision: v.contentRevision, issuedAt: v.issuedAt, expiresAt: v.expiresAt };
  } catch { return null; }
}
