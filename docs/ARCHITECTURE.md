# Architecture and file-size reference (open by topic, not every task)

This guide covers engineering conventions for Grocehouse's Expo/React Native app and Fastify API. The [README](../README.md#runtime-ownership) records the runtime entry points. The [product architecture](product-planning/own-app-architecture.md) describes the current system and target design, and the [delivery plan](product-planning/groceries-app-plan.md#current-delivery-and-evidence-gates) sets feature priorities and release gates.

Preserve the existing framework conventions and review only the sections relevant to the change. File sizes are review prompts. No research establishes a universally optimal directory layout, abstraction count or file length for coding-agent accuracy or token use.

## 1. Choose the simplest structure compatible with real needs

- **Small app:** colocated screens/handlers, small domain functions and tests can be sufficient. Do not pre-create layers.
- **Growing app:** organize cohesive features/domains with explicit ownership, stable interfaces and near-code tests; prefer a modular monolith unless deployment/isolation needs justify services.
- **Complex feature:** distinguish presentation/transport, application coordination, pure business rules and persistence/infrastructure *only if that decomposition makes behavior easier to reason about, test or change*.
- **Existing project:** follow its established feature, DI, routing, navigation, query, state and persistence conventions. Do not migrate to Nest/Fastify/Expo Router/a new state store to match examples.
- **Monorepo vs polyrepo:** use a monorepo for frequent coordinated changes and shared tooling, not purely to save agent tokens. Separately deployed runtimes still own their builds. Create shared packages only for real reuse and safe runtime dependencies.

## 2. Illustrative application source layout (not files to pre-create)

```text
project/
  apps/
    mobile/
      AGENTS.md
      package.json
      src/
        app/                     # Expo Router only; otherwise existing navigator
        features/
          inventory/
            inventory-screen.tsx
            inventory-item.tsx
            use-inventory.ts     # Only when coordination warrants it
            inventory-rules.ts   # Pure/testable rules if applicable
            inventory-api.ts     # Query/transport adapter if applicable
            __tests__/
              inventory-rules.test.ts
        workflows/               # Optional explicit cross-feature UX flows
        shared/                  # UI primitives, network/storage/platform adapters
      assets/
    backend/
      AGENTS.md
      package.json
      src/
        main.ts                  # Framework startup/shutdown if applicable
        modules/
          inventory/
            inventory.routes.ts # Framework/HTTP adapter if applicable
            inventory.schema.ts # Runtime request/response validation
            adjust-stock.ts     # Application operation
            stock-rules.ts      # Pure domain behavior
            inventory.repo.ts   # Feature-owned DB adapter
            __tests__/
              adjust-stock.test.ts
        workflows/               # Optional explicit domain orchestration
        infrastructure/          # DB/auth/queues/telemetry/provider clients
      db/migrations/             # Only if existing tooling uses this location
  packages/api-contracts/       # OPTIONAL if schema-first strategy chosen
  infra/                        # OPTIONAL, only with existing infra/tooling
```

Routes, native projects, migrations, deployment files and generated artifacts must live where installed tooling expects them. Backend-first contract generation may not require `packages/api-contracts`. Avoid wildcard export chains, feature-private deep imports and cross-module cycles. Domain-specific adapters may stay feature-local.

### Project directory rules

- Put new or moved unit and feature tests in a `__tests__/` child of the directory that owns the behavior. Keep the workspace's existing test naming and discovery conventions. Tests that span multiple features belong in a named integration test area within the owning workspace, inside the configured test discovery path.
- Keep roughly 10 or fewer hand-written files directly in each directory, including test directories. Count direct files only. When a directory grows past the target, group related files into feature or subfeature directories with clear owners. Keep cohesive files together when another level would obscure ownership or add indirection.
- Follow tooling requirements for generated output, assets and fixed layouts such as native projects and ordered migrations. Apply this rule when adding or moving files and reorganize existing directories in focused changes with their import and test discovery checks.

## 3. Ownership and dependency boundaries

| Concern | Correct primary owner | What to avoid |
|---|---|---|
| Navigation, screen composition, ephemeral UI state | Mobile route/screen/component | Server business policy buried in a view |
| Server resources and cache | Established mobile query/cache owner | Shadow copies in unrelated global stores |
| Durable local draft/cache/optional offline queue | Mobile feature persistence owner | Silent data loss or mixing user accounts |
| Auth session UX/token storage | Mobile auth feature with server session policy | Client credentials as server authorization |
| API transport and public schema | One configured authoritative contract source | Separate manually maintained mobile/backend DTO truths |
| Authoritative permissions and durable invariants | Backend use case/domain + DB constraints | Trusting caller-supplied owner/tenant/price |
| Persistence/queries/migrations | Owning backend module, actual migration tooling | Cross-feature ad hoc table reads or writes |
| Cross-feature workflow | Explicit coordinator only when required | Circular direct feature imports |
| External paid/privileged integrations | Backend/provider adapter | Bundled server keys or unsafe client direct calls |
| Infrastructure/logging/telemetry | Existing runtime infrastructure | Domain logic tied to framework loggers without need |

When code crosses module boundaries, expose intentional public operations/contracts; keep internal schemas and persistence models private. Domain computations that need consistent client previews and server validation should have *one authority*; duplicate pure logic only if sharing is safe and validated, otherwise treat the backend as authority. Shared TypeScript types provide no runtime validation.

## 4. React Native design decisions

- **Routing:** Expo Router route files should mostly assemble screens, layouts and navigation; ordinary components live outside routes. For React Navigation/CLI, respect the actual navigator; don't create `src/app/` just to match a sample.
- **State:** local component state for transient interaction; existing query cache for server data; persisted drafts/queues with explicit ownership and schema upgrades. Derive values rather than maintaining unnecessary effect-synchronized copies. Avoid parallel global state/cache libraries.
- **Async:** clean up listeners, subscriptions and in-flight work when possible. Prevent stale responses from overwriting state after navigation, logout or account switch. Timeouts/aborts do not prove a server-side mutation was canceled.
- **Platforms:** share implementation by default. For small differences use `Platform.OS` or `Platform.select`; substantial API differences justify `.ios`, `.android`, `.native`, `.web` files with compatible exported interfaces. Web is a separate supported target, not automatic.
- **Device:** permissions, deep/universal links, app resume/process death, OS background limits, gestures/keyboard/safe areas and real device performance matter when a change touches them. Expo Go does not replace native build testing.
- **Expo:** use documentation matching installed SDK; respect CNG-generated vs deliberately maintained `ios/` and `android/`; do not blindly add legacy Metro workarounds for monorepos. OTA updates must target a compatible native runtime/version.
- **UX:** address loading, empty, errors, retry, revoked permissions, pending/unknown outcomes, accessible labels/focus/text scaling, reduced motion, localization and device sizes as relevant. Profile release builds before introducing blanket memoization, virtualization or new state abstractions.
- **Security/privacy:** mobile bundles and `EXPO_PUBLIC_*` are public. Secure storage for sensitive credentials; prevent private drafts, cached media and queued operations from leaking between accounts. Validate untrusted links and notification payloads; backend always authorizes actions.

## 5. Backend design decisions

- **Transport:** controller/handler parses, validates and serializes; meaningful business rules and authorization are testable operations; avoid mandatory empty controller/service/repository chains.
- **State:** explicit domain owner, transaction boundary and durable constraints. Pick conditional writes, optimistic revision, row locks or isolation according to expected concurrency. No long network calls within database transactions.
- **Data:** versioned migrations (often expand → backfill → contract), old/new backend overlap, backups/recovery and representative data rehearsal. Design tenant-scoped queries, deletion, indexes, N+1 avoidance, paging and rate limits.
- **Auth/security:** validate ingress/job/webhook payloads, object/field/tenant permissions, writable-field allowlists, session expiry/revocation and cross-tenant negative cases. Protect against SQL injection, SSRF/untrusted URLs, oversized uploads and resource exhaustion where exposed.
- **Async:** queues/webhooks may replay or reorder; workers need bounded retries, idempotent outcomes and restart/poison handling. Introduce an outbox only when DB-to-event reliability requires it; sagas only for genuine cross-system workflows.
- **Runtime:** configured health/readiness, graceful shutdown, safe structured logs, correlation IDs and limits. Avoid blocking the Node event loop; instrument meaningful p95/p99/error/queue measures before optimizing.

## 6. Detailed file-size guidance — backend

Physical hand-written source lines, not token counts. **Comfortable ranges are not minimums.** Exceeding a review threshold triggers a cohesion review, never a forced split or CI failure.

| Backend file type | Comfortable range | Review above | Look for |
|---|---:|---:|---|
| HTTP controller / route | 40–150 | 200 | SQL, policy, orchestration mixed with HTTP |
| Middleware / guards / auth hooks | 30–120 | 180 | Multiple unrelated concerns or broad mutable state |
| Application use case / service | 80–250 | 350 | Several independent workflows or long IO orchestration |
| Domain rule / aggregate / state machine | 80–300 | 400 | Distinct invariant groups; do not break cohesive algorithm |
| Database repository / query adapter | 80–250 | 350 | Unrelated tables/features; query + policy mixing |
| External service integration | 60–220 | 300 | Multiple providers; transport mixed with policy |
| Queue handler / background worker | 60–220 | 300 | Business logic mixed with delivery/retry plumbing |
| Request/response/validation schema | 30–200 | 300 | Distinct public versions or separate feature ownership |
| Auth/session policy implementation | 60–220 | 300 | Authentication, authorization, audit mixed together |
| Framework config / bootstrap | 30–150 | 250 | Unrelated startup subsystems or side effects |
| Pure helpers / utilities | 20–150 | 200 | Cross-domain dumping ground, generic abstractions |
| Unit test / fixture setup | 100–350 | 500 | Unrelated behaviors; hidden test ordering |
| Integration / contract / API test | 150–500 | 700 | Different independent scenarios / overly broad fixtures |
| Migrations, generated code, fixtures | No generic target | Review impact and safety | Follow migration/tool semantics, never split by length |

## 7. Detailed file-size guidance — React Native

Generated code, data fixtures, translations and native build files do not have a generic line-length target. Keep coherent algorithms whole; don't compress formatting, strip comments or create indirection just to meet numbers.

| Mobile file type | Comfortable range | Review above | Inspect |
|---|---:|---:|---|
| Shared reusable UI component (`.tsx`) | 40–150 | 200 | Independent views/state or unrelated presentations |
| Screen / feature container | 100–250 | 350 | Network, storage, domain rules mixed with rendering |
| Feature-specific component | 40–180 | 250 | Distinct interactive regions, prop overload |
| Custom React hook | 40–150 | 200 | Unrelated effects or independent lifecycles |
| Pure business rules / transforms | 100–300 | 400 | Distinct invariants, but keep cohesive algorithms |
| State store / reducer | 50–200 | 300 | Too many unrelated state owners and subscriptions |
| Feature API / query adapter | 75–250 | 350 | Multiple providers/resources or invalidation rules |
| Local persistence / sync adapter | 80–280 | 400 | Migration, query and sync orchestration conflated |
| Navigation / route wiring | 10–100 | 150 | Domain behavior embedded in routing |
| Platform-native bridge / adapter | 60–250 | 400 | Platform responsibilities; follow native conventions |
| Types / public validation schemas | 30–200 | 300 | Unrelated features or stale duplicated DTOs |
| Unit / component test | 100–350 | 500 | Unrelated behavior groups or fragile setup |
| Integration / E2E test | 150–500 | 700 | Separate scenarios and expensive setup |
| Generated code, translations, assets | No generic target | Review tool conventions | Do not split by line count |

## 8. Split-or-keep decision (more important than line count)

1. **Split** when independent responsibilities have different reasons to change, test boundaries, permissions, lifecycles, API contracts or platform implementations.
2. **Keep together** when code forms one cohesive algorithm/transaction/interaction and splitting would add call hopping, pass-through interfaces or hidden coupling.
3. If long, inspect actual call sites and testability before extracting. If short, do not invent new files to reach a target size.
4. Follow the [project directory rules](#project-directory-rules) for test placement and group related files by ownership. No automatic one-hook/one-class/one-file policy.
5. Explicit public exports can protect boundaries; avoid deep wildcard barrel chains. Do not invent a generic `shared/utils` dumping ground.

## 9. Verification by change scope

| Change | Evidence to seek |
|---|---|
| Pure mobile/backend rule | Focused unit/regression tests and type checking |
| Component/navigation/accessibility | Component interaction checks; platform smoke when meaningful |
| Native permissions/module/deep link | Real build/simulator/device for affected platforms, or mark unverified |
| Backend API/validation/auth | Valid + invalid inputs, 401/403, cross-owner/tenant, serialized errors |
| DB query/transaction/migration | Nonproduction realistic DB tests, rollback/concurrency, old-data migration |
| API contract | Backend provider, mobile consumer, old-client fixtures, drift checks if configured |
| Offline/retriable mutation | Duplicate, response lost, conflict and account-switch/restart recovery tests |
| Webhook/worker/provider | Signature, duplicate, timeout, replay, restart and poison outcomes as relevant |
| Release/OTA/infrastructure | Compatible client/native versions, staged rollout/rollback and operational monitoring |

Use only configured tools and test commands; do not fabricate executed checks. Evaluate agent-facing changes by repeated representative tasks, independently verified acceptance, regressions, time, total cost/tokens (including retries and cached tokens), and unnecessary file visits—not file count.

Additional edge cases are in `ADVANCED_REFERENCE.md`; public contracts/session/offline policy is in `API_AND_SYNC.md`. Neither is an instruction to build optional infrastructure preemptively.

## Android receipt evidence

The Expo module owns private image decoding and bundled recognition. The contracts package validates the single-page hierarchy and derives the same normalized observations on mobile and API. The domain parser accepts an explicit purchase timestamp for deterministic replay. The mobile app represents the chosen day at noon UTC. The existing receipt session and SQLite outbox own retained bytes and pending intent. V5 rewrites the local URI and outbox checksum while preserving the evidence.

The API stores media outside SQL and commits the intake, attempt and optional review draft together. The native operation bypasses inference and queues. Receipt edits and confirmation retain their existing transaction owners. See [API and sync](API_AND_SYNC.md#native-android-receipt-submissions).

For version 3, the contracts package owns Android price-column preprocessing shared by the device preview and API. Domain receipt parsing validates row assignments, calculations and totals. Only the server creates the authoritative review from those results. Existing receipt candidates persist the amount hold through confidence and represent unknown quantities as null. No additional queue, database migration or recognition provider is needed.

For version 4, cash-footer recognition remains in shared price-column preprocessing. A suspected deposit can enter review as an unclassified line with no inventory identity. The guarded amount edit owns the explicit classification and its idempotent replay. The existing approval rules continue to require a product and quantity for stock. No schema migration or new outbox command is needed.

Version 5 moves the tilted card-footer experiment into shared receipt preprocessing. Only the derived parser view projects the two footer amounts. The server independently checks the resulting total and applies the same amount, quantity and role holds used by column review. The crop check stays local to the QA preview.
