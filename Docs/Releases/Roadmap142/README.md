# OneWay roadmap feature update 142

Owner-authorized publication and deployment, December 16, 2026.

This commit applies the tested backend update to the exact running backend baseline `4d5d6ca03395abe7e6d21e0a239b51017cf3c0d1`. It does not replace the stale native tree on the public main branch. The accompanying approved patch contains all 57 reviewed changes for the locally checked native/app source baseline `70566ab9888b0a72cf6d98a7c06143bc660e4bdc`; apply it to that baseline, not to another native tree. Unrelated private history, credentials, account settings and binaries are not part of this publication.

Implemented: account-bound Workspace/Calendar with revision checks and owner-controlled team roles; actual private Cloud documents/folders with expiring recipient-bound sharing and existing storage limits; protected message edits, polls and phone-local scheduling; session-bound screen sharing and real background blur; explicitly started on-device captions and file transcription; private recording authorization, erasure and client playback cleanup; crypto readiness that cannot activate transactions. Native forwarding/privacy rules remain enforced. Automatic call summaries and live crypto setup are not enabled.

Validation: TypeScript build, 72 backend checks, signed simulator run with 167 passed native tests and 2 foreground-host checks skipped; all 111 native encryption-runtime tests passed. NativeEncryptedReview ARM64 simulator build 2.0.4(142) and signature verification passed. Physical phone acceptance and the device package are separate and must be recorded before claiming device completion.

Publishing this code does not enable a production encryption rollout, paid generation, personal transfers, music purchases or payouts. Existing exact-post approvals, Meta manual publishing and text limits remain unchanged. A private two-account test must remain separately authenticated, commit-bound and limited to two hours. Server recording execution stays off unless separately reviewed.

The root LICENSE and OPEN_SOURCE.md preserve the repository owner's current AGPL-3.0-only publication terms from the existing main branch without changing running application behavior.
