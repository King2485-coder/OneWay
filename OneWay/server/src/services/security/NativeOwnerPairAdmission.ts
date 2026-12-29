// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import {z} from 'zod';

const audience = 'urn:oneway:native:production:v1';
const maxDurationMilliseconds = 2 * 60 * 60 * 1000;
const maxConfigurationBytes = 4096;
const uuid = z.string().uuid().regex(/^[0-9a-f-]{36}$/)
  .refine(value => value !== '00000000-0000-0000-0000-000000000000');
const configuration = z.object({
  version: z.literal(1),
  purpose: z.literal('owner-approved-onp-pair-test'),
  audience: z.literal(audience),
  sourceCommit: z.string().regex(/^[a-f0-9]{40}$/),
  users: z.tuple([uuid, uuid]),
  startsAt: z.number().int().safe().nonnegative(),
  expiresAt: z.number().int().safe().positive()
}).strict();
type Configuration = z.infer<typeof configuration>;
export type NativeOwnerPairAdmission = Readonly<Omit<Configuration, 'users'> & {
  users: readonly [string, string]
}>;

/** Explicit admission for one owner-approved pair and one deployed revision.
 * This is test metadata, never a security, export, licensing or public-release
 * approval. It grants no JWT, device proof, contact or cryptographic bypass.
 * No cached result can outlive a changed configuration, commit or expiry.
 */
export function nativeOwnerPairAdmission(
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now()
): NativeOwnerPairAdmission | null {
  if (!Number.isSafeInteger(now) || now < 0) return null;
  if (env.NODE_ENV !== 'production' || env.ONEWAY_NATIVE_E2EE_REHEARSAL === 'true' ||
      env.ONEWAY_NATIVE_E2EE_AUDIENCE !== audience ||
      typeof env.DATABASE_URL !== 'string' || !env.DATABASE_URL.startsWith('file:') ||
      env.DATABASE_URL.length <= 5) return null;
  const raw = env.ONEWAY_NATIVE_OWNER_PAIR_TEST_CONFIG;
  if (typeof raw !== 'string' || !raw.length || raw.length > maxConfigurationBytes ||
      Buffer.byteLength(raw, 'utf8') > maxConfigurationBytes) return null;
  try {
    const value = configuration.parse(JSON.parse(raw));
    if (value.sourceCommit !== env.RENDER_GIT_COMMIT || value.users[0] === value.users[1] ||
        value.startsAt > now || value.expiresAt <= now || value.expiresAt <= value.startsAt ||
        value.expiresAt - value.startsAt > maxDurationMilliseconds) return null;
    return Object.freeze({...value, users: Object.freeze(value.users)});
  } catch {
    return null;
  }
}
