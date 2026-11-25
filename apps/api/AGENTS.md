# Backend agent rules — apps/api/

Apply the [root instructions](../../AGENTS.md), including their planning links when behavior or release scope changes. Follow the existing Fastify feature routes. Use the [architecture guide](../../docs/ARCHITECTURE.md) for structural decisions and the [API and sync guide](../../docs/API_AND_SYNC.md) for public API, auth, retries or client compatibility.

- Give each durable business concept one module owner. Keep handlers focused on transport, input validation and response formatting; put meaningful business decisions in testable operations/rules. Add layers only when responsibility or complexity warrants them.
- Validate untrusted input at the boundary. Authenticate and authorize *each protected operation, resource and writable field* on the server; do not trust client-provided owner, tenant, role or price. Check negative cross-user/tenant cases.
- Use database constraints for durable invariants where suitable. Choose an intentional transaction owner and a concurrency strategy for contested writes; check rollback and duplicate/conflicting requests. No slow external calls inside DB transactions.
- Use versioned, rehearsable migrations; preserve existing data and old/new code overlap. Plan backup/recovery for irreversible changes. Never touch production data without approval.
- For external calls, workers, webhooks or uploads, apply relevant timeouts, limits, signature/origin validation, idempotent effects, bounded retries and safe recovery; use an outbox only if reliable DB-to-event publication is genuinely required.
- Keep secrets and personal data out of code, logs, traces and fixtures. Check resource limits, query scope, N+1/unbounded fetches, SSRF and unsafe upload paths where applicable.
- Prefer focused domain/API tests plus realistic database integration tests for transactions, auth and migrations. Do not confuse mocks with proof of concurrent/database behavior.
- Use file-specific size review thresholds in `../../docs/ARCHITECTURE.md`; never split a cohesive transaction or algorithm just to reduce LOC.
- Before completion, inspect changed API consumers, migrations, permissions, errors and actual checks; report untested failure modes.
