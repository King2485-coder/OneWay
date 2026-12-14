# Private AI service deployment

This change prepares a hosted service and streaming transport. It does not provision,
purchase, deploy, publish, or change the currently installed Mac runtime. Old `/chat`,
image dispatch, documents, website drafts, account ownership and consent remain supported.

## Service and public gateway

The public API validates the account session. It forwards the verified account ID and
a server-only shared secret to this private service. Never distribute that secret to
iOS, accept arbitrary client account headers, or expose the private service as a direct
end-user API. Keep TLS and network access restricted to the API gateway where possible.

The public API can use `ONEWAY_AI_SERVICE_ORIGIN=https://ai.example.com` (origin only:
no path, credentials, query or fragment). This is an operator-reviewed deployment
setting, never a request field. Invalid origins fail startup. Configure matching
`ONEWAY_AI_GATEWAY_SECRET` values of at least 32 characters from a protected secret
store. In fixed-origin mode, tunnel registration cannot change the target. With no
fixed origin, the existing authenticated Mac registration/120-second expiry remains.
A fixed target must be reachable over TLS from the public API; it does not need Mac
availability, Cloudflare quick tunnels, or registration refreshes.

Use the existing reviewed dependency set and Node 22 or later. In the server directory:

```sh
npm run build
npm run test:quantum-ai
npm run start:ai
```

For a runtime-only delivery, first build from source, then run
`npm run package:ai -- /absolute/empty/package-directory` outside the checkout. This
explicitly copies `dist`, the lockfile and package manifest, the Python worker at
`scripts/quantum-ai-worker.py`, its existing requirements/lockfile, and these instructions.
A dist-only copy is insufficient: the compiled settings resolve the worker through
`../../scripts` relative to `dist/services`. The prepared package omits dependencies,
models, credentials and workspace files. Install the existing reviewed production
dependencies on the target before `npm run start:ai`; do not install new tools or
weights implicitly. Preserve the package directory layout.

Configure `NODE_ENV=production`, explicitly set `ONEWAY_AI_ENABLED=true`, and provide
an absolute `ONEWAY_AI_WORKSPACE_DIR` on a mounted persistent volume. AI remains
unavailable when disabled or configuration/model licensing is invalid. The production
entry refuses an omitted workspace path. Run one service process/replica for each
workspace and private model runtime: in-flight quotas and active execution locks are
process-local. Multi-replica execution requires a shared durable scheduler and quotas.
Do not infer multi-replica support from persisted status records.

## Account deletion and workspace cleanup

The due account-deletion worker calls the private service's internal cleanup route
using the existing server-only gateway key and the fixed origin or current signed
registration. This route is deliberately absent from the public forwarding allowlist.
An unavailable service or failed cleanup leaves the deletion request partially
completed, with its AI step retryable and account credentials undeleted. Never skip
that step or report completion based only on deleting the SQL account.

Cleanup writes and flushes a content-free hashed-owner deletion marker, refuses new
workspace access, aborts response streams and worker groups, drains active operations,
and removes only that owner's workspace. Keep `.deleted-owners` when migrating or
restoring the persistent volume; do not restore suppressed content independently.
Minimal suppression markers do not contain prompts, uploaded content or raw account IDs.

Worker PID/group records under `.worker-groups` are flushed before a worker receives
its stdin payload. After a Node crash, a surviving process group holds cleanup for
operator reconciliation rather than using a stale numeric PID to kill an unrelated
process or claiming deletion while a worker may still write. Once the recorded group
is absent, a retry can remove its record and finish cleanup. Keep the single-writer
deployment restriction above and supervise the whole process tree. Automatic crash
recovery requires verified OS-level process containment, not just saved PID/nonce
snapshots. The API caller's 30-second deadline does not cancel
an already accepted purge: it may keep draining; the durable burn step safely retries.

Before first activation or migration, drain and verify stopped every legacy AI
worker/model process group: workers started before this change have no durable group
record. Trusted worker/runtime descendants must remain in their original process
group. A runtime that detaches descendants into a new session/group instead requires
verified OS-level whole-tree containment before cleanup may be considered complete.

The existing SQL burn orchestrator does not automatically reclaim an `in_progress`
request left by an application-process crash. It has no fenced execution lease. An
operator must confirm no worker is still executing, preserve legal holds/recovery
rules, inspect its completed steps, and reconcile the stuck request before a retry.
Do not merely add `in_progress` to eligible statuses or reset a live request. Historical
requests already marked completed also require separate reconciliation; this change
does not retroactively purge real accounts. No such reconciliation is run by this patch.

`quantum-ai.env.example` and `oneway-ai.service.example` are templates. They contain
no working credentials or infrastructure. The service binds loopback by default;
use a protected TLS reverse proxy. Bind to a private container interface only when
its network controls require it. Configure proxy read timeouts above 185 seconds and
disable response buffering/compression for `/api/quantum-ai/chat/stream`. Preserve
NDJSON records without transforming the response. Request bodies are limited to 10MB.
Do not enable request-body/provider-output logging at proxies or hosts.

## Models, optional tools and licensing

The reviewed text registry permits precisely `qwen3:14b` and `qwen3:30b-a3b`, not arbitrary
Qwen-prefixed names. The default is `qwen3:14b`. Both Ollama and OpenAI-compatible model
servers are supported; this is a protocol setting, not a license grant for a different
model. Verify exact served weights, tokenizer/code, transitive dependencies and upstream
notices before release. An operator must retain the artifact/license evidence; a model
name in `/models` alone does not verify weights or their license.

This entry uses the source-controlled exact-model checks. Do not copy a previously
installed `gateway.cjs` with the former broad Qwen regex into the release package.
No installed runtime is modified by this source change. The compiler includes
`permissiveModels` through the service's normal imports.

Document tools require the existing reviewed Python worker and configured interpreter.
Images require the existing MLX/MFlux runtime, compatible Apple hardware, reviewed
FLUX.2-klein-4B weights and the existing license/manifest evidence checks; this change
does not turn that Apple runtime into a Linux/GPU image service. Leave optional tools
unconfigured when unavailable. Do not fetch models or add replacement dependencies
implicitly. Website drafts remain static, private artifacts using the existing `/tools`
`kind: "website"` path; they are never automatically published.

If inference runs remotely, configure its actual processor name, HTTPS endpoint and
public privacy notice. The existing disclosure/revision must accurately describe the
new processor. A processor/model/disclosure change can require new user consent; do
not bypass that revision check. A transport-only streaming flag leaves consent unchanged.

## Health, storage and restart behavior

`GET /health/live` reports only process liveness. `GET /health/ready` returns 200 only
when AI is enabled with valid reviewed-model configuration, the workspace is accessible
for reads/writes, and the configured provider reports that model. It performs no
inference, sends no user prompts, exposes no model/URL/secret diagnostics, times out
in five seconds, and caches results for five seconds. It does not prove model quality,
optional tools, disk encryption, volume durability, load capacity or restored backups.
Mount and verify persistent storage separately before routing traffic. Health probes
are minimal public status responses; protect the service network as described above.

Workspace directories use private permissions. Status records are written atomically
inside each account's `.jobs` directory before work begins and after completion.
Completed status survives restarts; unfinished jobs return `ai_job_interrupted` on
recovery and are never automatically replayed. Created artifacts remain discoverable
even if a restart occurs before the status write. Status access expires one hour after creation, including cached jobs. Physical status
cleanup is opportunistic on that account’s next job start (bounded to 1,000 records)
or an expired-job read; idle workspaces can retain expired status files until then.
Expired status cleanup never deletes artifacts.
Uploads/generated files keep their existing retention policy. Put the workspace on
protected storage with an operator-defined backup/restore and account-deletion plan.

## Streaming contract and rollout

`POST /api/quantum-ai/chat/stream` accepts the exact `/chat` request, authorization,
consent revision and message limits: 4,000 characters per message, at most 19 alternating
messages and 24,000 combined characters. Both transports share 12 requests/minute and
the existing in-flight limits. Response content type is `application/x-ndjson`:

```json
{"type":"delta","text":"Hello"}
{"type":"done","response":{"text":"Hello","model":"Qwen"}}
```

After streaming starts, failures end with `{"type":"error","error":"sanitized_code"}`.
Before streaming starts, authentication/schema/quota/consent failures retain ordinary
non-2xx JSON `{ "error": "sanitized_code" }`. A successful done text exactly equals
concatenated deltas; image/tool responses can contain only done, preserving the existing
`toolJob`, `tool` or `suggestedTool` fields. Provider terminal markers are required.
Malformed, incomplete, hidden-reasoning-only, token-length-stopped and over-4,000-character
answers fail explicitly. Partial text is not a successful completed answer. Client
cancellation cancels the provider; socket backpressure pauses upstream consumption.
Do not retry/replay an image or artifact action automatically after transport failure.

Deploy in this order after the owner's deployment authorization:

1. Update and verify the public API proxy support for `/chat/stream` first. Its previous
   version rejects this path even when an updated runtime advertises streaming.
2. Build the private service from the reviewed source, verify TLS/auth, readiness,
   exact model artifact evidence, persistence/restore, optional tools and account
   isolation with synthetic identities. Preserve truthful processor/disclosure fields.
3. Update the private runtime, or activate the fixed HTTPS origin only after those checks.
   Keep the legacy tunnel path available for rollback without silently changing processors.
4. Release the native client. New clients use streaming only when config advertises
   `streaming: true`; old runtimes omit that flag and use `/chat`. Old clients continue
   to use `/chat` against the new service.

Retain previous reviewed binaries/configuration and perform a synthetic streaming and
legacy-chat smoke check after rollout. Roll back the gateway/runtime target explicitly
if checks fail. Publishing or changing infrastructure is a separate owner action.
