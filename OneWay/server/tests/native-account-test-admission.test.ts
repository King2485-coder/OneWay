// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import test from 'node:test';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';
import {nativeAccountTestAdmission} from '../src/services/security/NativeAccountTestAdmission';
const now=1800000000000,commit='a'.repeat(40),policy={version:1,purpose:'owner-two-account-development-test',sourceCommit:commit,users:[randomUUID(),randomUUID()],startsAt:now-1,expiresAt:now+3600000};
const environment=(change:object={})=>({NODE_ENV:'production',DATABASE_URL:'file:/private/oneway.db',ONEWAY_NATIVE_E2EE_AUDIENCE:'urn:oneway:native:production:v1',RENDER_GIT_COMMIT:commit,ONEWAY_NATIVE_ACCOUNT_TEST_CONFIG:JSON.stringify({...policy,...change})});
test('test admission is explicit, exact-commit, two-account and at most two hours',()=>{
 assert.deepEqual(nativeAccountTestAdmission(environment(),now),policy);
 for(const change of [{users:[policy.users[0],policy.users[0]]},{users:[...policy.users,randomUUID()]},{users:['*',policy.users[0]]},{users:['00000000-0000-0000-0000-000000000000',policy.users[1]]},{expiresAt:now},{startsAt:now+1},{expiresAt:now+3*3600000},{sourceCommit:'b'.repeat(40)},{purpose:'production'},{extra:true}])assert.equal(nativeAccountTestAdmission(environment(change),now),null);
 for(const change of [{NODE_ENV:'test'},{ONEWAY_NATIVE_ACCOUNT_TEST_CONFIG:''},{ONEWAY_NATIVE_E2EE_AUDIENCE:'other'},{DATABASE_URL:'postgresql://invalid'},{RENDER_GIT_COMMIT:''},{ONEWAY_NATIVE_E2EE_REHEARSAL:'true'}])assert.equal(nativeAccountTestAdmission({...environment(),...change},now),null);
});
test('expiry and source change close admission without changing any public release flag',()=>{
 assert.equal(nativeAccountTestAdmission(environment(),policy.expiresAt),null);
 assert.equal(nativeAccountTestAdmission({...environment(),RENDER_GIT_COMMIT:'b'.repeat(40)},now),null);
 assert.equal(nativeAccountTestAdmission({},now),null);
});
test('invalid clocks cannot admit an expired two-account test',()=>{
 const expired=environment({startsAt:now-3600000,expiresAt:now-1});
 assert.equal(nativeAccountTestAdmission(expired,now),null);
 assert.equal(nativeAccountTestAdmission(expired,Number.NaN),null);
 for(const clock of [Number.NaN,Number.POSITIVE_INFINITY,Number.NEGATIVE_INFINITY,-1,now+0.5])
  assert.equal(nativeAccountTestAdmission(environment(),clock),null);
 assert.deepEqual(nativeAccountTestAdmission(environment(),now),policy);
});
