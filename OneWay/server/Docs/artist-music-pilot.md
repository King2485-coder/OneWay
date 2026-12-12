# Artist Music pilot operations

## Scope

Artist Music adds the native Shops → Artist Music entry, artist profiles, saved server drafts, private audio and supporting records, a separate reviewer queue, explicit artist publication, licensed previews, and My Music. This feature does not enable checkout, payouts or personal transfers. No existing payment-provider, wallet, chat, account or encryption gate is changed.

The U.S. pilot accepts original singles and albums. It holds covers, samples, remixes and third-party/leased beats. A file or ownership checkbox never establishes rights. Reviewers must examine the recording and composition authority, supporting records, requested uses, licensed excerpt, dates and U.S. territory before entering an approval note. Approval is an operational review record, not an automated legal opinion. Editing an approved/published release requires another review. Approval does not publish.

## Deployment prerequisites

- Use the existing authenticated HTTPS API and its active-account/session checks.
- Keep `ONEWAY_MUSIC_ENABLED` absent/false until the new server, iPhone screens and private storage pass their checks.
- Configure a dedicated private object directory with `ONEWAY_MUSIC_PRIVATE_STORAGE_DIR` and confirm its privacy with `ONEWAY_MUSIC_PRIVATE_STORAGE_CONFIRMED=true`. It must not be served by a static web route. The API serves approved excerpts and authorized originals; there are no public object URLs.
- Keep the existing field-encryption service configured. Music metadata, rights records and stored chunks fail closed without encryption. This is server-managed encryption with reviewer access; it is not an end-to-end encrypted chat claim.
- Set `ONEWAY_MUSIC_PILOT_USER_IDS` to the explicitly admitted active U.S. pilot accounts. Missing/empty admission grants no artist access, even when the feature flag is true. A client country choice is not evidence of location or rights. Verify eligibility outside the client before admission. Set `ONEWAY_MUSIC_REVIEWER_IDS` only to separately authorized reviewer accounts. An artist cannot review their own release. No user-facing role-grant endpoint exists. Resolve each approved reviewer's current username binding before applying its private deployment setting. Keep reviewer assignments and personal account UUIDs out of public source and clients.
- Keep the database and private object directory in the existing encrypted backup/retention plan. Account deletion cascades music records and queues encrypted-object deletion. Verify object cleanup as well as database cleanup.
- Retain all existing wallet and Stripe/Dwolla production holds. These music settings do not alter them.

No production setting or reviewer assignment has been made by preparing this code. Do not publish the new source publicly or turn on live music purchases as an incidental deployment step.

## Acceptance checks

1. As artist A, save the profile and an unfinished release. Close/reopen the app, reload the server-backed workspace, and verify both remain. Attempt a stale update from a second device; it must return a conflict and retain the local edits for reconciliation.
2. Upload a WAV, cover and supporting recording/composition records. Verify same-chunk retry, incorrect offset, wrong owner, wrong type, oversized file and incomplete upload. Another artist must not be able to inspect those assets.
3. Missing permissions/evidence, expired dates, invalid excerpts, third-party material or one uncleared album track must block submission/publication. Future permissions may be reviewed, but cannot publish or play before their start date. The server must inspect WAV duration; a client duration is not trusted.
4. As an unassigned account, reject reviewer APIs even if the client sends a role/status/owner field. As the owner, reject self-review. As an assigned reviewer, only submitted releases and their referenced evidence may be read. Request changes, correct and resubmit. Approve the current revision; the release remains private.
5. As artist A, explicitly publish the approved revision. Catalog readers receive permitted public metadata and the authorized excerpt only. No licensor names, evidence identifiers, private notes or full audio may leak. Expiry, edit or owner deactivation must immediately remove availability.
6. My Music normally remains empty without a server-verified purchase. The explicit, bounded private-listening test below is a separate nonpurchase exception for exactly two admitted accounts. Verify the ordinary purchase path and the private-test path independently: expired/revoked access, missing grants, stale revisions and another account fail. No client receipt, test item or closed checkout can create ownership.
7. Switch accounts during each asynchronous screen action: previous-account results, files and audio must be discarded. Open/close a document and player, then verify protected temporary files are removed and playback stops.
8. Re-run commerce/wallet return tests, source checks for the existing encryption paths and financial-control checks. Confirm no real charge, transfer or payout occurred.

## Private My Music listening test (no purchase)

This opt-in operator policy exists only to test full playback and personal test downloads on two phones while money execution remains off. It does not insert a purchase entitlement, create a receipt, change a price, grant reviewer access or provide commercial rights clearance. It does not replace any existing pilot admission, separate rights approval, publication, account, asset, territory or permission-date check.

Both settings are required; neither belongs in app source, a public document, a URL, a client header or a client request:

- `ONEWAY_MUSIC_PRIVATE_TEST_ACCESS_ENABLED=true`
- `ONEWAY_MUSIC_PRIVATE_TEST_ACCESS_JSON`: one strict JSON object with exactly these fields:

| Field | Required value |
| --- | --- |
| `version` | Integer `1` |
| `id` | New lower-case UUID identifying this authorized test window |
| `userIds` | Exactly two distinct lower-case account UUIDs; both must already be explicitly in the pilot allowlist and active. Reviewer-only access does not suffice. |
| `releaseId` | Exact existing published release UUID |
| `releaseRevision` | Exact current published revision, integer |
| `contentRevision` | Exact reviewed private content revision, integer; resolve from trusted server records |
| `issuedAt` | Canonical UTC ISO timestamp with milliseconds, no later than current server time |
| `expiresAt` | Canonical UTC ISO timestamp with milliseconds; after issuance and no more than two hours later |

The operator must resolve the approved account/release bindings and obtain authorization for the specific window before applying its private value. No issuance, renewal, mint or role-grant HTTP endpoint exists. Missing, malformed, future, expired, overlong or mismatched policy grants nothing. Startup/restart does not renew its timestamps. Exactly at expiry, new listing/playback/download access is denied.

Every following money flag must be absent (default off) or exactly the literal string `false`. Any present value such as `true`, `1`, an empty string or differently cased text disables private test access:

- `ONEWAY_WALLET_REAL_TRANSFERS_ENABLED`
- `ONEWAY_BANK_ENABLED`
- `BANK_TRANSFER_EXECUTION_ENABLED`
- `ONEWAY_LIVE_CHECKOUT_ENABLED`
- `ONEWAY_CARD_MANAGEMENT_ENABLED`
- `ONEWAY_MUSIC_CHECKOUT_ENABLED`
- `ONEWAY_MUSIC_PAYOUTS_ENABLED`
- `ONEWAY_MUSIC_REAL_TRANSFERS_ENABLED`

The policy is parsed again for each My Music listing and authorized original/artwork read. The existing media routes check authorization again after private-storage I/O and before delivery. The internal read grant includes the policy identity, expiry and both revisions, so a same-asset replacement policy cannot silently complete an older request. Editing/unpublishing the release, invalidating its review/rights, or revoking participant/account access also blocks delivery. Removing/disabling operator configuration requires the normal service configuration reload/deployment; the time cutoff itself needs no redeploy. An existing verified purchase continues to use its independent purchase authorization path.

### My Music response contract

Existing purchase items retain their ordinary `receipt` object. A private test item has `receipt: null` and `privateTestAccess: { expiresAt: <UTC ISO timestamp> }`, alongside the release, `playbackAllowed` and `downloadAllowed`. Exactly one access form is present. Do not show a paid amount, purchase receipt or purchased/owned label for the private form; show **Private listening test — no purchase** and the expiry. The private policy identity and participant list are not exposed to the client. The original audio and artwork endpoints are unchanged; they recognize this separate bounded authorization.

New native code must decode and label the private form before the operator enables it. Local expiry handling should stop playback and remove app-managed test temporary files, while server authorization remains decisive. Server expiry cannot erase a WAV the owner already exported into Files or shared elsewhere. Such saved copies are not purchases; the owner should remove test copies when the authorized test ends. Do not claim remotely revocable downloads, permanent ownership or automatic deletion outside OneWay.

## Release separation

The existing submitted TestFlight build 131 is immutable and does not acquire these screens through a server update. A new checked iPhone build is required. New collection of artist rights records and audio must be reflected in the final privacy/review package before an App Store release. Music purchase integration, Apple digital-content requirements, paid entitlements and any production sales enablement remain separate work; this implementation deliberately leaves those paths closed.
