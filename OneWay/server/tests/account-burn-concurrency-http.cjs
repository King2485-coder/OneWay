// Run only in the disposable network:none rehearsal container with an empty DB.
// Creates synthetic @example.invalid users; never use a production DATABASE_URL.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { PrismaClient } = require('../node_modules/@prisma/client');
const bcrypt = require('../node_modules/bcryptjs');
const { executeBurnRequest } = require('../dist/services/OneWayBurnService');
const db = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });
const base = 'http://127.0.0.1:3000';
async function http(method, path, body, token) {
  const response = await fetch(base + path, { method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  return { status: response.status, body: await response.json() };
}
async function user(label, login = true) {
  const id = crypto.randomUUID(), email = 'synthetic-cas-' + crypto.randomUUID() + '@example.invalid';
  const password = crypto.randomBytes(24).toString('hex');
  await db.user.create({ data: { id, email, displayName: 'Synthetic CAS ' + label, passwordHash: await bcrypt.hash(password, 10) } });
  if (!login) return { id, password };
  const response = await http('POST', '/api/auth/login', { identifier: email, password });
  assert.equal(response.status, 200);
  return { id, password, token: response.body.token };
}
const payload = (person) => ({ password: person.password, confirmation: 'BURN MY ONEWAY ACCOUNT',
  recoveryHours: 168, exportRequested: false, ownedResourceAction: 'delete', phoneNumbersAcknowledged: true });
async function pending(person, options = {}) {
  const token = crypto.randomBytes(32).toString('base64url');
  const row = await db.accountBurnRequest.create({ data: { userId: person.id, status: 'cooling_off',
    scheduledFor: new Date(Date.now() + 86400000), authenticationMethod: 'password',
    recoveryTokenHash: crypto.createHash('sha256').update(token).digest('hex'), ...options } });
  return { row, token };
}
async function main() {
  assert.equal(process.env.ONEWAY_BURN_SYNTHETIC_TEST_ONLY, 'true');
  assert.equal(process.env.DATABASE_URL, 'file:/app/data/dev.db');
  assert.equal(process.env.ONEWAY_BANK_ENABLED, 'false');
  assert.equal(process.env.ONEWAY_DWOLLA_SANDBOX_EXECUTION_ENABLED, 'false');
  assert.equal(Boolean(process.env.ONEWAY_AI_GATEWAY_SECRET || process.env.ONEWAY_AI_SERVICE_ORIGIN), false,
    'This network-isolated fixture must not contain a real AI connection');
  assert.equal(await db.user.count(), 0, 'This fixture requires a fresh isolated database');
  const results = { syntheticOnly: true, noRealAccountDeletion: true, secretsOutput: false };

  const person = await user('parallel');
  const requests = await Promise.all([http('POST', '/api/account/burn/request', payload(person), person.token),
    http('POST', '/api/account/burn/request', payload(person), person.token)]);
  assert.equal(requests.filter(r => r.status === 202).length, 1);
  assert.ok(requests.some(r => (r.status === 409 && r.body.error === 'burn_already_requested') ||
    (r.status === 401 && r.body.error === 'account_not_active')));
  assert.equal(await db.accountBurnRequest.count({ where: { userId: person.id } }), 1);
  const accepted = requests.find(r => r.status === 202).body;
  assert.equal(accepted.statusReceiptVersion, 1);
  assert.ok(/^[A-Za-z0-9_-]{43}$/.test(accepted.statusToken));
  assert.ok(accepted.statusToken !== accepted.recoveryToken);
  const statusPath = '/api/account/burn/status/' + accepted.request.id;
  const statusBefore = await http('GET', statusPath, undefined, accepted.statusToken);
  assert.equal(statusBefore.status, 200);
  assert.equal(statusBefore.body.localErasureEligible, false);
  assert.equal(statusBefore.body.ownerBinding, crypto.createHash('sha256')
    .update('OneWay.AccountBurn.Owner.1\0' + person.id.toLowerCase()).digest('hex'));
  assert.deepEqual(Object.keys(statusBefore.body).sort(),
    ['version', 'requestId', 'ownerBinding', 'status', 'completedAt', 'scheduledFor', 'localErasureEligible'].sort());
  assert.equal((await http('GET', statusPath, undefined, accepted.recoveryToken)).status, 404);
  assert.equal((await http('GET', statusPath + '?token=' + accepted.statusToken)).status, 401);
  assert.equal((await http('GET', '/api/wallet/readiness', undefined, accepted.statusToken)).status, 401);
  assert.equal((await http('POST', '/api/account/burn/recovery/' + accepted.request.id + '/cancel', { recoveryToken: accepted.statusToken })).status, 404);
  const evidence = await db.accountBurnAuditLog.findMany({ where: { burnRequestId: accepted.request.id, event: 'burn.status_receipt.v1' } });
  assert.equal(evidence.length, 1);
  assert.ok(!evidence[0].detailsJson.includes(accepted.statusToken) && !evidence[0].detailsJson.includes(accepted.recoveryToken));
  const cancelPath = '/api/account/burn/recovery/' + accepted.request.id + '/cancel';
  const cancels = await Promise.all([http('POST', cancelPath, { recoveryToken: accepted.recoveryToken }),
    http('POST', cancelPath, { recoveryToken: accepted.recoveryToken })]);
  assert.equal(cancels.filter(r => r.status === 200).length, 1);
  assert.ok(cancels.some(r => r.status === 409 || r.status === 404));
  assert.equal((await db.user.findUniqueOrThrow({ where: { id: person.id } })).accountStatus, 'active');
  assert.equal(await db.accountBurnAuditLog.count({ where: { burnRequestId: accepted.request.id, event: 'burn.cancelled_by_recovery_token' } }), 1);
  const replay = await http('POST', cancelPath, { recoveryToken: accepted.recoveryToken });
  assert.equal(replay.status, 404);
  results.parallelRequest = { statuses: requests.map(r => r.status), accepted: 1, pendingRows: 1 };
  results.concurrentCancel = { statuses: cancels.map(r => r.status), cancelledAuditRows: 1, staleReplayStatus: replay.status };
  const cancelledStatus = await http('GET', statusPath, undefined, accepted.statusToken);
  assert.equal(cancelledStatus.status, 200);
  assert.equal(cancelledStatus.body.status, 'cancelled');
  assert.equal(cancelledStatus.body.localErasureEligible, false);

  const legacy = await user('legacy-duplicates', false);
  await db.user.update({ where: { id: legacy.id }, data: { accountStatus: 'burn_pending', loginDisabledAt: new Date(), publicProfileHiddenAt: new Date() } });
  const first = await pending(legacy), second = await pending(legacy);
  const refused = await http('POST', '/api/account/burn/recovery/' + first.row.id + '/cancel', { recoveryToken: first.token });
  assert.equal(refused.status, 409); assert.equal(refused.body.error, 'burn_no_longer_cancellable');
  assert.equal((await db.user.findUniqueOrThrow({ where: { id: legacy.id } })).accountStatus, 'burn_pending');
  const legacyRows = await db.accountBurnRequest.findMany({ where: { userId: legacy.id } });
  assert.ok(legacyRows.every(r => r.status === 'cooling_off' && r.recoveryTokenHash));
  assert.equal(await db.accountBurnAuditLog.count({ where: { burnRequestId: first.row.id } }), 0);
  results.legacyDuplicateCancel = { status: refused.status, accountStillDisabled: true, bothRowsUnchanged: true };

  const workerPerson = await user('worker', false);
  const future = await pending(workerPerson);
  await executeBurnRequest(db, future.row.id);
  assert.equal((await db.accountBurnRequest.findUniqueOrThrow({ where: { id: future.row.id } })).status, 'cooling_off');
  const cancelled = await pending(workerPerson, { status: 'cancelled', scheduledFor: new Date(Date.now() - 1000), recoveryTokenHash: null });
  await executeBurnRequest(db, cancelled.row.id);
  assert.equal((await db.accountBurnRequest.findUniqueOrThrow({ where: { id: cancelled.row.id } })).status, 'cancelled');
  const stale = await pending(workerPerson, { scheduledFor: new Date(Date.now() - 1000) });
  const cancellationRace = { accountBurnRequest: {
    findUnique: async args => { const snapshot = await db.accountBurnRequest.findUnique(args);
      await db.accountBurnRequest.update({ where: { id: stale.row.id }, data: { status: 'cancelled', recoveryTokenHash: null } }); return snapshot; },
    updateMany: args => db.accountBurnRequest.updateMany(args),
  } };
  await executeBurnRequest(cancellationRace, stale.row.id);
  assert.equal((await db.accountBurnRequest.findUniqueOrThrow({ where: { id: stale.row.id } })).status, 'cancelled');
  const held = await pending(workerPerson, { scheduledFor: new Date(Date.now() - 1000), legalHoldStatus: 'active' });
  await executeBurnRequest(db, held.row.id);
  assert.equal((await db.accountBurnRequest.findUniqueOrThrow({ where: { id: held.row.id } })).status, 'legally_restricted');
  const cleared = await pending(workerPerson, { scheduledFor: new Date(Date.now() - 1000), legalHoldStatus: 'active' });
  const clearedHoldRace = { accountBurnRequest: {
    findUnique: async args => { const snapshot = await db.accountBurnRequest.findUnique(args);
      await db.accountBurnRequest.update({ where: { id: cleared.row.id }, data: { legalHoldStatus: 'none' } }); return snapshot; },
    updateMany: args => db.accountBurnRequest.updateMany(args),
  } };
  await executeBurnRequest(clearedHoldRace, cleared.row.id);
  assert.equal((await db.accountBurnRequest.findUniqueOrThrow({ where: { id: cleared.row.id } })).status, 'cooling_off');
  assert.equal((await db.accountBurnRequest.findUniqueOrThrow({ where: { id: cleared.row.id } })).legalHoldStatus, 'none');
  assert.equal(await db.accountBurnStep.count({ where: { request: { userId: workerPerson.id } } }), 0);
  assert.ok(await db.user.findUnique({ where: { id: workerPerson.id } }));
  results.workerGuards = { futureSkipped: true, cancelledSkipped: true, staleCancellationWon: true,
    activeHoldRestrictedWithoutSteps: true, clearedHoldNotOverwritten: true, destructiveStepsStarted: 0 };

  // A real SQLite insert failure must roll back the preceding account claim.
  const rollback = await user('rollback');
  await db.$executeRawUnsafe(`CREATE TRIGGER synthetic_burn_insert_failure BEFORE INSERT ON "AccountBurnRequest" WHEN NEW."userId"='${rollback.id}' BEGIN SELECT RAISE(ABORT,'synthetic_failure'); END`);
  const failed = await http('POST', '/api/account/burn/request', payload(rollback), rollback.token);
  assert.equal(failed.status, 503);
  assert.equal((await db.user.findUniqueOrThrow({ where: { id: rollback.id } })).accountStatus, 'active');
  assert.equal(await db.accountBurnRequest.count({ where: { userId: rollback.id } }), 0);
  await db.$executeRawUnsafe('DROP TRIGGER synthetic_burn_insert_failure');
  const health = await http('GET', '/health'); assert.equal(health.status, 200);
  results.creationRollback = { status: failed.status, accountActive: true, requestsCreated: 0, serviceHealthy: true };

  const immediate = await user('completion-status');
  const submission = await http('POST', '/api/account/burn/request', { ...payload(immediate), recoveryHours: 0 }, immediate.token);
  assert.equal(submission.status, 202);
  assert.equal(submission.body.recoveryToken, null);
  const completionPath = '/api/account/burn/status/' + submission.body.request.id;
  let completed;
  for (let attempt = 0; attempt < 100; attempt++) {
    completed = await http('GET', completionPath, undefined, submission.body.statusToken);
    if (completed.body.status === 'partially_completed') break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(completed.status, 200);
  assert.equal(completed.body.status, 'partially_completed');
  assert.equal(completed.body.localErasureEligible, false);
  assert.equal(await db.user.count({ where: { id: immediate.id } }), 1);
  assert.equal((await db.accountBurnStep.findUniqueOrThrow({ where: {
    burnRequestId_subsystem: { burnRequestId: submission.body.request.id, subsystem: 'ai_workspace' },
  } })).status, 'failed');
  let syntheticCleanups = 0;
  await executeBurnRequest(db, submission.body.request.id, { purgeAIWorkspace: async owner => {
    assert.equal(owner, immediate.id); syntheticCleanups++;
  } });
  assert.equal(syntheticCleanups, 1);
  completed = await http('GET', completionPath, undefined, submission.body.statusToken);
  assert.equal(completed.body.status, 'completed');
  assert.equal(completed.body.localErasureEligible, true);
  assert.ok(completed.body.completedAt);
  assert.equal(await db.user.count({ where: { id: immediate.id } }), 0);
  assert.equal((await http('GET', completionPath, undefined, accepted.statusToken)).status, 404);
  const beforeRead = await db.accountBurnAuditLog.count({ where: { burnRequestId: submission.body.request.id } });
  assert.equal((await http('GET', completionPath, undefined, submission.body.statusToken)).status, 200);
  assert.equal(await db.accountBurnAuditLog.count({ where: { burnRequestId: submission.body.request.id } }), beforeRead);
  await db.accountBurnRequest.update({ where: { id: submission.body.request.id }, data: { legalHoldStatus: 'active' } });
  assert.equal((await http('GET', completionPath, undefined, submission.body.statusToken)).body.localErasureEligible, false);
  await db.accountBurnAuditLog.create({ data: { burnRequestId: submission.body.request.id, event: 'burn.status_receipt.v1', detailsJson: evidence[0].detailsJson } });
  assert.equal((await http('GET', completionPath, undefined, submission.body.statusToken)).status, 404);
  results.statusReceipt = { distinctCapability: true, ownerBound: true, pendingNotEligible: true,
    unavailableAIKeepsCredentialsAndReceiptIneligible: true, syntheticRetryCompletes: true,
    cancelledNotEligible: true, recoveryTokenDenied: true, statusTokenCannotCancel: true,
    queryTokenDenied: true, accountAuthenticationDenied: true, noRawTokensPersisted: true,
    sparseResponse: true, completedAfterUserDeletion: true, wrongRequestTokenDenied: true,
    activeHoldBlocksErasure: true, duplicateEvidenceDenied: true, readsDoNotWrite: true };
  console.log(JSON.stringify(results));
}
main().catch(e => { console.error(JSON.stringify({ syntheticConcurrencyFixtureFailed: true, message: String(e.message).slice(0, 1200) })); process.exitCode = 1; })
  .finally(() => db.$disconnect());
