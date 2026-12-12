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
6. My Music must remain empty without a server-verified entitlement. In isolated tests, verify a valid entitlement permits only licensed playback/download and that expired/revoked entitlements, missing grants and another account fail. No client receipt or closed checkout can create ownership.
7. Switch accounts during each asynchronous screen action: previous-account results, files and audio must be discarded. Open/close a document and player, then verify protected temporary files are removed and playback stops.
8. Re-run commerce/wallet return tests, source checks for the existing encryption paths and financial-control checks. Confirm no real charge, transfer or payout occurred.

## Release separation

The existing submitted TestFlight build 131 is immutable and does not acquire these screens through a server update. A new checked iPhone build is required. New collection of artist rights records and audio must be reflected in the final privacy/review package before an App Store release. Music purchase integration, Apple digital-content requirements, paid entitlements and any production sales enablement remain separate work; this implementation deliberately leaves those paths closed.
