// Copyright 2026 OneWay Technologies Inc. SPDX-License-Identifier: Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { burnStatusOwnerBinding, createBurnStatusReceipt, createRecoveryToken,
  verifyBurnStatusReceipt } from "../src/services/OneWayBurnService";

test("status capability binds owner, schedule and a distinct domain-separated random token", () => {
  const owner = randomUUID(), scheduled = new Date("2026-12-10T00:00:00.000Z");
  const receipt = createBurnStatusReceipt(owner, scheduled);
  const details = JSON.stringify(receipt.details), now = scheduled.getTime();
  assert.equal(receipt.token.length, 43);
  assert.equal(receipt.details.ownerBinding, createHash("sha256")
    .update("OneWay.AccountBurn.Owner.1\0" + owner.toLowerCase()).digest("hex"));
  assert.equal(burnStatusOwnerBinding(owner.toUpperCase()), receipt.details.ownerBinding);
  assert.ok(verifyBurnStatusReceipt(receipt.token, details, owner, scheduled, now));
  assert.equal(verifyBurnStatusReceipt(createRecoveryToken().token, details, owner, scheduled, now), null);
  assert.equal(verifyBurnStatusReceipt(receipt.token, details, randomUUID(), scheduled, now), null);
  assert.equal(verifyBurnStatusReceipt(receipt.token, details, owner, new Date(now + 1), now), null);
  assert.notEqual(receipt.details.tokenHash, createHash("sha256").update(Buffer.from(receipt.token, "base64url")).digest("hex"));
  assert.ok(!details.includes(receipt.token) && !details.includes(owner));
});

test("status capability expires exactly 90 days after scheduled deletion", () => {
  const owner = randomUUID(), scheduled = new Date("2026-12-10T00:00:00.000Z");
  const receipt = createBurnStatusReceipt(owner, scheduled), expiry = Date.parse(receipt.expiresAt);
  assert.equal(expiry - scheduled.getTime(), 90 * 86_400_000);
  const details = JSON.stringify(receipt.details);
  assert.ok(verifyBurnStatusReceipt(receipt.token, details, owner, scheduled, expiry - 1));
  assert.equal(verifyBurnStatusReceipt(receipt.token, details, owner, scheduled, expiry), null);
  assert.equal(verifyBurnStatusReceipt(receipt.token, details, owner, scheduled, expiry + 1), null);
});

test("malformed, noncanonical, oversized or altered status evidence fails closed", () => {
  const owner = randomUUID(), scheduled = new Date("2026-12-10T00:00:00.000Z");
  const receipt = createBurnStatusReceipt(owner, scheduled), now = scheduled.getTime();
  const details = JSON.stringify(receipt.details);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const noncanonical = receipt.token.slice(0, -1) + alphabet[alphabet.indexOf(receipt.token.slice(-1)) | 1];
  assert.deepEqual(Buffer.from(noncanonical, "base64url"), Buffer.from(receipt.token, "base64url"));
  for (const token of ["", noncanonical, receipt.token + "=", receipt.token + "x", receipt.token.slice(0, 42), "!".repeat(43)]) {
    assert.equal(verifyBurnStatusReceipt(token, details, owner, scheduled, now), null);
  }
  for (const altered of ["{", " ".repeat(1025), JSON.stringify({ ...receipt.details, version: 2 }),
    JSON.stringify({ ...receipt.details, unexpected: true }), JSON.stringify({ ...receipt.details, tokenHash: "0".repeat(64) }),
    JSON.stringify({ ...receipt.details, expiresAt: "2027-01-01T00:00:00.000Z" })]) {
    assert.equal(verifyBurnStatusReceipt(receipt.token, altered, owner, scheduled, now), null);
  }
  assert.equal(verifyBurnStatusReceipt(receipt.token, details, owner, scheduled, NaN), null);
});
