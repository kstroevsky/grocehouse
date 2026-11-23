# Groceries round two verification

**23 November 2026 · Commit `84d56d33cb0151ed6ad716094c3a6e42ed692958` on `main`**

[Audit and refactor plan](round-2-refactor.md)

## Scope and checks

The original audit applied the staged root `AGENTS.md`, `apps/api/AGENTS.md`, `apps/mobile/AGENTS.md`, an external/template `INSTALL.md`, `docs/ARCHITECTURE.md`, `docs/API_AND_SYNC.md`, and `docs/ADVANCED_REFERENCE.md`, plus the application README. The current repository does not track `INSTALL.md`; Phase 0 records project-specific adoption in the root/scoped agent files and README instead. The staged index also removed the former root `ARCHITECTURE.md`. The first-round draft used for carryover has SHA-256 `47e64940f7b2eefd6fe3cac5f6828b64ddb0e8913266bbc53500292e9ca8af89`. [Exact staged records](evidence-round-2/staged-baseline.txt) · [First-round draft](/Users/kstroevsky/Documents/Codex/2026-11-21/groceries-refactor-review/groceries-refactor-audit-and-plan.md)

| Check | Result and scope |
| --- | --- |
| `pnpm install --offline --frozen-lockfile` in a fresh Git archive | **Pass** with cached dependencies on macOS. Node 22.22.0 and pnpm 11.29.0. CI pins Node 22.23.5 and the same pnpm version. Node/OS CI parity remains outside this local result. [Log](evidence-round-2/clean-install.log) |
| `pnpm typecheck` | **Pass**, five workspaces. The first invocation refreshed ignored local dependencies to match the lockfile before typechecking. [Log](evidence-round-2/typecheck.log) |
| `pnpm test` with PostgreSQL variables cleared | **Pass**, 503 passed and 7 opt-in API tests skipped. Domain 51, contracts 26, testing 13, mobile 264, API 149. Mobile tests use the Node runner and SQLite adapter for persistence cases. [Log](evidence-round-2/workspace-tests.log) |
| `bash scripts/postgres-concurrency.sh` | **Pass**, 156 API tests and 0 skipped, using the CI script and disposable PostgreSQL 17.10. The gate initializes distinct databases for its transaction, household, recovery, stocktake, inventory, freshness and safe writes cases. The suite still uses PGlite for tests whose configurations select it. All seven tests omitted from the default run executed. [Log](evidence-round-2/postgres-tests.log) |
| Normal Fastify validation probe | **Confirmed discrepancy**, stocktake create and receipt confirmation returned 500 on empty objects, and shopping intent returned 400. Test data was isolated and zero operation intents were written. [Log](evidence-round-2/http-boundaries.log) |
| PostgreSQL migration-session probe | **Confirmed behavior under controlled pool overlap**. DDL issued via the root-pool interface survived rollback while the original session was occupied. DDL issued through `Database.transaction` rolled back. The test targets the adapter call pattern in the migration runner and is not a simulated deployment failure. [Log](evidence-round-2/migration-transaction.log) |
| V1 logical backup round trip | **Size gap reproduced using normal routes**. A small payload restored a minimum-stock rule into a distinct PGlite database with the same test household/member rows. A larger export, 1,267,396 bytes, returned 200 on export and 413 on both validation and import. Real media recovery and PostgreSQL backup/restore remain open. [Log](evidence-round-2/backup-roundtrip.log) |
| TypeScript import scan | **Pass within scanned scope**, 153 tracked non-test TS/TSX sources. No resolved static runtime cycle, mobile-to-API/testing path, unresolved internal specifier, or production entry path to the test package/registrars. The independent scan follows static imports/exports, including type edges for mobile boundaries, and omits dynamic/native edges. [Log](evidence-round-2/dependency-graph.log) |
| Android and iOS JavaScript export | **Pass**, Expo export bundled both platforms with local environment files disabled and output outside the repository. The pinned Mi A3 responded and reported an installed version 0.0.1. No installation, launch, full native build, permission/gesture or upgrade flow was performed. No iOS simulator was booted. [Log](evidence-round-2/expo-export.log) |
| Real macOS Apple Vision multipart smoke | **Both expected outcomes reproduced**. The normal composition returned 200 on a synthetic two-line receipt, EUR 2.78, with byte-identical retained media. Changing only the heading position returned 422 with a three-label/two-charge error and retained the source. This establishes synthetic behavior on macOS 15.8.3. [Log](evidence-round-2/vision-smoke.log) |
| Held-out receipt matching | **Open**. `pnpm --filter @groceries/testing p2:score` exited successfully and reported zero receipts, zero retailer scopes and zero runs. It provides no field-accuracy estimate. [Log](evidence-round-2/receipt-corpus.log) |
| `git diff --cached --check` and source/index integrity | **Pass**. The eight staged documentation entries were preserved. Audit outputs are local files outside the repository. Production services, app data, user receipts and commits were outside scope. |

On the follow-up check, the staged blobs still matched the audit baseline. Fresh typecheck passed, along with five focused API composition/fixture tests and twelve mobile migration/lifecycle/runtime tests, all with zero skips. The receipt scoring command again reported an open gate with zero receipts and zero runs.

## Round-two implementation evidence

| Slice | Executed evidence |
| --- | --- |
| R02 migration atomicity and rollout | The migration runner now uses the existing pinned `Database.transaction` session for marker setup, migration SQL and marker writes. PostgreSQL acquires a transaction-scoped advisory lock before marker setup, then rechecks markers while holding the lock. PGlite fault injection proves failed DDL and marker setup roll back together and retry cleanly. A historical state through migration 020 with linked household, receipt, purchase, stock-ledger and shopping rows upgrades through migrations 021–022 without losing those rows. A stranded unmarked schema stops with recovery guidance and preserves existing data. The disposable PostgreSQL 17 gate ran the independent-session rollback oracle, two overlapping runners and stranded-state case, then completed the full API suite with 162 passed and zero skipped. The fresh default workspace suite also completed with no failures after the R02 implementation. |
| R04 wire contracts, ingress validation and error classification | The real Fastify boundary reproduced the defect before the fix. Empty stocktake create and receipt confirmation requests returned 500 from raw Zod parsing while malformed shopping intent already returned 400. Stocktake and receipt confirmation now use their existing shared request schemas through `safeParse` and convert malformed bodies to `apiError(400)` at the route boundary. New route tests send the malformed payloads through Fastify and verify no stocktake, operation-intent, purchase, purchase-line, stock-lot, movement or price-observation side effects. The shopping boundary test preserves its existing 400 behavior. Existing reviewed-write tests still cover genuine 409 conflicts with zero purchase effects, and the recovery suite still covers the in-progress 503 path. Mobile replay tests explicitly classify 400 and 409 as permanent failures while 408, 429 and 503 return to pending. The historical `operation-legacy` confirmation payload from the local DB migration fixture cannot satisfy the current confirmation contract, is rejected before transport and becomes an explicit failed recovery item. The oldest supported installed-client horizon is still unresolved, so this evidence does not claim released-old-client compatibility. Focused API tests finished with 20 passed, zero failed and 2 PostgreSQL-only skips. Focused mobile compatibility and migration tests finished 32 of 32 passed. Receipt recovery finished 11 passed and 2 PostgreSQL-only skips. API and mobile typechecks passed. The fresh default workspace suite exited successfully with domain 51/51, contracts 26/26, testing 13/13, mobile 266/266 and API 156 passed with 10 opt-in skips. The disposable PostgreSQL 17 gate then ran the full API suite with 166 of 166 passed and zero skipped. |

## Codegraph cross-checks

Codegraph's indexed source and caller output identified composition, workflow ownership and fan-out. Test adjacency is a navigation aid. I used actual test files and runtime probes to assess behavior. [Saved graph excerpts](evidence-round-2/codegraph-summary.txt)

| Path investigated | What changed in round one or what warrants protection |
| --- | --- |
| `createApiApp → registerP1Routes → route registrars` | Existing Fastify composition hands down one DB, scoped access, provider/media services and read dependencies. The route tree and absence of the fixture endpoint are protected. Production dependency scan corroborates the fixture separation. |
| `App → household lifecycle/runtime → sync and mobile replay → SQLite` | Startup, foreground sync and replay owners now exist. Local/mobile account scope and a request's resolved identity need a common boundary if the current fixed identity becomes dynamic. |
| `outbox replay → dispatch → apply session/cache → clear → release photo` | The coordinator and local DB have separate test seams. A combined restart test must exercise the ordered durable boundaries. |
| `receipt intake → extraction attempt/owner → draft persistence` and `recovery upload → claim → proposals → explicit assignment` | Extraction/recovery owners are already extracted. PostgreSQL tests exist for claim competition. Media, provider and native fault cases remain relevant. |
| `household routes → snapshot, pantry, history and backup` | Route composition and read-model owners exist. Preserve repeatable-read semantics, canonical revisions, cache projection and fixed v1 codec. |
| Stocktake, lot movements, cooking, prepared dishes, and shopping | Distinct entry points share lots, movement, conversion or operation-intent semantics. The next extraction needs invariants across commands that can touch the same state. |

## Carryover from the first round

Both rounds use the same architectural direction: separate responsibilities within the existing stack and preserve public and persisted behavior during moves. The first round focused on splitting the original entry points. Round two starts with those boundaries in place, prioritizes the new migration, validation and backup findings, and makes further extraction conditional on a remaining ownership problem and evidence at the affected boundary.

The first draft's primary baseline was `0d494a3`. I compared its file sizes with `84d56d3` and rechecked the active API and mobile composition with Codegraph. The counts show where the entry points were decomposed. Use the behavior checks to assess compatibility. [First-round plan](/Users/kstroevsky/Documents/Codex/2026-11-21/groceries-refactor-review/groceries-refactor-audit-and-plan.md:274)

| Entry point | First-round baseline | Current baseline |
| --- | ---: | ---: |
| API registration, `p1.ts` | 4,446 | 275 |
| Mobile app, `App.tsx` | 2,863 | 345 |
| Mobile SQLite facade, `localDb.ts` | 802 | 46 |
| Mobile API facade, `api.ts` | 845 | 7 |
| Contracts package root, `index.ts` | 552 | 8 |

| Prior scope | Current disposition |
| --- | --- |
| Shared contract files and mobile transport split | Implemented. Stable root imports and wire tests exist. Old installed-client fixtures, successful JSON validation and error consistency remain R04. |
| Fixture route isolation and API route family decomposition | Implemented. Production route tree passes and fixture creation is only injected by explicit test setup. Before removing the retained mobile fixture helper, check historic and development callers. Preserve historic stored fixture session fields. |
| Mobile shell and workflow extraction | Implemented at major seams. `App.tsx` is 345 lines and composes separate screens and workflows. Rendered/physical flow and stale-completion risks remain R05 and R16. |
| Local DB extraction and restart repair | Implemented and tested with desktop SQLite including stranded states and SQL interruption boundaries. Native in-place upgrade and end-to-end replay remain R06–R09. |
| Deep backend service extraction | Receipt extraction/recovery/persistence, product matching, catalogue, metrics, pantry and history are extracted. Remaining mixed route transactions are conditional Phase 3 scope. |
| PostgreSQL and locked dependency baselines | Build script policy explicit and frozen offline install passes. Dedicated CI script now runs all opt-in cases. More race and migration tests are tied to the operations they protect. |
| Recovery detector in-progress handling | Current recovery uses 503 and mobile leaves it retryable. Intake extraction independently uses 409. Preserve this distinction in mechanical changes. |
| Receipt field quality, device gate and compatible rollout | Open. Retain the exact held-out criteria, native upgrade/lifecycle checks, explicit old-client support horizon, and per-slice release/rollback gates. |
| Core domain and database adapter protection | Carry forward. Scoped use of the existing pinned transaction is the planned migration fix. Core adapter behavior and pure domain rules remain outside general restructuring. |

## Safeguard review

The checks in the plan identify what a regression test should fail on. The probes above and the implementation table record current evidence. Remaining slices still require their own tests and refactor evidence.

| Risk | Independent oracle and ineffective-test check |
| --- | --- |
| R01 identity | Two fixed tenants, separate principals then revoked credentials, and a same-household collaborator. A single household fixture cannot prove isolation. |
| R02 migration | Inspect schema and marker from an independent session after forced failure. Successful migrations on an idle connection cannot prove session pinning. |
| R03 backup | Export via GET, feed those exact bytes to validation/import and compare state in a separate database. In-process codec success alone misses ingress limits, real identity conflicts and file availability. |
| R04 contracts | Send old/current wire payloads to the real registrar, consume actual response bytes, and inspect status plus DB effects. A unit schema parse or a generic cast alone misses the HTTP retry contract. |
| R05 lifecycle | Hold an async completion across cleanup/navigation and assert visible/state effect and subscriptions. Counting calls on a mocked AppState alone misses mounted behavior. |
| R06 SQLite | Reopen the same historical on-device fixture, inspect version/data after faults and compare offline state before refresh. A fresh database or desktop SQL adapter alone misses native connection behavior. |
| R07 outbox | Terminate between observable durable boundaries, then assert one server effect, an eventually cleared queue and stable ID. Reconstructing in-memory rows alone misses persistence and acknowledgment ordering. |
| R08 confirmation | Compare exact subset, pending lines, purchase, movements and next local ID before/after the persisted replay. Checking successful response alone misses doubled effects or changed local recovery. |
| R09 media | Compare retained content hash and ownership across native restart and server/file failure. A successful upload with synthetic bytes alone misses native permissions, path durability and cleanup. |
| R10 extraction | Reopen shared DB/media with two owners and verify only the current owner can publish one draft. Add separate real extraction and held-out structure checks for parser behavior. |
| R11 matching | Label ambiguity and expected manual change outside the matcher, then inspect draft and ledger around proposal/assignment. Snapshotting matcher output alone would freeze any wrong preselection. |
| R12 snapshot | Interleave a known committed write between read components, then compare coherent before/after snapshots. Two reads after a completed write prove convergence but not isolation. |
| R13 ledger | Assert exact quantities, movement counts, evidence and no stray rows after rollback using independent clients. Validating only returned pantry conceals duplicate or missing movements. |
| R14 cooking/shopping | Start with an independently calculated ingredient deduction and expected intent linkage. Preserve immutable evidence and verify distinct winner effects across races. Asserting a successful refresh alone misses pruning and provenance. |
| R15 products | Compare frozen provider/clock fixtures with exact expected provenance and quantities. Treat timeout and not-found as distinct and observe cache/storage effects. A live success alone misses negative/failed-cache behavior. |
| R16 UI and release | Use actual platform entry flow and build IDs. Run visible permission and interaction checks plus the install-over-old-version path. A JS export proves bundling. |
| R17 runtime/enforcement | Use representative synthetic size and a known forbidden dependency edge for control. One empty-database or compile-only check does not measure resource behavior. |

## Review disposition

A separate read-only reviewer checked the plan against the previous draft, merged source, staged guidance and local evidence. The candidate incorporates six requested corrections: enforce identity before shared deployment, handle stranded migrations, preserve receipt parity with frozen state and denominators, specify each queue crash outcome, require old-client proof before an affected wire change, and verify signing identity for native upgrades. The reviewer confirmed all six corrections on the updated draft. The final replay wording explicitly preserves later eligible rows after a cleared operation. A small backup probe also disproved the preliminary suspicion that v1 omits minimum-stock rules. The oversized v1 finding uses the exact exported bytes.

The repository was checked against current guidance and the baseline shows a much smaller structural refactor surface. The three reproduced findings are scoped behavior work. The primary open gates are native execution, previous-client fixtures, a PostgreSQL plus media restore rehearsal, real receipt holdout and live deployment exposure/provider configuration. The plan is proposed and remains outside the staged repository changes.
