# OneWay open-source licensing

Effective December 3, 2026, at the owner's direction, OneWay-owned original source code that OneWay has authority to license is available under the Apache License, Version 2.0 (`Apache-2.0`). The complete license is in [LICENSE](LICENSE). This does not assert ownership of third-party contributions or supersede file-specific terms.

Copyright (C) 2026 OneWay Technologies Inc.

## Scope and third-party materials

This grant covers source code that OneWay owns and has authority to license. Existing file-specific and third-party licenses and copyright notices remain in force; this grant does not relicense dependencies or third-party material. Retain applicable notices and satisfy each dependency's license.

No trademark license is granted for OneWay names or logos. Non-code artwork, photographs, fonts, and other media are not covered by this source-code grant unless explicitly licensed separately.

## Distribution

Recipients may use, modify, and redistribute covered code, including commercially, subject to Apache-2.0. Preserve applicable copyright, license, change, and NOTICE statements. The source grant does not certify the licenses of the complete dependency graph or a particular app binary.

## Earlier grants and excluded material

The November 7, 2026 AGPL-3.0-only grant remains part of the project's history. This change does not withdraw rights already granted to recipients. Its license text is retained in [LICENSES/AGPL-3.0-only.txt](LICENSES/AGPL-3.0-only.txt). Third-party AGPL, GPL, LGPL, MPL, or unknown-license code is not relicensed by changing this file. Such components must be excluded or replaced in the permissive-only release. Ownership or contributor permissions that remain unverified are release blockers, not presumed permissions.

## Named release policies

References above to the permissive-only release concern the named ONP/native release and the grants selected by its existing checker; they are not a repository-wide ban on all MPL material.

OneWay Standard has the separately owner-approved `permissive-plus-reviewed-MPL-2.0-v1` policy. It allows a scoped MPL compliance review subject to applicable obligations and the existing artifact-bound review and admission requirements. It does not pre-approve every MPL dependency or any OS/shared-image package, establish compliance or final clearance, or enable either product. This clarification changes no license grant, checker allowlist, policy, approval or gate.

The repository is a source snapshot. It does not represent that every local development change has been published. A future release must identify its exact source revision, build instructions, complete dependency inventory, and required notices. Historical research and evidence may describe excluded libraries; those records are not release dependencies.

## Encryption status

This licensing change does not enable production end-to-end encryption or certify the security of OneWay. Prototype and architecture work must not be represented as completed production E2EE.

Libsignal is excluded from the new permissive-only implementation. Historical experiments remain evidence, not approved release components. The replacement's dependency licenses, TestFlight/App Store distribution terms, export requirements, and independent security review still require their separate review. A permissive source grant does not close those gates.

## Secrets and user data

Credentials, signing keys, production configuration secrets, and private user data are not source-code release material. Use placeholders and independently provision development credentials; do not contribute private material.
