# Native Cloud sharing correction — candidate 143

Cloud sharing previously required an internal account UUID that the normal Profile and Account screens do not expose. The native correction lets an owner select an existing approved contact by name/handle and explicitly confirm read-only access to the selected file/folder for 1 hour, 24 hours or 7 days. The account UUID remains internal.

The exact recipient is checked against the account/session and refreshed approved contacts before a grant. A changed sign-in, removed/blocked contact, changed contact identity or delayed response cannot reuse an old reviewed selection. Contact load failures keep sharing unavailable with Retry. Existing grant rows show loaded contact labels where available and retain Revoke.

`cloud-recipient-native143.patch` is a three-file delta applied after the frozen build 142 patch in `../Roadmap142/approved-source142.patch`; it is not a replacement native project based on stale public main. SHA256: `222358a3a7cb91ec6d5392652ac7d5712390e346dd1fa69dcd8898247461467e`.

Nine focused XCTest cases passed using byte-identical helper, existing friend models and tests in a lightweight local harness. The iPhone candidate 2.0.4 (143) compiled successfully and passed strict signing checks. Physical-phone sharing acceptance remains pending. This artifact has not been uploaded to Apple.

The Cloud API and backend are unchanged. This branch does not advance the Render deployment branch or trigger a new server deploy. Existing encryption, exact-post approvals, Meta manual publishing, modes and text limits stay unchanged. Paid generation, real transfers, music purchases and payouts remain disabled.

## Optional private-device readiness check

`candidate-readiness-probe143.patch` is a separate three-file delta after build 142, compatible with the Cloud correction. SHA256: `2758b6c7cd311004d92fbdb82793e5d31a449cf251908ceb73a6e3f343b01269`.

It compiles only into the private account candidate when the production-review define is absent, and runs only with the explicit `--native-readiness-check` launch argument. The closed, bounded report contains account/scope identifiers, store-presence booleans, fixed error categories and a timestamp. It excludes credentials, key material, database records, media, message contents and arbitrary error text. The one local cache file uses complete iOS file protection.

The probe checks the current credential before collection and writing. Authorization, admission, transport and unknown failures skip all local readers. Existing-state checks run only after successful runtime startup or a post-admission enrollment error. Missing stores are never opened or created. It performs no enrollment, linking, reset, fallback or server operation.

Eleven focused tests passed for opt-in, stale-owner rejection, missing-store/error short circuits, closed schema, write failure, bounded replacement, symlink refusal and admission-denial isolation. Compile-time checks confirm exclusion from the production-review and ordinary builds. The complete iPhone candidate 143 with both corrections compiled and passed strict signing checks. Neither artifact is an Apple submission or a completed two-phone acceptance claim.
