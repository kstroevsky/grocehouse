# Advanced risk and edge-case checklist (do not load for routine edits)

This is an **optional reference**, not a mandate to build every mechanism. Open the relevant section for actual database, security, privacy, native, release or infrastructure risk. Preserve real tools and configurations. Do not describe a policy as mechanically enforced unless tests/linters/CI actually enforce it.

## A. Backend data and concurrency

- Scope all read/write paths by authorized principal/tenant, including search, pagination, aggregate queries, exports, caches and workers. Never rely only on client-supplied owner/tenant fields.
- Use DB unique/foreign-key/check constraints when suitable; translate predictable violations into safe API errors. Handle soft-delete uniqueness, cascading deletion, audit trails and retention deliberately.
- For contested writes pick atomic conditional SQL, optimistic revisions, isolation/locks or serialization with an explicit transaction owner. Test concurrent requests, deadlocks/retries and rollback using an actual nonproduction DB where practical.
- For multi-step migrations: version them, rehearse with representative legacy data, review locks/backfill throughput, account for old/new application overlap and prepare backup/restore or feature disablement. Reverse migration is not always safe or possible.
- Make SQL/query plans representative; avoid N+1 queries, unbounded scans/joins/response size, CPU-intensive Node request handlers and infinite job backlog. Cache only with a known freshness/invalidation strategy.
- Database + external side effect: prefer a simple synchronous boundary when adequate; introduce outbox/reconciliation if durable publish after commit is necessary. Cross-service compensation/saga applies only to real distributed business flows.

## B. Security and privacy

- Authentication and authorization are different: check operation, resource and field permissions, writable-field allowlists, revoked sessions and tenant separation. Test both denied actions and denied **data reads**.
- Protect against SQL injection, unsafe deserialization/output, mass assignment, user-controlled URLs/SSRF (including redirects/DNS behavior where relevant), excessive payloads, unsafe file formats and endpoint abuse.
- Cookies in browsers may need CSRF defenses. Native token flows need secure redirect-state handling; never assume a browser-specific defense applies identically to every API.
- Validate webhooks at origin/signature/replay boundary. Keep signing material, service account tokens and auth headers out of clients, logs, traces, screenshots, test fixtures and tracked environment files.
- Classify PII and sensitive media. Define retention, local encryption/backup exclusions when required, exports and deletion across mobile cache, server DB, object store, search, logs and backups. Do not promise instantaneous purge of immutable backups.
- Keep DEV/STAGING/PROD environments and datasets separate; ensure previews/test jobs cannot accidentally write to production. Protect build/signing and CI credentials, review third-party CI actions and permission grants.

## C. Jobs, uploads, providers and operations

- Workers/webhooks: duplicate, delayed, out-of-order and lost delivery; persisted operation ID, bounded backoff/jitter, poison-message quarantine/recovery, replay visibility and graceful shutdown/drain.
- External APIs: timeouts, resource/concurrency budgets, 429/503 and `Retry-After`, provider idempotency and reconciliation for billed/irreversible operations; validate provider responses as untrusted.
- Long jobs: durable job state, user-visible status and cancellation limits, cleanup and expiry; don't hold open an HTTP request indefinitely by default.
- Uploads/downloads: size/MIME/content checks, parser safety, signed URL purpose/expiry, ownership checks, media privacy, antivirus/scanning when threat warrants it, failed multipart cleanup, and memory/streaming limits.
- Operational behavior: health/readiness, versioned config checks, structured redacted logs, correlation/request IDs, latency/error rate, queue lag, safe startup/shutdown and recovery ownership. Avoid adding observability dependencies without an operational need.

## D. React Native lifecycle, UX and privacy

- Device: permissions (including later revocation), background restrictions, process death, deep-link return from auth, incoming notifications, temporary media, storage quota, interrupted local writes and platform differences.
- Async: unsubscribe/cancel when possible; guard stale responses after unmount/navigation/account switch. Abort and timeout do not necessarily cancel backend processing.
- Data: cache/secure token storage have different guarantees. Protect drafts, photos, downloads and pending writes by account identity; migrate local schemas and queue payloads without silent data loss; plan backup/restore/reinstall behavior.
- UI: loading/empty/error/retry/conflict/pending/permission-denied states as appropriate; screen-reader roles/focus/labels, large fonts, contrast, reduced motion, responsive keyboard/safe area, translated text and correct currency/date formatting.
- Performance: stable list keys, sensible image size/caching, virtualize long lists only when justified, avoid heavy JS-thread work and blanket memoization; measure on lower-end devices/release profiles with large data and slow networks.
- Build: verify actual React Native/Expo SDK and native dependency compatibility. Expo Go lacks some native functionality. For CNG keep generated native folders generated; preserve maintained native projects. In monorepos avoid duplicate native library versions and blindly copied old Metro fixes.
- Delivery: OTA JavaScript updates cannot add missing native capabilities. Verify native runtime version, channel, phased release and rollback behavior, including persisted offline schema and authentication compatibility.

## E. Risk-proportional tests and delivery

| Area | Focused evidence |
|---|---|
| Pure logic | Unit tests and edge-case regression |
| UI and platform | Component tests + relevant actual Android/iOS/web smoke/build/device testing |
| Auth/privacy | Revoked/wrong-user/wrong-tenant/read + field write tests, logout/account switching |
| API change | Provider + consumer contract tests, old-client and old-queued-payload fixtures |
| Database | Realistic DB, isolation/rollback, migration with old data, recovery rehearsal |
| Retryable writes/offline | Lost response, duplicate send, interrupted app, conflict, retry cap |
| Worker/provider | Duplicate/restart/timeout/429/poison, billed-effect reconciliation |
| Release | Old/new backend overlap, supported mobile versions, staged rollout/rollback/monitoring |

Use configured scripts and test environments; mock networks for focused tests but do not claim mocks establish native or database concurrency guarantees. No production migration, data deletion, deployment, app-store submission or credential rotation without explicit authorization. In reports separate **tested**, **not tested**, and **requires a real environment**.

## F. Agent-document hygiene and evidence

- Root and scoped AGENTS are *frequently loaded*, so keep them limited to non-obvious mandatory rules. Link to this reference for rare failure modes; do not duplicate exhaustive lists across agent files.
- If commands, paths, schema owners, SDK versions or service names become stale, correct the relevant reference with the code. Do not create a second conflicting source of truth in another agent format.
- Prefer scoped symbol/path search, exact code for edited files, and real test feedback; expand to call graphs/structure only when complexity warrants it. Do not require expensive repository indexing for simple edits.
- For nontrivial cross-app work, a short acceptance/risk note can cover producer, consumer, authority, versions, auth, retries/offline (or explicitly unsupported), data migration, tests and release order. Do not create a plan document for every typo.
- Measure architecture changes on repeated representative tasks using the same agent/harness; success/regressions, total input/output/cached tokens and retries, time, files revisited/changed, native/back-end failures. Cost per independently verified successful task is more useful than lines/files alone.
- Feature-first/modular monolith and all file-size ranges are **engineering defaults**, not experimentally proven optimal AI architectures. Evidence is mixed on persistent AGENTS files; unnecessary or outdated instructions can increase cost.

Selected primary sources (check installed versions):

- OpenAI agent engineering: https://openai.com/index/harness-engineering/
- Agent instruction study: https://arxiv.org/abs/2602.11988 ; stale-instruction study: https://arxiv.org/abs/2611.09802
- Code retrieval: https://arxiv.org/abs/2611.07286 ; context selection: https://arxiv.org/abs/2610.21073
- React Native: https://reactnative.dev/docs/security ; https://reactnative.dev/docs/testing-overview ; https://reactnative.dev/docs/performance
- Expo: https://docs.expo.dev/guides/monorepos/ ; https://docs.expo.dev/eas-update/runtime-versions/
- Backend: https://api-security.owasp.org/editions/2023/en/0x11-t10/ ; https://www.postgresql.org/docs/current/ddl-constraints.html ; https://spec.openapis.org/oas/
