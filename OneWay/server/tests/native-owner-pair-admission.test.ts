// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import {nativeOwnerPairAdmission} from '../src/services/security/NativeOwnerPairAdmission';

// Pure metadata fixtures. No credentials, database, server or account is used.
const now = 1800000000000;
const commit = 'a'.repeat(40);
const owner = '11111111-1111-4111-8111-111111111111';
const peer = '22222222-2222-4222-8222-222222222222';
const outsider = '33333333-3333-4333-8333-333333333333';
const policy = {
  version: 1, purpose: 'owner-approved-onp-pair-test',
  audience: 'urn:oneway:native:production:v1', sourceCommit: commit,
  users: [owner, peer], startsAt: now - 1, expiresAt: now + 3600000
};
const environment = (change: object = {}): NodeJS.ProcessEnv => ({
  NODE_ENV: 'production', DATABASE_URL: 'file:/synthetic-owner-pair-test-not-used.db',
  ONEWAY_NATIVE_E2EE_AUDIENCE: policy.audience, RENDER_GIT_COMMIT: commit,
  ONEWAY_NATIVE_OWNER_PAIR_TEST_CONFIG: JSON.stringify({...policy, ...change})
});

test('a current explicit policy names exactly its two accounts and claims no review approval', () => {
  const value = nativeOwnerPairAdmission(environment(), now);
  assert.deepEqual(value, policy);
  assert.deepEqual(value?.users, [owner, peer]);
  assert.equal(value?.users.includes(outsider), false);
  assert.deepEqual(Object.keys(value!).sort(), Object.keys(policy).sort());
  assert.equal(Object.hasOwn(value!, 'approved'), false);
  assert.equal(Object.hasOwn(value!, 'security'), false);
});

test('default, old test configuration and a bare enable flag cannot admit the owner pair', () => {
  assert.equal(nativeOwnerPairAdmission({}, now), null);
  const empty = {...environment(), ONEWAY_NATIVE_OWNER_PAIR_TEST_CONFIG: ''};
  assert.equal(nativeOwnerPairAdmission(empty, now), null);
  assert.equal(nativeOwnerPairAdmission({...empty,
    ONEWAY_NATIVE_ACCOUNT_TEST_CONFIG: JSON.stringify(policy),
    ONEWAY_NATIVE_E2EE_ENABLED: 'true'
  }, now), null);
  assert.equal(nativeOwnerPairAdmission(environment({purpose: 'owner-two-account-development-test'}), now), null);
  assert.equal(nativeOwnerPairAdmission(environment({purpose: 'oneway-native-production-release'}), now), null);
});

test('deployment environment must retain production, exact audience, local SQLite and no rehearsal', () => {
  for (const patch of [
    {NODE_ENV: 'test'}, {NODE_ENV: 'development'}, {NODE_ENV: ''},
    {ONEWAY_NATIVE_E2EE_AUDIENCE: ''}, {ONEWAY_NATIVE_E2EE_AUDIENCE: 'other'},
    {DATABASE_URL: ''}, {DATABASE_URL: 'file:'}, {DATABASE_URL: 'postgresql://synthetic/unused'},
    {ONEWAY_NATIVE_E2EE_REHEARSAL: 'true'}, {RENDER_GIT_COMMIT: ''},
    {RENDER_GIT_COMMIT: 'b'.repeat(40)}, {RENDER_GIT_COMMIT: commit.toUpperCase()}
  ]) assert.equal(nativeOwnerPairAdmission({...environment(), ...patch}, now), null, JSON.stringify(patch));
});

test('only two distinct canonical lowercase nonzero UUIDs may be named', () => {
  for (const users of [
    [], [owner], [owner, peer, outsider], [owner, owner], ['*', peer],
    ['00000000-0000-0000-0000-000000000000', peer], [owner, null],
    ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'.toUpperCase(), peer],
    [owner.replaceAll('-', ''), peer], {owner, peer}
  ]) assert.equal(nativeOwnerPairAdmission(environment({users}), now), null, JSON.stringify(users));
});

test('policy version, purpose, audience, commit and unexpected fields are strict', () => {
  for (const patch of [
    {version: 2}, {version: '1'}, {purpose: ''}, {purpose: 'production'},
    {audience: 'urn:oneway:native:staging:v1'}, {sourceCommit: 'b'.repeat(40)},
    {sourceCommit: 'A'.repeat(40)}, {sourceCommit: 'a'.repeat(39)},
    {sourceCommit: 'a'.repeat(41)}, {approved: true}, {security: {approved: true}},
    {extra: false}, {scope: 'all-compatible-direct-accounts'}
  ]) assert.equal(nativeOwnerPairAdmission(environment(patch), now), null, JSON.stringify(patch));
});

test('malformed, non-object, blank and oversized configurations stay closed', () => {
  for (const raw of ['', ' ', '{', 'null', '[]', 'true', '"text"',
    ' '.repeat(4097), JSON.stringify({...policy, extra: 'x'.repeat(4096)}),
    ' '.repeat(4096) + JSON.stringify(policy),
    JSON.stringify({...policy, extra: '😀'.repeat(1100)})
  ]) assert.equal(nativeOwnerPairAdmission({...environment(), ONEWAY_NATIVE_OWNER_PAIR_TEST_CONFIG: raw}, now), null);
});

test('the exact configuration byte limit permits valid JSON and rejects one extra byte', () => {
  const raw = JSON.stringify(policy);
  const atLimit = raw + ' '.repeat(4096 - Buffer.byteLength(raw, 'utf8'));
  assert.equal(Buffer.byteLength(atLimit, 'utf8'), 4096);
  assert.deepEqual(nativeOwnerPairAdmission({...environment(), ONEWAY_NATIVE_OWNER_PAIR_TEST_CONFIG: atLimit}, now), policy);
  assert.equal(nativeOwnerPairAdmission({...environment(), ONEWAY_NATIVE_OWNER_PAIR_TEST_CONFIG: atLimit + ' '}, now), null);
});

test('start and expiry boundaries allow at most two hours and close exactly at expiry', () => {
  const exact = environment({startsAt: now, expiresAt: now + 7200000});
  assert.ok(nativeOwnerPairAdmission(exact, now));
  assert.ok(nativeOwnerPairAdmission(exact, now + 7199999));
  assert.equal(nativeOwnerPairAdmission(exact, now + 7200000), null);
  for (const patch of [
    {startsAt: now + 1}, {expiresAt: now}, {expiresAt: now - 1},
    {startsAt: now, expiresAt: now}, {startsAt: now, expiresAt: now - 1},
    {startsAt: now, expiresAt: now + 7200001}, {startsAt: -1},
    {expiresAt: 0}, {startsAt: now - 0.5}, {expiresAt: now + 0.5},
    {startsAt: Number.MAX_SAFE_INTEGER + 1}, {expiresAt: Number.MAX_SAFE_INTEGER + 1},
    {startsAt: '1800000000000'}, {expiresAt: null}
  ]) assert.equal(nativeOwnerPairAdmission(environment(patch), now), null, JSON.stringify(patch));
  assert.ok(nativeOwnerPairAdmission(environment({startsAt: 0, expiresAt: 7200000}), 0));
});

test('invalid evaluation clocks cannot produce admission', () => {
  for (const clock of [NaN, Infinity, -Infinity, -1, now + 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(nativeOwnerPairAdmission(environment(), clock), null);
  }
});

test('each evaluation rechecks changes and cannot extend an expired policy from a cached result', () => {
  const env = environment();
  const accepted = nativeOwnerPairAdmission(env, now);
  assert.ok(accepted);
  assert.equal(nativeOwnerPairAdmission(env, policy.expiresAt), null);
  env.RENDER_GIT_COMMIT = 'b'.repeat(40);
  assert.equal(nativeOwnerPairAdmission(env, now), null);
  env.RENDER_GIT_COMMIT = commit;
  env.ONEWAY_NATIVE_OWNER_PAIR_TEST_CONFIG = JSON.stringify({...policy, users: [owner, outsider]});
  assert.deepEqual(nativeOwnerPairAdmission(env, now)?.users, [owner, outsider]);
  delete env.ONEWAY_NATIVE_OWNER_PAIR_TEST_CONFIG;
  assert.equal(nativeOwnerPairAdmission(env, now), null);
  assert.deepEqual(accepted.users, [owner, peer]);
});

test('admitted metadata is deeply frozen and evaluation never changes the supplied environment', () => {
  const env = environment();
  const before = {...env};
  const value = nativeOwnerPairAdmission(env, now)!;
  assert.deepEqual(env, before);
  assert.ok(Object.isFrozen(value));
  assert.ok(Object.isFrozen(value.users));
  assert.throws(() => Object.defineProperty(value.users, '2', {value: outsider}), TypeError);
  assert.throws(() => Object.defineProperty(value, 'expiresAt', {value: value.expiresAt + 7200000}), TypeError);
  assert.deepEqual(nativeOwnerPairAdmission(env, now)?.users, [owner, peer]);
});
