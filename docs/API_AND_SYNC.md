# API, authentication, retries and offline behavior (conditional reference)

Read for changes to a public API, shared schema, auth/session behavior, mobile writes, offline data, long-running jobs or cross-app compatibility. **Online-only applications do not need an offline queue.** Treat backend as authority for shared durable state, permissions and business rules. Exact endpoints/providers depend on the project.

## 1. Choose one authoritative public contract

Select and document **one** existing/implemented strategy:

- **Backend-first:** validated API routes/DTO schemas define the contract; publish/generate OpenAPI or the framework's native representation and derive consumers.
- **Schema-first:** runtime-neutral schema/OpenAPI in a shared package is authoritative; backend implements/validates it; mobile uses public types or a generated client.
- **Existing protocol:** retain GraphQL/protobuf/tRPC or another protocol if already adopted. Check that client packages cannot transitively import backend internals or server-only libraries.

Document source path, generation command, ownership, emitted paths and drift check in the real project README. Never maintain two independently editable transport definitions or hand-edit generated files. Typed clients are not runtime validation. Share only public DTOs/schemas; internal ORM entities, private fields and secrets stay on server.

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
