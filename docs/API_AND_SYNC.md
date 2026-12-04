# API, authentication, retries and offline behavior (conditional reference)

Read for changes to a public API, shared schema, auth/session behavior, mobile writes, offline data, long-running jobs or cross-app compatibility. **Online-only applications do not need an offline queue.** Treat backend as authority for shared durable state, permissions and business rules. Exact endpoints/providers depend on the project.

## 1. Choose one authoritative public contract

Select and document **one** existing/implemented strategy:

- **Backend-first:** validated API routes/DTO schemas define the contract; publish/generate OpenAPI or the framework's native representation and derive consumers.
- **Schema-first:** runtime-neutral schema/OpenAPI in a shared package is authoritative; backend implements/validates it; mobile uses public types or a generated client.
- **Existing protocol:** retain GraphQL/protobuf/tRPC or another protocol if already adopted. Check that client packages cannot transitively import backend internals or server-only libraries.

Grocehouse keeps shared runtime request schemas in `packages/contracts` and maintains mobile response types manually. Check changes at both the producer and consumer. Where client generation is configured, document the source, command, outputs and drift check. Keep generated files derived from the authoritative source. Validate untrusted input at runtime and keep ORM entities, private fields and secrets on the server. [Current runtime ownership](../README.md#runtime-ownership)

For every changed operation consider method/path or RPC, auth/authorization scope, input/output/errors, optional vs `null` vs absent values, pagination/cursors and ordering, maximum sizes, retry/idempotency, and compatibility of *meaning*, not only shape. Use stable IDs; specify UTC instants versus calendar dates with timezone/DST, units and numeric precision/rounding for quantities and money. Validate unknown input, explicitly allowlist writable fields and return machine-readable safe errors without leaking stacks/secrets. Protect against excessive query depth/size, page size and rate/resource exhaustion.

## 2. Session and authentication contract

- Client is public/untrusted; use vetted authentication (e.g. OAuth/OIDC authorization code + PKCE when applicable), HTTPS, verified redirect URI/state/deep links. Never embed a client secret or server key in the mobile bundle.
- Store long-lived sensitive credentials in appropriate platform secure storage. Handle persistence/backup, reinstall, biometric changes, restore failures and token expiry.
- Design refresh-token rotation/revocation and concurrent refresh serialization. Avoid infinite refresh loops; on logout/account switch clear and isolate credentials, caches, drafts and pending operations according to the product's data-retention policy.
- Backend checks authentication **and object/field/tenant authorization** on every protected operation; test revoked, wrong-user, wrong-tenant and restricted roles.
- Define client handling for the actual API's auth and conflict errors (commonly 401, 403, 409/412, 429). Do not impose a status mapping inconsistent with the existing API.

## 3. Retriable mutations and ambiguous results

Mobile network failure after sending a write does **not** prove the server failed to commit. Separate `draft/queued`, `sending/unknown`, `confirmed`, `rejected`, `conflict`, and `needs-attention` states when a retryable write or offline UX needs them.

For operations that can be resent (or have expensive/irreversible effects), design appropriate idempotency:

1. One stable operation key per **user intent**, persisted across retries/restarts when needed; new intent means new key.
2. Backend atomically scopes key to principal/tenant + operation/resource and a payload fingerprint; reject key reuse with a different payload.
3. Concurrent duplicates have one durable effect, with a defined response or status lookup; an in-memory mutex alone is insufficient.
4. Choose retention/expiry compatible with expected retry/offline windows; specify behavior once a key ages out.
5. Bound attempts/time/deadlines, use backoff/jitter and respect `Retry-After` when applicable. Do not blindly retry non-idempotent external actions; cancellation may not undo server work.
6. Reconcile unknown results using operation state/resource revision or server lookup rather than asserting failure or exactly-once transport.

Idempotency protects *effects under a defined scope*, not an exactly-once network guarantee. If concurrent edits matter, also choose server-issued versions, conditional updates or ETag/If-Match and map conflicts (`409`/`412` as appropriate) to safe UX. Avoid default wall-clock last-write-wins.

### Current durable mobile mutation policies

The current mobile durable replay transport applies a 20-second client request deadline through `requestResponseJson`. The deadline covers both the `fetch` call and response-body consumption for JSON mutations, receipt intake uploads and recovery-photo uploads. A timeout raises `ApiRequestTimeoutError`, which replay keeps pending as a retryable transport failure. Retryable failures persist a deterministic bounded-exponential `next_retry_at` deadline with a 5-second base and a 5-minute cap. Automatic replay opportunities stop at a future-scheduled head so later queued work cannot leapfrog it. Explicit `replayThroughOperation(...)` retries the requested operation immediately using the same stable identity. Household transfer preserves attempts and last-error state while clearing the destination-local retry deadline so the imported queue gets a fresh replay opportunity. Replay still depends on the existing startup, foreground/sync, and explicit replay triggers. There is no timer or background scheduler.

| Durable mutation | Client deadline | Server replay identity | Conflict policy |
| --- | --- | --- | --- |
| `receipt_draft_create` | 20 seconds | Household plus stable receipt `intakeId`. The server binds the intake to the retained source SHA-256. | Replaying the same intake and source is safe. Reusing the intake for different bytes or retained media returns `409`. |
| `confirm_purchase` | 20 seconds | Household plus `operationId` and payload fingerprint. The fingerprint includes the guarded receipt state and selected line subset. | A committed matching operation replays its stored result. Reusing the operation ID with a changed fingerprint returns `409`; receipt revision, subset and state guards can also return `409`. |
| `receipt_duplicate_review` | 20 seconds | Household plus `operationId` and payload fingerprint. | Matching committed replay returns the stored result. Reusing the operation ID with a changed fingerprint returns `409`; duplicate-review revision/state guards can also return `409`. |
| `receipt_line_amount` | 20 seconds | Household plus `operationId` and payload fingerprint. | Matching committed replay returns the stored result. Reusing the operation ID with a changed fingerprint returns `409`; receipt revision and line-state guards can also return `409`. |
| `receipt_line_quantity` | 20 seconds | Household plus `operationId` and payload fingerprint, including required review revision, acquisition quantity and optional package size. | Matching committed replay returns the stored result; the mobile client then loads the current draft and recovery photos before clearing the queue. Changed intent, stale review or nonpending stock line is rejected. |
| `receipt_product_resolution` | 20 seconds | Household plus `operationId` and payload fingerprint. | Matching committed replay returns the stored result. Reusing the operation ID with a changed fingerprint returns `409`; receipt/product revision and line-state guards can also return `409`. |
| `receipt_barcode_lookup` | 20 seconds | Household plus `operationId` and payload fingerprint. | Matching committed replay returns the stored result. Reusing the operation ID with a changed fingerprint returns `409`; receipt/product revision and line-state guards can also return `409`. |
| `receipt_external_product_choose` | 20 seconds | Household plus `operationId` and payload fingerprint. | Matching committed replay returns the stored result. Reusing the operation ID with a changed fingerprint returns `409`; receipt/product revision and selection-state guards can also return `409`. |
| `receipt_recovery_photo_upload` | 20 seconds | Household and draft plus stable `photoId`, with uploaded bytes bound by SHA-256. The queue `operationId` remains the local replay identity. | Same photo identity and bytes are replay-safe. Reusing the photo identity for different bytes returns `409`. |
| `receipt_recovery_assignment` | 20 seconds | Household plus `operationId` and payload fingerprint, including the recovery evidence and revision guards. | Matching committed replay returns the stored result. Reusing the operation ID with a changed fingerprint returns `409`; revision and recovery-candidate state guards can also return `409`. |
| `receipt_recovery_rejection` | 20 seconds | Household plus `operationId` and payload fingerprint, including the recovery evidence and revision guards. | Matching committed replay returns the stored result. Reusing the operation ID with a changed fingerprint returns `409`; revision and recovery-candidate state guards can also return `409`. |
| `stocktake_create` | 20 seconds | Household plus stable stocktake `sessionId`. | Replaying the same session and scope resumes the same stocktake. Reusing the session with a different location scope or incompatible state returns `409`. |
| `stocktake_item_update` | 20 seconds | Household plus `operationId` and payload fingerprint, including expected item state/count. | Matching committed replay returns the stored result. Reusing the operation ID with a changed fingerprint, changing a non-open session or violating the expected item state/count returns `409`. |
| `stocktake_apply` | 20 seconds | Household plus `operationId` and payload fingerprint. | Matching committed replay returns the stored result. Reusing the operation ID with a changed fingerprint, applying a non-open session or applying against a stale lot snapshot returns `409`. |
| `stocktake_cancel` | 20 seconds | Household plus stable stocktake `sessionId`; the queue `operationId` is local replay identity only. | Cancelling an already-cancelled session returns the cancelled resource again. Cancelling an applied session returns `409`. |
| `stock_action` | 20 seconds | Household plus `operationId` and payload fingerprint, including lot action and any quantity precondition. | Matching committed replay returns the stored result. Reusing the operation ID with a changed fingerprint, a stale expected quantity or an over-consumption attempt returns `409`. |
| `stock_correction` | 20 seconds | Household plus `operationId` and payload fingerprint. | Matching committed replay returns the stored result. Reusing the operation ID with a changed fingerprint or a stale expected quantity returns `409`. |
| `undo_movement` | 20 seconds | Household plus `operationId` and payload fingerprint referencing the original movement. | Matching committed replay returns the stored result. Reusing the operation ID with a changed fingerprint or violating movement/reversal guards returns `409`. |
| `open_lot` | 20 seconds | Household plus `operationId` and payload fingerprint. | Matching committed replay returns the stored result. Reusing the operation ID with a changed fingerprint or opening a lot that already has an open event returns `409`. |
| `printed_expiry` | 20 seconds | Household plus `operationId` and payload fingerprint. | Matching committed replay returns the stored result. Reusing the operation ID with a changed fingerprint or adding printed-expiry evidence to a lot that already has it returns `409`. |
| `freshness_assessment` | 20 seconds | Household plus `operationId` and payload fingerprint. | Matching committed replay returns the stored result. Reusing the operation ID with a changed fingerprint returns `409`; a missing lot returns `404`. |
| `preparation_command` (cook, eat, freeze, close) | 20 seconds per request | Household plus stable `operationId`, exact original command and event time. | Matching committed replay returns the stored result. Changed identity/payload or stale stock/preparation preconditions are rejected. The client reconciles current pantry and prepared dishes before clearing the queue. |
| `shopping_command` (create, recipe, depletion, resolve, save/remove rule, refresh) | 20 seconds per request | Household plus stable `operationId`, exact command and original event time. Rule changes use a stable derived `operationId:refresh` with the same event time. | Matching replay returns the stored mutation result; the client reads current rules, active intents and recurring suggestions before clearing the queue. A definitive derived refresh conflict is failed with explicit partial-success guidance. |

Replay keeps ordinary transport failures, `408`, `429` and `5xx` responses pending with the original operation identity. Other `4xx` responses and locally invalid durable commands become durable failed barriers that require an explicit user recovery or discard action. Queue order uses `created_at, rowid`, so later eligible work cannot overtake an unresolved earlier row. New confirmation enqueue is additionally guarded against unresolved same-draft review changes in pending, sending or failed state. After resolving them, the user must review and explicitly confirm; existing matching confirmation retries retain their operation identity.

Quantity correction uses `PATCH /receipt-drafts/:draftId/lines/:lineId/quantity`. Piece acquisition is an integer count with optional package size; measured mass or volume is the acquired total and has no separate package size. The server derives the price basis, preserves original source text, extraction confidence and paid amount, and increments review and product-match revisions. Changes to package signature or acquisition dimension invalidate affected inferred retailer/history/recovery matches and supersede accepted recovery assignments. Explicit manual/barcode identity is retained. The operation has no ledger effects before confirmation. V5 transfer accepts the new pending operation; older v5 readers lacking this kind reject archives containing it.

Preparation commands are persisted before dispatch with explicit original event time and a separate enqueue time for ordering. At most one unresolved preparation command per household/member is admitted. Replay holds the household mutation boundary through authoritative pantry/preparation reads, cache application and durable clearance. A post-commit read failure or subsequent access loss following an ambiguous attempt retains the original command for retry. Kitchen exposes retry and explicit failed-command discard; discard does not reverse a committed server operation. V5 transfer accepts the preparation kind, rejects multiple unresolved preparation commands and preserves the exact envelope; older v5 readers lacking this kind reject archives containing it. Recipe planning and previews still require the server.

Shopping commands persist before dispatch, with one unresolved command per household/member and the original event time distinct from enqueue time. Save/remove rule replay retains the same primary and derived refresh identities. All shopping commands reconcile current rules, active intents and recurring suggestions under the replay boundary before durable clearance; UI publication follows clearance. Lost responses, ambiguous access loss after an attempt, and post-mutation read failures retain the original command. A definitive derived refresh `409` leaves the saved rule change intact and exposes a failed queue entry; discard and reopening Shopping reload current state with a new refresh. Shopping state is loaded from the server on open. V5 transfer accepts the shopping kind, rejects multiple unresolved shopping commands and preserves exact command evidence; older V5 readers without this kind reject such archives. No server route or database migration is required.

Staged V5 export serializes the logical snapshot and retained media incrementally into the local archive file. It checks the archive limit while writing, hashes the exact wire bytes and publishes a session only after successful staging. The existing V5 JSON bytes, chunk size and endpoints are unchanged. The logical snapshot, one retained media object and inline pending media still occupy memory; import finalization still buffers the complete archive. This is partial export-memory improvement and does not qualify hosted archive capacity.

The R2 staging adapter uses immutable 512 KiB chunks and publishes session metadata last. Conditional writes preserve first-writer-wins semantics across independent Workers; an identical retry succeeds and a conflicting retry fails. The Cloudflare Worker injects this adapter through the dedicated `HOUSEHOLD_TRANSFER` binding, configured as `grocehouse-household-transfer-pilot` in `apps/api/wrangler.jsonc`. Create that private bucket and configure an age-based lifecycle longer than the 24-hour logical session TTL, with margin for export staging, before deployment. Local workerd/Miniflare rehearsal verifies persistence across runtime restart, tenant isolation, concurrent conflicts, exact replay and digest checks. The rehearsal is optional and requires the locally installed Wrangler 4.160.0 / Miniflare 5 beta, using compatibility date 2026-11-17 supported by that runtime. Import validates retained media one object at a time and persists content-addressed bytes before opening the database transaction. Invalid embedded media produces no storage writes. A later storage or database failure may leave unreferenced content-addressed bytes, which are safe to reuse on retry; orphan reclamation remains an operational requirement. Import finalization and inline pending-media bodies still buffer large payloads, and Workers have a 128 MB isolate memory limit. A bounded archive decoder and pending-media transport are still required before the full 128 MiB archive limit can be considered safe in Workers. See [R2 conditional writes](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/), [R2 consistency](https://developers.cloudflare.com/r2/reference/consistency/), [R2 lifecycle](https://developers.cloudflare.com/r2/buckets/object-lifecycles/) and [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) (checked 2026-12-03).

Both staging adapters expose an internal single-pass import reader. It reads chunks in index order, checks each chunk's size and computes the archive digest incrementally. A consumer must exhaust the iterator successfully before publishing any database or media effects: the last yielded chunk is still provisional until the final digest check. The existing finalization route uses the materializing compatibility reader built on the same verification path. A bounded archive decoder and pending-media transport are still required for hosted finalization.

## 4. Offline writes — only when the product supports them

- State explicitly whether offline writes are supported. Online-only products should fail safely and visibly; do not create sync machinery based on this guide.
- Persist queue records with stable IDs, user/tenant scope, versioned payload, created time, retry status and dependencies/order when required. Never replay a previous user's queue after account change.
- Define authoritative server resource revision/cursor, partial-sync checkpoints, deletions/tombstones, duplicate resolution, clock skew and conflict approach **per operation** (rejection + user resolution, domain merge, etc.).
- Support interrupted app writes, device process death, storage quotas, migration of queued payload schemas, and recovery without silently deleting unsent user changes.
- Optimistic state must be reconcilable/reversible. Distinguish queued/failed/needs-attention states, including client restoration after session expiry and a lost response.
- Classify locally cached data/media for encryption, backup exclusion, retention, export/deletion and account isolation according to actual privacy requirements.

## 5. Long operations, events and files — if present

- Long-running server jobs need stable job IDs, visible states, polling or push semantics, cancellation/recovery/expiry. Push is a hint; app must reconcile with authoritative server state after missing notifications.
- Queue jobs/webhooks can arrive twice, late or out of order; verify webhook origin/signature/timestamp/replay controls, persist dedupe state before irreversible effects and follow provider acknowledgment/retry rules.
- Database commit followed by event publication is not automatically atomic. Consider transactional outbox/reconciliation only if delivery guarantees justify it; consumers must still handle duplicates.
- Uploads/downloads need ownership checks, media size/type/content limits, safe parsing/scanning where appropriate, scoped/expiring signed URLs and multipart failure cleanup. Client direct uploads must not grant unrestricted storage access. Protect metadata privacy where required.

## 6. Compatibility and verification

Grocehouse is pre-beta. Preserve persisted data and the recovery path for queued operations. Establish the supported installed-client horizon before beta or a release that promises upgrade compatibility. [Current compatibility policy](../README.md#offline-state-and-compatibility)

Backend often deploys before mobile, but rolling backend instances, previously released mobile clients, pending offline payloads and OTA/native versioning may overlap. Use staged expand → deploy/backfill → mobile transition → observe → retire (or an equivalent tested strategy). Additive fields can still break strict parsers, semantic assumptions or authentication behavior. Record supported old-client horizon; never guess it.

| Change | Backend/provider check | Mobile/consumer check | Historic fixture or recovery check |
|---|---|---|---|
| Add optional response field | Schema, serialization | Unknown-field tolerance | Prior client parser |
| Rename/remove or change meaning | Staged schema, version policy | Both shapes/semantics during overlap | Old request/response samples |
| Auth policy | Revoked/wrong-owner/wrong-tenant | Expiry/logout/403 experience | Old session behavior |
| Retryable mutation | Atomic dedupe, payload mismatch | Same key reused; unknown-response UX | Lost reply + duplicate/replay |
| Conflict/deletion | Revision/concurrent write, tombstone | Reconciliation/cache invalidation | Old queued payload/resource refs |
| Worker or file integration | Duplicate, timeouts, scope | Job state/download/upload errors | Missed push or interrupted transfer |

Run actual backend contract and mobile consumer tests, and check generated-code drift if tooling exists. No generated schema/test/check is implied by this document. More operational cases: `ADVANCED_REFERENCE.md`.

Primary references: https://spec.openapis.org/oas/ · https://api-security.owasp.org/editions/2023/en/0x11-t10/ · https://docs.expo.dev/guides/authentication/ · https://reactnative.dev/docs/security
