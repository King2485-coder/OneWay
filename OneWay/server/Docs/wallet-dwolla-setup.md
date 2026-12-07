# OneWay Wallet: sandbox approvals and settlement

December 6, 2026. Real transfers remain unconditionally disabled. These
components support a separately admitted sandbox test; credentials, a signed
notification or a successful test do not approve OneWay's production program.

## Connection and encryption

OAuth uses `Accept: application/json`; Dwolla resource requests retain HAL.
Reusing the resource header for OAuth caused a misleading 401 with otherwise
matching credentials. The saved sandbox connection and an earlier $1 fake
bank-to-bank transfer have now been independently verified.

`node scripts/verify-dwolla-connection.cjs` uses saved private credentials and
checks the expected account/environment without submitting a transfer. Keep
credentials and webhook secrets out of the app, Git and logs.

Workspace, authorization, transfer, webhook and reconciliation records use the
existing authenticated server field-encryption service. Missing keys fail
closed. Provider traffic uses HTTPS with redirect refusal and bounded responses.
Payment processing is distinct from chat end-to-end encryption. No chat keys or
rollout settings change in this work.

## Exact consent and single submission

Financial routes require a genuine expiring HS256 session, canonical identity
and current password epoch. Disabled, hidden or inactive accounts are refused.
A payment review binds payer, recipient, exact integer USD cents, banks,
account/environment and stable intent ID. Approval expires, requires a freshly
server-verified password, and has durable attempt limits. This is password
step-up, not a claim of biometric or MFA verification.

An approve request without `executeSandbox:true` remains review-only and records
`approved_disabled`, even if configuration changes. It never becomes queued
authorization. A new sandbox send requires explicit consent displaying the
amount, the exact current digest, both parties admitted as test users and no
more than $1. The iPhone labels this as a test; real execution remains false.

The server rechecks current accounts, contacts, verification and bank ownership,
then commits one submission claim before the only provider POST. The intent UUID
is the idempotency key and correlation ID. A returned provider ID is saved
before follow-up reads. Lost responses never cause automatic resubmission.
Submitted payments cannot be canceled by changing local state.

## Signed delivery and settlement

Register `https://api.oneway.is/api/wallet/providers/dwolla/webhook` in the same
Dwolla sandbox application with the matching private runtime secret. Inspect
existing subscriptions first. A genuine provider delivery must be verified;
locally signed fixtures do not establish live delivery.

The receiver authenticates original bytes using
`X-Request-Signature-SHA-256`, pins account/environment/resource links, and
encrypts the immutable event. Exact duplicates acknowledge once across restarts;
changed content under an existing event ID is rejected. Provider reads run
outside the delivery request.

The read-only sandbox worker processes bounded batches every 30 seconds only
with a configured account, webhook secret and encryption. Durable leases protect
independent workers. Event backoff prevents old failures from starving new
deliveries. Due-transfer reads recover missing/early notifications and restarts.

Reconciliation checks exact intent/customer correlation, historical bank
membership, and reciprocal debit/main/final-credit links. A processed main hop
is not final bank settlement: every required leg must be processed. Verified
late bank failures can mark returns; old completion events cannot resurrect a
payment. Unknown IDs use a bounded complete correlation search and exact chain
matching without another POST. Ambiguous proof remains held for fresh reads or
operator review.

Journal state, reconciliation outcome and private notices commit together.
Notices distinguish pending, uncertain, settled, failed and returned payments;
lock-screen alerts remain generic. No webhook or worker credits a spendable
OneWay balance. A bank-to-bank settlement is not a wallet deposit or ledger
credit.

## Configuration and release

See `deploy/dwolla-wallet-preparation.env.example`. Setup admission and sandbox
execution are separate default-off controls. Both parties must be listed as
synthetic test users. No flag enables production transfers. Operator tests use
isolated private databases and durable encrypted mutation journals.

Targeted tests cover exact consent, expiry/revocation, competing submitters,
lost responses, signed event deduplication, missed notifications, final-leg
settlement, late returns, ciphertext tampering and production refusal. Signed
simulator checks exercise explicit test approval and status/alert UI. These
checks are separate from genuine provider testing and production approval.

Dwolla must approve/configure the actual production consumer program before a
separately reviewed activation. Public Send/Pay/Add/Withdraw capabilities stay
closed. Existing money-request records do not authorize charging an account;
their public pay route remains closed. Marketplace payouts do not grant
permission for personal transfers. No pricing agreement is accepted here.

Protocol references:
[OAuth](https://developers.dwolla.com/docs/api-reference/tokens/create-an-application-access-token),
[webhook registration](https://developers.dwolla.com/docs/api-reference/webhook-subscriptions/create-a-webhook-subscription),
[delivery](https://developers.dwolla.com/docs/working-with-webhooks),
[transfer lifecycle](https://developers.dwolla.com/docs/transfer-lifecycle),
[correlation search](https://developers.dwolla.com/docs/api-reference/transfers/list-and-search-transfers-for-a-customer).
