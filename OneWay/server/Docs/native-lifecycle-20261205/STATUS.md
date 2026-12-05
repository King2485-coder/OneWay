# Native encryption cleanup, dependency review and test-deployment preparation

December 5, 2026 (America/Phoenix). **Production remains disabled. No public rollout, live migration, real-device enrollment/revocation, Apple upload, external messages or spending occurred.**

## 1. Key and storage cleanup — safe subset implemented; full lifecycle incomplete

`NativeE2EERelay.prekeyInventory` now runs owner-scoped maintenance after active-device authorization, in the same database transaction. Each pass removes at most 100 expired **unclaimed public** prekeys for that device and 100 expired media-endpoint claims for that owner. It also checks at most 100 old staged uploads using the existing upload cleanup predicates. Previously abandoned uploads were swept only when another upload arrived; routine inventory checks now also trigger that work.

Unaccepted staged uploads older than one day can be removed. Accepted unread attachment ciphertext survives. Fully acknowledged old attachment bodies can be cleared, retaining their original identifiers and digests. Claimed prekeys, pending envelopes, acknowledgments, cancellation evidence, replay records and historical directories remain intact. No schema or client change is required. The cleanup is opportunistic, not a scheduled service; accepted unread rows among the bounded attachment candidates can delay collection of later rows.

The new regression uses synthetic database fixtures to prove the 100-key bound, repeated-pass removal, device/owner isolation, claimed/future key preservation, expired/live endpoint separation, old/recent upload separation, unread content preservation, completed-body clearing and retention of exact-retry metadata. Existing route tests verify device proofs and contact consent. Synthetic lifecycle rows are not presented as genuine Olm ciphertext.

**Remaining:** this does not implement private-key retirement or unrestricted retained-record deletion. Client `ensurePrekeys` retires an expired publication marker but deliberately keeps native private keys. The Rust bridge refuses generation that would discard old keys. A delayed accepted bootstrap message can still need an old private key; public-offer expiry alone is not proof of safe deletion. Retiring claimed keys requires an authenticated, race-safe reconciliation/cutoff protocol covering accepted bootstrap packets, in-flight sends and uncertain acceptance. Old media epochs/control-channel records and long-term replay/tombstone history also need a bounded lifecycle with downgrade/rollback rules. Existing capacity limits continue to fail closed. No fabricated deletion safety or forensic-erasure guarantee is claimed.

## 2. Seven dependency findings — reviewed and documented, not fixed or waived

Fresh `npm audit --json`: **6 moderate, 1 low, 0 high/critical**. These are seven package entries stemming from two upstream advisories, not seven independently demonstrated exploits in OneWay.

| Package | Exact locked version | Audit | Exposure/disposition |
| --- | --- | --- | --- |
| exceljs | 4.4.0 | Moderate | Direct pricing XLSX export dependency; inherits archive/glob finding. Open. |
| archiver | 5.3.2 | Moderate | ExcelJS in-memory ZIP writer chain. Open. |
| archiver-utils | 2.1.0; nested 3.0.4 | Moderate | Archive helpers inherit glob finding. Open. |
| zip-stream | 4.1.1 | Moderate | Archive writer chain. Open. |
| glob | 7.2.3 | Moderate | Absolute-ignore exclusion bypass under brace-containing root/cwd. Open. |
| rimraf | 2.7.1 | Moderate | Inherits glob finding. Open. |
| esbuild | 0.27.7 | Low | Windows development-server traversal advisory; current image is Linux and serves compiled Node code, not esbuild's development server. Open. |

The glob advisory identifies a patched 14.0.6, a major API jump from the locked 7.x chain. The esbuild advisory identifies 0.28.1. npm's suggested ExcelJS downgrade to 0.3.0 is a semver-major change and was not applied blindly. No dependency override, lockfile edit or risk acceptance was fabricated.

Sources checked December 5: [glob advisory](https://github.com/advisories/GHSA-c6wh-w8c3-cv3g), [esbuild advisory](https://github.com/advisories/GHSA-g7r4-m6w7-qqqr).

A new repeatable test calls the actual `resultsWorkbook` used by the pricing export, forbids archiver's `glob`, `directory` and `file` filesystem entry points, and round-trips synthetic brace/path-like cell text through XLSX. It passes both locally and in the image. This supports limited non-reachability in that export path; it is **not** an upstream fix, blanket reachability claim, release waiver or security approval. Runtime image still includes development dependencies; esbuild has not been removed from it.

### Exact library/artifact correspondence

The new AMD64 image was built with `npm ci` from the checked lockfile. Its extracted lockfile is byte-for-byte equal to the source lockfile (SHA256 `7913f5192924fb2bca26b2a3438a8431280f0186148319e2e30d21b48fd78f00`). The complete installed image dependency tree and lockfile are recorded in the evidence cache. A host tree with cache symlinks is retained separately and is not substituted for the clean image tree. The seven affected packages have MIT/ISC metadata in the lockfile; metadata is not a complete notice/binary-rights audit.

The four existing candidate/regular iPhone executable and debug-library artifacts were freshly hashed and inspected for linked libraries; all four match the preceding media-endpoint checkpoint. No app source, native library or package selection changed in this work. Their prior 553-component license scan and phone tests remain inherited evidence, not new executions. This is a development candidate comparison, **not a verified shipping archive**. Complete embedded-binary/media/font provenance and final notices remain open.

## 3. Controlled test deployment — prepared and locally rehearsed; no remote deployment

`deploy/native-rehearsal.compose.yml` and `scripts/rehearse-native-encryption.sh` provide a repeatable local test deployment. Supply the immutable local image ID from `verification.json`. The script first verifies a production-mode refusal against the compiled image, then runs seven test files in an isolated container:

- Linux/AMD64, unprivileged UID 1001, all capabilities dropped, no new privileges.
- No network egress, public ports, production credentials, provider jobs or persistent data volumes.
- Read-only filesystem and source/test mounts; bounded temporary storage for synthetic databases.
- Explicit empty Compose environment file, no inherited project `.env`, no image pull.
- Real contact approval, signed-device authorization and fail-closed protocol checks retained in the fixtures.

From the server directory, with Docker on PATH:

```sh
scripts/rehearse-native-encryption.sh sha256:<exact-ID-from-verification.json>
```

The fixtures start their own loopback HTTP relays and synthetic accounts; test injection is confined to test files. This is **not** a genuine-account phone server or a production-like deployment approved by relabeling rehearsal. The normal client still requires `stage=production`; no bypass was added. The compiled production guard asserts `enabled=false`, `stage=security_review_required`, and delivery HTTP 503 even when rehearsal flags are supplied. Device-management/link production capability flags remain absent.

A future genuine-account environment still needs a concrete approved host, isolated credentials/storage and the remaining admission/release work. No remote host was provisioned or changed. Fresh verified-TLS probes: live `/health` **200**, `/api/native-e2ee/status` **404**. Therefore genuine-account native phone testing is still blocked at the undeployed API/admission stage.

## Validation

- TypeScript build: passed.
- Full local non-production server suite: **205 passed, 0 failed, 28 files**.
- Targeted relay suite: **28 passed, 0 failed** (included in the full suite).
- Exact pricing-export reachability test: **1 passed**, included above.
- AMD64 read-only/no-network container rehearsal: **56 passed, 0 failed, 7 files**.
- Separate compiled production-mode guard: passed; native delivery refused with HTTP 503.
- New Docker image: built locally; no registry push.
- Git whitespace check: passed.
- No app rebuild or physical-phone retest needed for this server-only cleanup. Previously restored regular apps were left untouched.

Raw logs, fresh audit, exact image dependency inventory, artifact comparisons and live probes: `/Users/king/Library/Developer/OneWay/NativeLifecycle-20261205`. Source/evidence hashes and machine-readable outcomes are in `verification.json`.

## Remaining rollout blockers

Private-key and long-term retained-record lifecycle remains incomplete; the seven dependency findings remain open; a clean shipping archive with full provenance is not established; genuine-account network/interactive optical tests have not passed; current encryption/export release determinations are not verified in the checked records. Existing owner licensing instructions are preserved. No request to hire a reviewer is made. Public native activation remains disabled.
