// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { LedgerBalanceService, LedgerBalanceError, type LedgerPostInput } from '../src/services/ledger/LedgerBalanceService';

// Entirely fictional SQLite accounting. No routes, providers, or network calls.
const folder = mkdtempSync(join(tmpdir(), 'oneway-ledger-safety-'));
const database = 'file:' + join(folder, 'test.db');
writeFileSync(join(folder, 'test.db'), '');
const db = new PrismaClient({ datasources: { db: { url: database } } });
const otherDb = new PrismaClient({ datasources: { db: { url: database } } });
const ledger = new LedgerBalanceService(db), otherLedger = new LedgerBalanceService(otherDb);
const fixture = () => ({ owner: randomUUID(), peer: randomUUID(), account: 'wallet:' + randomUUID() + ':available', counterpart: 'wallet:' + randomUUID() + ':available' });
const deposit = (accountId: string, extra: Partial<LedgerPostInput> = {}): LedgerPostInput => ({ accountId, amountCents: 100, type: 'deposit', direction: 'credit', externalId: randomUUID(), ...extra });
const errorCode = (code: string) => (error: unknown) => error instanceof LedgerBalanceError && error.code === code;
const conflict = (error: unknown) => error instanceof LedgerBalanceError && error.statusCode === 409;
const rows = (table: string) => db.$queryRawUnsafe<any[]>(`SELECT * FROM ${table}`);

before(async () => { await ledger.createAccountIfMissing({ accountId: 'fixture:init' }); await otherLedger.getAvailableBalance('fixture:init'); });
beforeEach(async () => { for (const table of ['ledger_entries', 'ledger_reconciliations', 'ledger_transactions', 'accounts']) await db.$executeRawUnsafe(`DELETE FROM ${table}`); });
after(async () => { await Promise.all([db.$disconnect(), otherDb.$disconnect()]); rmSync(folder, { recursive: true, force: true }); });

async function assertBalanced() {
  const entries = await rows('ledger_entries');
  assert.equal(entries.reduce((sum, entry) => sum + (entry.direction === 'credit' ? entry.amount_cents : -entry.amount_cents), 0), 0);
  assert.equal(entries.length, (await rows('ledger_transactions')).length * 2);
}

test('fractional, non-finite, unsafe and storage-overflow amounts never post or create accounts', async () => {
  for (const amountCents of [0, -1, 0.9, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER, 2_147_483_648]) {
    await assert.rejects(ledger.postLedgerTransaction(deposit('fixture:invalid', { amountCents })), errorCode('invalid_amount'));
  }
  assert.equal((await rows('accounts')).length, 0);
  assert.equal((await rows('ledger_entries')).length, 0);
  const accepted = await ledger.postLedgerTransaction(deposit('fixture:maximum', { amountCents: 2_147_483_647 }));
  assert.equal(accepted.projection.availableBalance, 2_147_483_647);
  await assert.rejects(ledger.postLedgerTransaction(deposit('fixture:maximum', { amountCents: 1 })), errorCode('invalid_amount'));
  assert.equal((await rows('ledger_transactions')).length, 1);
  assert.equal((await ledger.getAvailableBalance('fixture:maximum')).availableBalance, 2_147_483_647);
  await assertBalanced();
});

test('account currency, owner, status and overdraft policy cannot be silently repurposed', async () => {
  const p = fixture();
  for (const currency of ['', 'EU', '123', 'US D', 'US💵']) await assert.rejects(ledger.postLedgerTransaction(deposit(p.account, { currency })), errorCode('invalid_currency'));
  await ledger.createAccountIfMissing({ accountId: p.account, userId: p.owner, currency: 'usd' });
  await ledger.createAccountIfMissing({ accountId: p.account, userId: p.owner, currency: 'USD', allowNegativeBalance: false });
  await assert.rejects(ledger.createAccountIfMissing({ accountId: p.account, userId: p.peer }), conflict);
  await assert.rejects(ledger.createAccountIfMissing({ accountId: p.account, currency: 'EUR' }), conflict);
  await assert.rejects(ledger.createAccountIfMissing({ accountId: p.account, allowNegativeBalance: true }), conflict);
  await assert.rejects(ledger.postLedgerTransaction(deposit(p.account, { currency: 'EUR' })), conflict);
  const account = (await rows('accounts'))[0];
  assert.equal(account.user_id, p.owner); assert.equal(account.currency, 'USD'); assert.equal(Boolean(account.allow_negative_balance), false);
  await db.$executeRawUnsafe("UPDATE accounts SET status='closed' WHERE id=?", p.account);
  await assert.rejects(ledger.postLedgerTransaction(deposit(p.account)), conflict);
  assert.equal((await rows('ledger_transactions')).length, 0);
});

test('both debit sides and the selected available or pending bucket require real funds', async () => {
  const p = fixture();
  await ledger.postLedgerTransaction(deposit(p.account, { balanceBucket: 'pending' }));
  await assert.rejects(ledger.postLedgerTransaction(deposit(p.account, { type: 'withdrawal', direction: 'debit', amountCents: 1 })), errorCode('insufficient_funds'));
  await assert.rejects(ledger.postLedgerTransaction(deposit(p.account, { type: 'withdrawal', direction: 'debit', balanceBucket: 'pending', amountCents: 101 })), errorCode('insufficient_funds'));
  await assert.rejects(ledger.postLedgerTransaction(deposit(p.account, { counterpartyAccountId: p.counterpart, amountCents: 1 })), errorCode('insufficient_funds'));
  assert.equal((await rows('accounts')).some(row => row.id === p.counterpart), false, 'Failed transfer must roll back its new counterpart.');
  await ledger.postLedgerTransaction(deposit(p.account, { type: 'withdrawal', direction: 'debit', balanceBucket: 'pending', amountCents: 60 }));
  const balance = await ledger.getAvailableBalance(p.account);
  assert.equal(balance.availableBalance, 0); assert.equal(balance.pendingBalance, 40);
  await assertBalanced();
});

test('independent SQLite clients cannot overdraw one shared source with concurrent transfers', async () => {
  for (let iteration = 0; iteration < 5; iteration++) {
    const p = fixture(); await ledger.postLedgerTransaction(deposit(p.account));
    await otherLedger.getAvailableBalance(p.account);
    const transfer = (): LedgerPostInput => deposit(p.account, { type: 'withdrawal', direction: 'debit', amountCents: 75, counterpartyAccountId: p.counterpart });
    const results = await Promise.allSettled([ledger.postLedgerTransaction(transfer()), otherLedger.postLedgerTransaction(transfer())]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    const denied = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
    assert.ok(errorCode('insufficient_funds')(denied.reason), String(denied.reason));
    assert.equal((await ledger.getAvailableBalance(p.account)).availableBalance, 25);
    assert.equal((await ledger.getAvailableBalance(p.counterpart)).availableBalance, 75);
  }
  assert.equal((await rows('ledger_transactions')).length, 10);
  await assertBalanced();
});

test('concurrent identical retries and a restarted client post exactly one complete double entry', async () => {
  const p = fixture(), input = deposit(p.account, { externalId: '  stable-event  ', unitTxId: 'unit-fixture', stripeId: 'stripe-fixture', metadata: { b: 2, a: { y: 2, x: 1 } }, description: 'Synthetic credit' });
  const [first, repeated] = await Promise.all([ledger.postLedgerTransaction(input), otherLedger.postLedgerTransaction({ ...input, metadata: { a: { x: 1, y: 2 }, b: 2 } })]);
  assert.equal(first.transactionId, repeated.transactionId);
  assert.deepEqual([first.status, repeated.status].sort(), ['idempotent_replay', 'posted']);
  const restartDb = new PrismaClient({ datasources: { db: { url: database } } });
  try { assert.equal((await new LedgerBalanceService(restartDb).postLedgerTransaction(input)).status, 'idempotent_replay'); }
  finally { await restartDb.$disconnect(); }
  assert.equal((await rows('ledger_transactions')).length, 1);
  assert.equal((await ledger.getAvailableBalance(p.account)).availableBalance, 100);
  await assertBalanced();
});

test('a global provider reference cannot be replayed with a different financial intent or account', async () => {
  const p = fixture(), input = deposit(p.account, { externalId: 'exact-event', unitTxId: 'exact-unit', stripeId: 'exact-stripe', description: 'Original', metadata: { order: 'fictional-order' } });
  await ledger.postLedgerTransaction(input);
  for (const changed of [
    { accountId: p.counterpart }, { amountCents: 101 }, { type: 'adjustment' }, { direction: 'debit' },
    { balanceBucket: 'pending' }, { currency: 'EUR' }, { counterpartyAccountId: 'system:another-clearing' },
    { unitTxId: 'different-unit' }, { stripeId: null }, { externalId: 'different-event' },
    { description: 'Changed' }, { metadata: { order: 'another-order' } }, { reverseOfTransactionId: randomUUID() },
  ] as Array<Partial<LedgerPostInput>>) {
    await assert.rejects(ledger.postLedgerTransaction({ ...input, ...changed }), conflict, JSON.stringify(changed));
  }
  assert.equal((await rows('ledger_transactions')).length, 1);
  assert.equal((await rows('accounts')).length, 2, 'Rejected retries must not leave additional accounts.');
  assert.equal((await ledger.getAvailableBalance(p.account)).availableBalance, 100);
  await assertBalanced();
});

test('references resolving to two different transactions fail rather than picking the first', async () => {
  const p = fixture();
  const first = deposit(p.account, { externalId: 'first-reference', unitTxId: 'first-unit' });
  await ledger.postLedgerTransaction(first);
  await ledger.postLedgerTransaction(deposit(p.account, { externalId: 'second-reference', unitTxId: 'second-unit' }));
  await assert.rejects(ledger.postLedgerTransaction({ ...first, unitTxId: 'second-unit' }), errorCode('ledger_idempotency_conflict'));
  assert.equal((await ledger.getAvailableBalance(p.account)).availableBalance, 200);
  await assertBalanced();
});

test('self transfers, mismatched counterparty currency and frozen debited accounts never post', async () => {
  const p = fixture();
  await assert.rejects(ledger.postLedgerTransaction(deposit(p.account, { counterpartyAccountId: p.account })), conflict);
  await ledger.createAccountIfMissing({ accountId: p.counterpart, currency: 'EUR' });
  await assert.rejects(ledger.postLedgerTransaction(deposit(p.account, { counterpartyAccountId: p.counterpart })), conflict);
  assert.equal((await rows('ledger_transactions')).length, 0);
  const funded = fixture(); await ledger.postLedgerTransaction(deposit(funded.counterpart));
  await db.$executeRawUnsafe("UPDATE accounts SET status='frozen' WHERE id=?", funded.counterpart);
  await assert.rejects(ledger.postLedgerTransaction(deposit(funded.account, { counterpartyAccountId: funded.counterpart })), conflict);
  assert.equal((await rows('accounts')).some(row => row.id === funded.account), false);
  assert.equal((await rows('ledger_transactions')).length, 1);
});

test('negative system clearing and authorized corrections remain valid; reversal races cannot double-credit', async () => {
  const p = fixture(), original = await ledger.postLedgerTransaction(deposit(p.account));
  assert.equal((await ledger.getAvailableBalance('system:external-settlement')).availableBalance, -100);
  await ledger.postLedgerTransaction(deposit(p.account, { type: 'withdrawal', direction: 'debit' }));
  const correction = { accountId: p.account, transactionId: original.transactionId, externalId: 'one-reversal' };
  const [first, repeated] = await Promise.all([ledger.reverseTransaction(correction), otherLedger.reverseTransaction(correction)]);
  assert.equal(first.transactionId, repeated.transactionId);
  assert.equal((await ledger.getAvailableBalance(p.account)).availableBalance, -100);
  await assert.rejects(ledger.reverseTransaction({ ...correction, externalId: 'another-reversal' }), errorCode('ledger_idempotency_conflict'));
  await assert.rejects(ledger.reverseTransaction({ ...correction, accountId: p.counterpart }), errorCode('ledger_transaction_not_found'));
  const account = (await rows('accounts')).find(row => row.id === p.account);
  assert.equal(Boolean(account.allow_negative_balance), false, 'An explicit correction must not change account overdraft policy.');
  assert.equal((await rows('ledger_transactions')).length, 3);
  const reversed = (await rows('ledger_transactions')).find(row => row.id === original.transactionId);
  assert.ok(reversed.reversed_at);
  await assertBalanced();
});

test('table initialization belongs to each database client rather than global process state', async () => {
  const filename = join(folder, 'independent.db'); writeFileSync(filename, '');
  const independent = new PrismaClient({ datasources: { db: { url: 'file:' + filename } } });
  try { const result = await new LedgerBalanceService(independent).postLedgerTransaction(deposit('fixture:independent')); assert.equal(result.projection.availableBalance, 100); }
  finally { await independent.$disconnect(); }
  assert.equal((await rows('ledger_transactions')).length, 0);
});


test('a credited target cannot bypass funds checks on its real non-system counterparty', async () => {
  const p = fixture(); await ledger.postLedgerTransaction(deposit(p.counterpart));
  const input = deposit(p.account, { counterpartyAccountId: p.counterpart, amountCents: 70 });
  await ledger.postLedgerTransaction(input);
  assert.equal((await ledger.getAvailableBalance(p.account)).availableBalance, 70);
  assert.equal((await ledger.getAvailableBalance(p.counterpart)).availableBalance, 30);
  await assert.rejects(ledger.postLedgerTransaction({ ...input, externalId: randomUUID(), amountCents: 31 }), errorCode('insufficient_funds'));
  await assertBalanced();
});

test('two different reversal references racing for one original cannot both post', async () => {
  const p = fixture(), original = await ledger.postLedgerTransaction(deposit(p.account));
  const results = await Promise.allSettled([
    ledger.reverseTransaction({ accountId: p.account, transactionId: original.transactionId, externalId: 'reverse-a' }),
    otherLedger.reverseTransaction({ accountId: p.account, transactionId: original.transactionId, externalId: 'reverse-b' }),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const denied = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
  assert.ok(errorCode('ledger_idempotency_conflict')(denied.reason));
  assert.equal((await ledger.getAvailableBalance(p.account)).availableBalance, 0);
  assert.equal((await rows('ledger_transactions')).length, 2);
  await assertBalanced();
});

test('corrupted stored metadata cannot be accepted as an empty matching retry', async () => {
  const p = fixture(), input = deposit(p.account), original = await ledger.postLedgerTransaction(input);
  await db.$executeRawUnsafe('UPDATE ledger_transactions SET metadata_json=? WHERE id=?', '{', original.transactionId);
  await assert.rejects(ledger.postLedgerTransaction(input), errorCode('ledger_idempotency_conflict'));
  assert.equal((await rows('ledger_transactions')).length, 1);
  assert.equal((await ledger.getAvailableBalance(p.account)).availableBalance, 100);
});


test('a prefunded system account keeps its deliberate no-overdraft policy', async () => {
  const p = fixture(), system = 'system:prefunded';
  await ledger.postLedgerTransaction(deposit(system));
  await ledger.postLedgerTransaction(deposit(p.account, { counterpartyAccountId: system, amountCents: 50 }));
  assert.equal((await ledger.getAvailableBalance(system)).availableBalance, 50);
  await assert.rejects(ledger.postLedgerTransaction(deposit(p.account, { counterpartyAccountId: system, amountCents: 51 })), errorCode('insufficient_funds'));
  assert.equal(Boolean((await rows('accounts')).find(row => row.id === system).allow_negative_balance), false);
  await assertBalanced();
});
