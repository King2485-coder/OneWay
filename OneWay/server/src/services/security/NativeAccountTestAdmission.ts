// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import {z} from 'zod';

const configuration=z.object({version:z.literal(1),purpose:z.literal('owner-two-account-development-test'),
  sourceCommit:z.string().regex(/^[a-f0-9]{40}$/),users:z.tuple([z.string().uuid(),z.string().uuid()]),
  startsAt:z.number().int().safe().nonnegative(),expiresAt:z.number().int().safe().positive()}).strict();
export type NativeAccountTestAdmission=z.infer<typeof configuration>;

/** Separate, bounded owner test admission. Never a production release approval.
 * No setting enables a third account, changes public status, or removes proofs.
 * An exact deployed commit must be named again after any source deployment. */
export function nativeAccountTestAdmission(env:NodeJS.ProcessEnv=process.env,now=Date.now()):NativeAccountTestAdmission|null{
  if(!Number.isSafeInteger(now)||now<0)return null;
  if(env.NODE_ENV!=='production'||env.ONEWAY_NATIVE_E2EE_REHEARSAL==='true'||
    env.ONEWAY_NATIVE_E2EE_AUDIENCE!=='urn:oneway:native:production:v1'||!env.DATABASE_URL?.startsWith('file:'))return null;
  try{
    const value=configuration.parse(JSON.parse(env.ONEWAY_NATIVE_ACCOUNT_TEST_CONFIG??''));
    if(value.sourceCommit!==env.RENDER_GIT_COMMIT||new Set(value.users).size!==2||
      value.users.some(id=>id!==id.toLowerCase()||id==='00000000-0000-0000-0000-000000000000')||
      value.startsAt>now||value.expiresAt<=now||value.expiresAt<=value.startsAt||value.expiresAt-value.startsAt>2*3600000)return null;
    return value;
  }catch{return null;}
}
