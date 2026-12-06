# OneWay Wallet: Dwolla connection preparation

December 5, 2026. The owner selected Dwolla as the target for the first US-dollar
personal-transfer integration. This prepares a connection; it does not open a
provider account, accept pricing, approve a program, or enable money movement.

## Implemented

Payment requests are real, encrypted, participant-owned records. Creation needs
a genuine current account session, reciprocal contact approval and explicit
confirmation. Exact retries cannot change the recipient, cents, note or expiry.
Cancel, decline, expiry and revocation persist actual state. A request is not
authorization to charge an account, and `pending` never means money has moved.

Ledger posting now checks balances and writes entries in one transaction.
Retries compare the complete intent, amounts are exact bounded integer cents,
and account/currency and reversal guards remain enforced. System accounting is
kept separate from spendable user funds. An internal ledger balance is not
evidence of a provider-held bank deposit.

The Dwolla client uses the documented API without adding an SDK dependency. It
binds OAuth credentials to the expected provider account and environment,
validates resource links and funding-source membership, bounds requests and
responses, and preserves stable transfer identifiers. It does not automatically
retry ambiguous transfer submissions. Production writes are refused; even test
writes default off. Customer-only transfer links do not prove which funding
source was used; missing evidence fails closed.

The raw-byte webhook endpoint validates the provider signature, account,
environment and resource identity, and encrypts events into a durable held inbox.
Duplicates are checked across restarts and processes. Unsafe numeric extensions,
invalid UTF-8 and noncanonical UUIDs are refused. A completion notification does
not credit a balance or mark a request paid. Reconciliation is not active yet.

All consumer money-execution capabilities remain false. No amount of toggling
`ONEWAY_BANK_ENABLED`, supplying a merchant Stripe key or delivering a signed
completion event turns this preparation into payment approval. Unsupported
actions return a truthful unavailable result, not an invented success.

## Next account step

1. Use the owner's existing [Dwolla developer test account](https://accounts-sandbox.dwolla.com/).
   The provider's terms belong to the owner to review. No form or agreement has
   been submitted by this implementation.
2. The test application's client ID and client secret are saved in the private
   OneWay server environment. Once OAuth succeeds, independently corroborate and
   pin the account ID using `deploy/dwolla-wallet-preparation.env.example`.
   Keep secrets out of the app, Git and chat. The webhook secret and existing
   field-encryption keys are required separately for the signed receiver in step 4.
3. Run `node scripts/verify-dwolla-connection.cjs` in the private built-server
   environment. It performs only OAuth/account-binding reads and emits a
   redacted result. This check requires the pinned account ID and application
   credentials; webhook/encrypted-inbox setup can follow separately. A successful
   read is not a funds-execution grant.
4. Register the signed receiver at
   `https://api.oneway.is/api/wallet/providers/dwolla/webhook` in the provider's
   test setup, with the matching secret. Confirm a genuine signed test event is
   held once before proceeding to funds-flow testing.

At `2026-12-05T21:52:47.400Z`, the replacement test application credentials saved
privately in the running server were confirmed to match the authenticated
provider dashboard. The read-only OAuth request to
`POST https://api-sandbox.dwolla.com/token` still returned `401 InvalidCredentials`
(provider request ID `5fe55733-f41b-4241-b93f-c0874e08a5ff`). This is an upstream
credential rejection, not successful account binding. No account UUID has been
pinned, no webhook has been registered, and money execution remains disabled.
Provider test transactions have **not** been run. Automated tests use injected
HTTP fixtures and synthetic local data; they are not real provider tests.

## Remaining before money execution

### Transfer lifecycle implementation in progress

`WalletTransferLifecycle.ts` now defines immutable USD payment intents, short-lived
intent-bound authorization, a submission state committed before provider writes,
ambiguous-result handling, cancellation, exact provider-resource matching,
settlement and late returns. `WalletTransferJournal.ts` encrypts these states at
rest and uses revision-based compare-and-swap to prevent independent workers
from both claiming submission. The synthetic rehearsal covers persistence across
restarts, competing workers, retargeting, duplicate observations and late returns.

The transfer lifecycle and journal remain internal and cannot execute a public
payment. The authenticated `/api/wallet/workspace` API and regular iPhone Wallet
now implement personal verification (including retry, questions and document
review), manual bank linking, verification amounts and removal, exact payment
reviews with password confirmation, and a private notification inbox with optional
generic push alerts. Identity documents, answers, SSNs, dates of birth and bank
numbers are forwarded in memory; they are not retained in the encrypted workspace.

Setup writes remain sandbox-only and closed by default. In addition to valid
credentials and a pinned account, an operator must explicitly admit individual
synthetic test users with `ONEWAY_DWOLLA_SANDBOX_SETUP_ENABLED=true` and
`ONEWAY_DWOLLA_SANDBOX_USER_IDS`. No admission flags were enabled by this work.
The iPhone explains when the provider connection is unavailable. Interrupted
writes are held for review rather than blindly repeated. Questions are ephemeral;
document upload does not itself confer verified status.

A confirmed payment review is recorded as `approved_disabled`. It sends no money,
creates no transfer, credits no ledger, and is never a queued authorization. A
future enabled transfer must require fresh approval. Password epoch, contact,
bank ownership and current stored verification are rechecked; failed password
attempts have a durable limit. Notifications are encrypted at rest, owner-scoped,
and contain no financial details on the lock screen. Failed push delivery remains
pending for explicit refresh. In-app notices remain the source of truth.

Synthetic server tests and simulator screen rehearsals cover these integrations.
They do not establish a working Dwolla connection, actual identity approval, bank
verification, or production program approval. Real provider testing remains blocked
by the OAuth rejection recorded above. Do not enable money execution from these
results. The fixture screens are restricted to Debug UI-test launches using the
stub messaging environment and never submit to a provider.

Provider onboarding and approval must establish that OneWay's specific consumer
program is accepted, along with pricing and supported funding/withdrawal rails.
After the account is connected, complete and verify customer onboarding/bank
linking and disclosures, server-verifiable strong authentication, an immutable
per-payment authorization/transfer journal, provider-authoritative settlement,
late failure/reversal handling, statements, operational notifications and
reconciliation. These are separate from this connection preparation. The
current public Send/Pay/Add/Withdraw routes deliberately remain closed.

Do not reinterpret a marketplace seller payout as a personal transfer. Stripe's
[published policy](https://support.stripe.com/questions/requirements-for-accepting-tips-or-donations)
excludes general personal money transmission. Moov's
[current consumer-wallet restriction](https://moov.io/legal/platform-agreement/prohibited-restricted-businesses/)
also prevents treating its basic wallet capability as this use-case approval.
Dwolla's [wallet product](https://www.dwolla.com/features/digital-wallet) and
[integration guide](https://www.dwolla.com/p/customer-integration-guide/) describe
verified personal customers and transfers between users. Account approval is
still specific to the actual program.

Dwolla publishes [custom pricing](https://www.dwolla.com/pricing); no paid plan
or fee has been accepted. Its [developer test environment](https://developers.dwolla.com/docs/testing)
is separate from production.

Protocol sources: [authentication](https://developers.dwolla.com/docs/api-reference/api-fundamentals/making-requests-and-authentication),
[idempotency](https://developers.dwolla.com/docs/api-reference/api-fundamentals/idempotency-key),
[transfer lifecycle](https://developers.dwolla.com/docs/transfer-lifecycle),
[webhook signatures](https://developers.dwolla.com/docs/webhook-events).
