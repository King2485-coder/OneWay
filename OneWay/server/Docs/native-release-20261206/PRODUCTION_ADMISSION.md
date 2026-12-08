# Native production release admission

This implementation supplies the production admission path required by the App Store release configuration. Deploying the wiring does not authorize or enable encryption: production stays closed without the complete verified release evidence described below. Existing live settings and real-transfer restrictions are unchanged.

## Trust boundary

An authorized release authority must verify the authentic security review/retest, export determination and exact binary-rights evidence before signing approval. A signature endorses the exact artifact/report hashes; the verifier cannot establish the quality or authenticity of the underlying outside work by interpreting a PDF. This automated workflow must not invent those reports, mark missing work approved, generate a production authority key, or register its own test keys as trusted. Test keys/documents exist only in disposable fixtures.

The deployment's independently controlled `ONEWAY_NATIVE_RELEASE_PUBLIC_KEY` pins the release authority's Ed25519 public key. No default key is embedded. `ONEWAY_NATIVE_RELEASE_BUNDLE` names a canonical absolute directory owned by the service user with no group/other permissions. It contains owner-only regular files:

- `approval.json`: strict envelope `{version:1,payload:<canonical base64>,signature:<canonical base64>}`.
- `security-review.pdf`, `export-determination.pdf`, `binary-provenance.json`: the genuine reviewed records, each nonempty and at most 8 MiB. They are never public API responses.

The signature covers `OneWay Native Production Release v1` followed by one NUL byte and the exact decoded UTF-8 payload bytes. Payload schema is in `NativeProductionAdmission.ts`: exact server commit, iOS executable and complete IPA hashes, production audience, issuance time, first-release direct-account scope, approved security/export evidence, zero unresolved Critical/High/Medium findings and permissive-only binary evidence. All three report SHA-256 values must match the protected files. There is no unsigned/flag-only alternative. This authorization is not device attestation; existing JWT/device/signature/consent/capability enforcement remains responsible for client requests.

Malformed documents, unknown fields, future issuance, signature failure, missing or changed reports, unsafe/symlink files, wrong deployed commit, rehearsal settings or missing trust configuration deny production admission. Metadata/content is rechecked when evidence changes; approved cache entries are immutable. Records are cached only after all protected files remain unchanged across validation. Reader allocation is bounded before reading. Missing evidence closes admission rather than downgrading a protected conversation.

Production authorizations do not automatically time-expire and unexpectedly interrupt users. An operator can revoke by removing the configured authority key/bundle. A changed server commit requires a new approved baseline before deployment. The deployment workflow must run the preflight before promoting a changed backend, so an unrelated deployment cannot silently strand encrypted users. Retain protected keys/history; never roll back to a plaintext client or erase a conversation to bypass a denied gate.

## Non-publishing checks

Run `npm run release:check:native` in the locked build checkout (with its build tooling). It reads evidence only, exits 2 when not ready, and does not deploy, enable, upload, renew a test or sign approval. No production bundle or signing key was created in this task.

The disposable production-router rehearsal runs `ONEWAY_TEST_NATIVE_PRODUCTION_ROUTE=1 node --import tsx --test tests/native-e2ee.test.ts`. It exercises the production status/router branch and proof/consent/retention/attachment/no-downgrade checks using test accounts and opaque relay fixtures. Its random payloads are not claimed to be Olm ciphertext. Separate native iOS tests cover real encryption; no genuine-phone production sign-off is inferred from this rehearsal.

Before real rollout: complete genuine independent review on this gate and integrated app, reconcile the exact iOS vendor component inventory, complete Apple/export and store build/version checks, bind the final approved app/server pair, rehearse deployment and compatible rollback, then distribute the compatible app before enabling public admission. No outside report or Apple clearance is presently asserted.
