# Native private-key retirement, dependency fixes and Render endpoint

December 5, 2026 (America/Phoenix). **Native production activation remains disabled.** This checkpoint completes implementation of private-prekey cleanup and closes the seven audited dependency findings. The backend is now deployed to Render at commit `3e9e323c44d72058957b75168ea1db77e1edfa4d`; the public native status endpoint returns HTTP 200.

## Private-key retirement

Previously the phone retained every unused private prekey indefinitely. This correctly protected delayed ciphertext, but eventually exhausted vodozemac's bounded key store. Public offer expiry did not establish that a private key was safe to delete.

The new signed `POST /api/native-e2ee/prekeys/retire` protocol accepts at most 100 distinct public keys from an authenticated active device. It confirms retirement only when the public offer is expired or absent and the device's entire unacknowledged inbox is drained. An initial Olm claim may bootstrap multiple messages; checking only the claim's first message ID would be unsafe. Live offers and queued deliveries defer cleanup.

Before confirming, the server atomically records an irreversible public retirement marker. Publication, existing/new claims, inventory and new bootstrap enqueue all exclude retired keys, even after a wall-clock rollback. Previously accepted exact ciphertext retries still return their original acceptance. Claim, acknowledgment and deduplication evidence stays intact. The 50,000-marker/device cap refuses further retirement instead of discarding anti-replay evidence.

The pinned vodozemac bridge now enumerates only public counterparts of stored private prekeys. A version-pinned pickle projection uses a zeroized serialization buffer and zeroizing secret types; private material never crosses FFI. The upstream low-level removal API deletes only server-confirmed keys. The identity and unrelated keys/sessions remain intact. Already-consumed keys and repeated cleanup are safe. The client validates the returned subset, journals the changed account atomically, then checkpoints retired storage. No server capability or a lost response means no local deletion. Existing pre-feature keys are included; live unpublished retry batches are excluded.

This finishes the private-prekey cleanup path, including migration of older stored keys. It does not promise forensic flash erasure or unrestricted pruning of ratchets, replay records or delivery evidence. Accepted unread traffic intentionally prevents retirement until processed. New native capability: `prekeyRetirementVersion:1`.

## Dependency fixes

Replaced ExcelJS, whose archive/glob chain caused six moderate audit entries, with MIT-licensed `write-excel-file` 4.1.1 and its small in-memory ZIP dependency. Removed ExcelJS and its unused archive/unzipper/binary chain from the installed tree. Historical permissive queue source/notices remain preserved, but it is no longer a shipping dependency. Updated esbuild to 0.28.1 to close the remaining low finding. No forced ExcelJS downgrade or audit waiver was used.

Pricing exports preserve three sheets, numeric data, literal formula-looking user text, Unicode/XML escaping, column widths, styled/frozen headers and filters. The pricing-agent self-test and a separate ExcelJS reader outside the production dependency tree verify actual workbook compatibility.

Fresh npm audit: **0 total findings**. Scoped permissive scan: **481 components, 0 metadata blockers**. This remains a metadata/source check, not blanket binary/media/font rights or independent security certification.

## Correct live deployment target

The live service is Render `oneway-api-aifg`, ID `srv-dbk1d4e7bikc738rfq9g`, on `codex/render-migration`. Both the signed-in dashboard and GitHub's deployment record identify the prior live commit as `688a2c60624c6b4cc9da092d38a529fc46d4adb4` (November 27). The native branch had never reached that deployment, explaining HTTP 404 for the native endpoint.

An initially inspected local Docker service is a separate older development installation. Its tunnel lists the same hostname, but public `api.oneway.is` responses have Render origin headers. Local database-copy/schema and overlay experiments are **not** production database evidence. No local service was replaced, restarted or migrated; the experimental overlay was removed from the final source. Private local backup/diagnostic files remain restricted in the evidence cache. The older local image's 29 audit findings are not asserted to be the public Render image's audit result.

The actual Render branch already contains the business schema used by this native backend. Existing native migration tests exercise additive upgrades and preservation of populated messages/attachments/settings. Before applying the native schema on Render, startup now creates a consistent private SQLite snapshot on the existing persistent disk. Backup directory permissions are 0700 and snapshot permissions 0600; old snapshots are never overwritten. Disk-capacity or snapshot failure refuses migration/startup. Once the retirement table is installed, ordinary restarts skip additional snapshots. No volume resizing or new infrastructure is requested.

The final deployment adds the existing native foundation/attachment/history/revocation/media migrations plus `20261205080000_native_prekey_retirement`. It preserves real JWT/device proofs, reciprocal contact approval, immutable directory/revocation rules and production admission. No rehearsal is relabeled production. `NODE_ENV=production` still refuses encryption even when rehearsal flags are supplied. Health metadata now recognizes Render's real commit instead of letting the Docker default `unknown` hide it.

Apple Xcode Cloud also watches this branch. The backend commit uses `[ci skip]` to prevent an unrelated Apple archive/upload, following [Apple's start-condition documentation](https://developer.apple.com/documentation/xcode/configuring-start-conditions). In this service, Render nevertheless started an **Auto-Deploy**, observed in its dashboard. No duplicate manual build was requested. Xcode Cloud check-runs remain absent for this backend commit; no Apple release was submitted.

## Checks completed

- Rust bridge: **7 passed**; simulator and iPhone static libraries built from the pinned source.
- Full app candidate simulator suite: **499 passed, 2 existing skips, 0 failures** (501 total).
- Signed iPhone candidate build-for-testing: passed. No phone installed, signed out or container erased in this checkpoint.
- Full backend suite: **206 passed, 0 failures, 29 files**, including retirement/clock rollback/retry and private deployment snapshot tests.
- AMD64 no-egress, read-only, unprivileged container rehearsal: **57 passed, 0 failures, 8 files**.
- Compiled production refusal guard: passed; native delivery remains HTTP 503 after authentication.
- TypeScript build, pricing self-test, independent spreadsheet reader, fresh audit, scoped license scan and whitespace checks: passed.

Two existing app skips remain: genuine-account network diagnostics and simulator-only hardware Vision handling. Earlier physical fixture tests are inherited evidence; they are not new genuine-account network tests. The iPhone 16 Plus was disconnected during the latest inventory, so no new physical two-phone result is claimed.

## Remaining release work

The first deployment is confirmed live. Public health reports the exact deployed SHA; native status is HTTP 200 with retirement version 1 and `enabled=false`. Anonymous native inbox access is HTTP 401; public stores/products remain HTTP 200. The Render startup log at 11:15:23 AM MST explicitly confirms both a consistent persistent-disk snapshot and native schema readiness with activation unchanged.

The native audience was absent from the service environment. Added only `ONEWAY_NATIVE_E2EE_AUDIENCE=urn:oneway:native:production:v1` and `ONEWAY_NATIVE_E2EE_REHEARSAL=false`, matching the app while preserving the gate. The dashboard confirmed the two-variable save and a deployment of the existing build; no other provider secret or setting was edited. The configuration deployment also succeeded (35.6 seconds). Its startup logs at 11:19:00–11:19:01 AM MST confirm the existing backup was retained and schema readiness rechecked. Final public probes again confirm the exact commit and disabled gate. That configuration deployment is tracked as `dep-dca5atbrjlhs738rs23g`; the initial code deploy was `dep-dca58mu7bikc739ftnh0`.

Next, complete genuine-account native text/file/call/video/Chirp and interactive linking tests under an admitted test/release configuration. The current production admission gate, shipping archive/provenance and current security/export release determinations remain separate requirements. No independent approval or export classification is fabricated, and no request to hire a reviewer is made. PSTN/provider transactions, groups and backups are not claimed to use this direct-account protocol.

Raw evidence: `/Users/king/Library/Developer/OneWay/NativeRolloutClosure-20261205`. That private cache contains a local development database copy; do not upload it or confuse it with Render production data. Deployment results and selected hashes are in `verification.json` once recorded.

## Controlled owner-account testing preparation

A separate `account_test` path now supports an explicitly authorized development
check on exactly two existing accounts. It is not production release admission.
`ONEWAY_NATIVE_ACCOUNT_TEST_CONFIG` must name the exact `RENDER_GIT_COMMIT`, two
canonical distinct nonzero account UUIDs, the exact purpose
`owner-two-account-development-test`, and integer millisecond `startsAt` and
`expiresAt` bounds no more than two hours apart. It also requires the existing
production audience and SQLite deployment. Missing, malformed, future, expired,
wrong-source or wider configurations refuse access. This checkpoint prepares the
path; no test configuration or public activation is enabled by source deployment.

`GET /api/native-e2ee/account-test/status` requires the normal current JWT and
returns an owner-bound, expiring test status only for an admitted account. The
public status remains disabled. The normal production client still refuses a
test status; the non-archiving candidate requires an explicit
`--native-account-test` launch. There is no fallback to production admission or
plaintext. The relay applies the same two-owner restriction to directory access,
conversation participants, delivery and media sessions, in addition to existing
JWT/device signatures, contact consent, history, replay and revocation checks.
Device linking/removal capabilities remain unadvertised.

Important activation consequence: sending in an admitted direct conversation
makes its native-encryption requirement permanent. Expiry or stopping the test
prevents new native operations; it does not restore legacy sending or delete
keys/history. Earlier app builds cannot send plaintext to that conversation.
Both phones must keep their keys and use compatible builds. Activation is a
separate owner decision after reviewing this consequence and the exact pair.

The regular candidate has been installed and launched on the iPhone 15 Pro Max
and iPhone 16 Plus. A fresh read-only genuine-account diagnostic confirmed
Twinblixx on the 15 Pro Max, King on the 16 Plus, matching session identities, and
reciprocal connected contacts. This is account readiness, not proof of an
integrated native encrypted exchange. The broader encrypted release remains open.
