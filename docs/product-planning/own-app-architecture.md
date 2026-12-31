# Groceries app · planned architecture

**Pilot status · 31 December 2026.** Use V7 for new household exports and upgrade the receiving API first. V7 records former members. V6 and V7 preserve reviewed stocktake finds and proposal bindings that V2–V5 omit. Keep the source installation and paired database and media backup until the destination is verified. See the [current verification and remaining pilot checks](roadmap-audit-2026-12-27.md#branch-verification).

Post-refactor reconciliation · 2026-11-25 · repository baseline `493f21e`. [Round-two verification](../round-2-verification.md)

Original cross-document reconciliation dated 2026-11-19. Historical evidence reference `/Users/kstroevsky/Documents/Codex/2026-11-18/outputs/groceries-cross-document-check/cross-check-report.md` (original workstation).

Status · post-refactor architecture revision for review. The [feature matrix](groceries-app-feature-status-matrix.md) governs product scope and decisions. The [development plan](groceries-app-plan.md) governs delivery and research. The [overview](own-app-architecture-review.md) summarizes the design. This document records the current implementation and preserves the target contracts for the first household release.

The product is our own app in the Grocehouse repository. Preserve reusable contracts and tests from comparator work. Database migration, infrastructure products, model choice, license, budget and unresolved interaction defaults require the documented research or product decision.

## 1. System shape

### Current runtime

```mermaid
flowchart LR
    UI[Expo React Native Android client] --> SQL[(Expo SQLite sessions, cache and outbox)]
    UI --> OCRLOCAL[Bundled Android ML Kit]
    UI --> FAST[Fastify routes on Node or Worker]
    FAST --> ACCESS[Household membership checks]
    ACCESS --> COMMAND[Reviewed commands and read models]
    COMMAND --> DATA[(PostgreSQL or local PGlite)]
    COMMAND --> MEDIA[(Local retained media or Worker R2)]
    COMMAND --> OCR[Node macOS Vision or configured inference]
    COMMAND --> QUEUE[Worker queue for configured receipt extraction]
    COMMAND --> CATALOG[Catalog and public-price adapters]
```

The API composes registered feature routes under `createApiApp`. The mobile app composes feature workflows and AppState under `App.tsx`. Shared runtime request schemas live in `packages/contracts`. Mobile wire response types are maintained manually, so verify contract changes at the real producer and consumer boundary. Use the dependency guard on changes to shared boundaries. [Runtime owners](../../README.md#runtime-ownership) · [API and sync](../API_AND_SYNC.md)

The Node API uses Apple Vision as its primary extractor on macOS and can use configured remote inference as a fallback. Linux and Windows use configured remote inference as the primary extractor, and automatic extraction stays disabled when no provider is configured. The shared configuration requires an HTTP or HTTPS endpoint and provider/parser identity. Remote requests default to 30 seconds and are capped at 300 seconds. Responses are limited to 1 MiB and validated against the shared receipt-draft contract. Durable extraction attempts retain each provider, model and parser version, while interrupted claims become recoverable after 360 seconds. See the [receipt inference environment settings](../../README.md#environment-configuration).

The [Worker entry](../../apps/api/src/workerEntry.ts) builds the Fastify router once, with a request-scoped PostgreSQL client. The [Worker dependencies](../../apps/api/src/cloudflareWorker.ts) require bearer sessions, use separate R2 bindings for retained media and staged transfers, and queue configured receipt extraction. Android can submit v20 observations when explicitly enabled. Package-panel review uses separate local interpretation. See the [API guide](../API_AND_SYNC.md) for client flags and replay compatibility.

### Target household system

The diagram below describes the intended household deployment. Cloudflare Worker is the product target. On-phone OCR, independent inference/job execution, the general multi-view pipeline, full statistics and optional Grocy integration still have their own evidence and delivery gates.

```mermaid
flowchart LR
    H[Household members] --> M[Expo / React Native app]
    M --> L[(SQLite drafts, cache, durable outbox)]
    M -->|when quality is sufficient| O[On-phone OCR adapter]
    M --> A[Cloudflare Worker API target]
    A --> AUTH[Household access and command services]
    AUTH --> D[(Authoritative relational ledger)]
    AUTH --> E[(Original sources and media)]
    AUTH --> J[Durable intake and job dispatcher]
    J --> X[Receipt and multi-image inference adapters]
    X --> V[vLLM model endpoint]
    J --> C[Catalog and web search adapters]
    C --> K[Keenable candidate / OFF / USDA / Open Prices]
    X --> P[Candidates with source evidence]
    C --> P
    O -->|usable output| P
    O -->|unusable output and paid fallback permitted| J
    P --> R[Durable human review]
    R --> AUTH
    D --> S[Pantry, active dishes and statistics projections]
    S --> M
    D --> I[Optional downstream integration outbox]
    I --> G[Grocy if selected]
```

**Core rule:** OCR, AI, barcode/catalog search, and external integrations may suggest information, but **only our authoritative transaction layer changes purchase/stock state**.

## 2. Receipt / package-photo workflow

The current single-image flow retains the accepted upload and stable intake identity, records extraction attempts, and commits selected review lines once. The default macOS parser still rejects certain missing-total or unreconciled inputs. Durable retained intake and retry therefore cover more cases than the current parser can deliver to usable partial review. Grouped recovery supports persisted photos and editable evidence assignments, while automatic proposals require an explicitly configured detector. The diagram gives the target flow for local-first OCR, targeted retries, fragments and recovery.

```mermaid
flowchart TD
    A[Receipt photo / gallery / manual recovery] --> B[Durable intake and original source]
    B --> C[Logical receipt, fragments and import identity]
    C --> D[Local-first extraction and field observations]
    D --> E[Normalize without inventing unknown facts]
    E --> F[Confirmed shop history then local candidates]
    F --> G[Model / exact barcode / catalog / web evidence as needed]
    G --> R[Review identity, quantities and money]
    R -->|reject specific lines| RETRY[Targeted new attempt]
    RETRY --> R2[Review retried proposals]
    R2 -->|still rejected| PHOTO[Grouped package photo or manual details]
    PHOTO --> PAIR[Editable proposed line assignments]
    PAIR --> R
    R2 -->|accept| R
    R -->|approve verified subset| T[Atomic idempotent subset command]
    R -->|unresolved| PEND[Durable pending lines]
    PEND --> R
    T --> PUR[Create or extend the same purchase]
    T --> EFFECT[Paid-price records, lots and movements]
    T --> LEARN[Add or increment confirmed shop-name associations once]
    T --> REMAIN[Subset outcome and pending receipt state]
```

### Matching principle

- A repeat retailer abbreviation can preselect a previously confirmed identity only when scope and package evidence remain compatible. Current code normalizes some branch names to a retailer key. Keep the actual source shop when available and test cross-branch collisions before broadening alias behavior. [Current alias rules](../../apps/api/src/products/productAliases.ts)
- Rejection is also memory: a bad suggestion should not immediately reappear.
- Similar brand/variant/size evidence stays reviewable rather than being silently forced.
- Package/group photos support human-reviewed receipt recovery. General multi-view fridge stocktake uses its own reconciliation session, and photographed objects enter stock only through a confirmed command.

## 3. Authoritative data model

This is the target conceptual model. Read deployed table names, constraints and migration order from [server migrations](../../apps/api/db/migrations). The current schema represents intake, extraction attempts, review state, confirmed purchase lines, lots/movements, freshness, recipes, preparations and shopping intent. General fragment lineage, cross-attempt field histories, and full photo/meal allocation and export behavior must be verified against the corresponding target contracts. The diagram describes relationships and invariants across those scopes.

```mermaid
erDiagram
    HOUSEHOLD ||--o{ HOUSEHOLD_MEMBERSHIP : includes
    HOUSEHOLD ||--o{ LOGICAL_RECEIPT : owns
    SOURCE_ASSET ||--o{ RECEIPT_FRAGMENT : provides
    LOGICAL_RECEIPT ||--o{ RECEIPT_FRAGMENT : has
    EXTRACTION_ATTEMPT ||--|{ ATTEMPT_INPUT : consumes
    SOURCE_ASSET ||--o{ ATTEMPT_INPUT : included_as
    RECEIPT_FRAGMENT o|--o{ ATTEMPT_INPUT : focuses
    EXTRACTION_ATTEMPT ||--o{ FIELD_OBSERVATION : proposes
    LOGICAL_RECEIPT ||--|| RECEIPT_DRAFT : reviewed_as
    LOGICAL_RECEIPT ||--o| RECEIPT_IMPORT_IDENTITY : identifies
    RECEIPT_DRAFT ||--o{ INTEGRITY_CHECK : evaluates
    RECEIPT_DRAFT ||--o{ RECEIPT_LINE_CANDIDATE : contains
    RECEIPT_LINE_CANDIDATE ||--o{ REVIEW_EDIT : revised_by
    RECEIPT_DRAFT ||--o| PURCHASE : confirms_to
    PURCHASE ||--o{ PURCHASE_LINE : contains
    PURCHASE ||--o{ CONFIRMATION_BATCH : completed_by
    CONFIRMATION_BATCH ||--o{ CONFIRMED_LINE_EFFECT : applies
    PURCHASE_LINE ||--|| CONFIRMED_LINE_EFFECT : materialized_by
    RECEIPT_LINE_CANDIDATE ||--o{ FIELD_OBSERVATION : supported_by
    RECEIPT_LINE_CANDIDATE ||--o| CONFIRMED_LINE_EFFECT : booked_once
    PRODUCT o|--o{ PURCHASE_LINE : identifies
    PURCHASE_LINE o|--o| STOCK_LOT : purchase_origin
    PURCHASE_LINE ||--o| PAID_PRICE_OBSERVATION : records
    PRODUCT ||--o{ PRODUCT_ALIAS : learned_as
    PRODUCT ||--o{ REJECTION_MEMORY : rejects
    PRODUCT ||--o{ ENRICHMENT_FIELD : described_by
    PRODUCT ||--o{ PUBLIC_PRICE_OBSERVATION : compared_with
    STOCK_LOT ||--o{ STOCK_MOVEMENT : changes_by
    STOCK_LOT ||--o{ LOT_EVIDENCE : described_by
    PREPARATION ||--o{ INGREDIENT_ALLOCATION : consumes
    STOCK_LOT ||--o{ INGREDIENT_ALLOCATION : supplies
    PREPARATION ||--|| PREPARED_BATCH : creates
    PREPARED_BATCH o|--|| STOCK_LOT : prepared_origin
    MANUAL_STOCK_ORIGIN o|--o{ STOCK_LOT : observed_origin
    RECIPE o|--o{ PREPARATION : used_by
    PREPARED_BATCH ||--o{ MEAL : eaten_as
    MEAL ||--o{ MEAL_ASSIGNMENT : attributed_by
    HOUSEHOLD_MEMBERSHIP ||--o{ MEAL_ASSIGNMENT : receives
    STOCK_LOT ||--o{ DISCARD_EVENT : discarded_as

    RECEIPT_DRAFT {
        string id
        int review_revision
        string status
    }
    RECEIPT_FRAGMENT {
        string source_id
        int page_or_fragment_index
        string source_hash
        string overlap_evidence
    }
    EXTRACTION_ATTEMPT {
        string provider
        string model_or_parser_version
        string strategy
        string status
    }
    INTEGRITY_CHECK {
        string rule
        string result
        string evidence
    }
    PURCHASE_LINE {
        string raw_text
        int paid_minor
        string price_basis
        string source_line_id
    }
    STOCK_LOT {
        string product_id
        string origin_kind
        string origin_id
        string purchase_line_id_nullable
        number acquired
        number remaining
        string normalized_unit
        string opened_at
        string printed_expiry
        string effective_expiry
    }
    STOCK_MOVEMENT {
        string operation_id
        string kind
        number quantity
        string reverses_movement_id
    }
```

Important separation:

- **Product** = reusable identity/metadata.
- **Purchase line** = immutable evidence of what this receipt said and what was paid.
- **Stock lot** = remaining quantity with one explicit purchase, prepared-batch, or manual/stocktake origin. Purchase-line linkage is optional for non-purchase origins. Pantry reads include every valid positive lot origin.
- **Movement** = every change to that lot: purchase, consume, discard, correction, transfer, prepared-food input/output, reversal.
- **Paid-price observation** belongs to the concrete purchase line/basis. Preserve one original paid-price record per purchase line, with explicit correction history and separately modeled public-price observations; converting 1 kg to 1000 g must not multiply a package price by 1000.
- **Receipt import identity** represents the real fiscal/retailer transaction and is separate from the idempotency key used to confirm one draft. Prefer TSE/fiscal transaction identifiers when available, then retailer/store/register/receipt evidence plus content fingerprints.
- **Logical receipt and fragments** are separate objects. One real receipt may be captured as overlapping images, several screenshots, pages, a PDF, pasted order text and a later digital representation. One source image may also contain several side-by-side receipts that become separate logical receipts. Fragment identity, ordering, split/merge evidence and duplicate-fragment suppression stay inspectable.
- **Extraction attempts** are durable. Provider/model/parser version, ordered input-source/fragment manifest, strategy, output and per-field origin are retained. An attempt may consume several images or fragments. Each input keeps the original asset, ordering, evidence version, and optional fragment/crop reference. The diagram’s SOURCE_ASSET concept covers existing receipt sources and package, label, or fridge photos while preserving source identities and compatibility. A fallback attempt may fill missing fields but cannot erase which attempt produced a value or bypass a coherence conflict. A user-triggered re-recognition creates another attempt and preserves the earlier result.
- **Integrity checks** use `pass`, `fail`, or `insufficient_evidence`. Arithmetic reconciliation can route review but cannot prove that OCR found every line.
- **Receipt source evidence** keeps file hash, source page/region and stable source-line identity so a review row and every reversible edit can point back to the exact original evidence. Review targets never rely on list indexes.
- **Lot evidence** keeps the raw GS1 symbol, recognized AI fields, unknown/unparsed segments, parser/version provenance, printed expiry, batch/lot/serial fields, opened-state events and later freshness reassessments. Effective expiry is derived and must not overwrite the printed date.
- **Price/trend projections** stay auditable back to the concrete receipt line, receipt and price basis that produced each observation. Currency and market context remain part of the observation. Receipt-printed secondary amounts and exchange rates are preserved as source evidence with a rate source. External FX normalization is a separate derived observation with its own conversion source and conversion time.

## 4. Inventory, stocktake, and cooking

```mermaid
flowchart LR
    P[Approved purchase / manual observation] --> L[Stock lots with explicit origin]
    L --> A[Use some / use all]
    L --> B[Discard]
    L --> C[Move location when shipped]
    L --> D[Reviewed stocktake correction]
    L --> O[Open package when shipped]
    A --> M[Movement ledger]
    B --> M
    C --> M
    D --> M
    O --> M
    L --> R[Saved recipe or manual dish preview]
    R -->|human approval and atomic cook| IN[Actual ingredient allocations and deductions]
    IN --> OUT[Prepared batch and active dish lot]
    OUT --> EAT[Optional dated meal and member assignment]
    EAT --> REM[Remaining active dish]
    EAT --> M
    REM --> EAT
    OUT --> CLOSE[Close dish and discard remaining food]
    CLOSE --> M
    OUT --> FREEZE[Move remaining dish to freezer]
    M --> UNDO[Logical reversal / explicit conflict]
```

The cooking transaction deducts actual ingredient lots and creates the preparation, recipe reference, nutrition/cost evidence snapshot, and active prepared-food lot **atomically**. A failed output rolls back the cooking effects. Recording optional eating creates a dated meal and consumes the prepared lot once. Closing records remaining food as discard. The current cooking flow also supports reviewed substitutions, serving scaling, and moving an active prepared remainder from fridge storage to the freezer. Recursive recipes, thaw/shelf-life handling, and advanced yield accounting retain later delivery scope.

The server already persists versioned recipes, previews ingredient availability, cooks into a prepared lot and records eating and closure. The current eating request accepts a positive quantity in a supported unit, expected remaining quantity, an optional timestamp and an optional member ID per meal. Omitted member ID assigns the recorded meal to the acting member. Prototype the explicit percentage reference and assignment UI before changing the wire contract. Household and personal statistics must derive from the recorded meal and never count its preparation movements as eating. [Preparation requests](../../packages/contracts/src/preparations.ts) · [Preparation routes](../../apps/api/src/routes/preparations/preparationRoutes.ts)

Stocktake should be a durable two-stage workflow. A scoped audit session snapshots expected stock, records counted/skipped/unseen observations without changing inventory, and only an explicit apply step writes correction movements. Destructive actions may carry expected-amount or revision preconditions so stale screens cannot discard or change a lot that has changed meanwhile.

Opened state is an explicit lot event. Effective expiry can combine the preserved printed expiry with product-specific opened shelf-life evidence. Lot selection may prefer opened and earlier-expiring lots while always allowing an explicit user override.

Extend the durable, location-scoped stocktake with fridge photos. Package photos for an unresolved receipt stay in that receipt's review and supply evidence such as identity and package size. The user still approves the receipt line before it changes stock. The current implementation already retains stocktake observations and can analyze them through the vLLM provider without applying stock changes. A 28 November 2026 Mi A3 overview/package run matched the visibly present PHILADELPHIA item while leaving its quantity unknown, emitted no barcode without barcode-view evidence, and left durable pantry/history state unchanged. Compatible repeated presence proposals with unknown quantity are reconciled into one proposal with merged evidence. Numeric proposals that the provider explicitly marks as the same overlapping physical product group are also reconciled by taking the maximum per-view quantity and merging evidence before public review. Numeric sightings without explicit compatible overlap evidence and conflicting sightings remain separate for review. Unresolved same-item/unit numeric groups receive a deterministic perspective follow-up unless the provider already requested that view. The remaining work broadens overlap evidence and quantity generalization across multi-view sessions before proposing corrections. Treat seeing a package and knowing how much it contains as separate observations. An image of an opened package may establish its presence while leaving the amount unobserved. Keep the existing lot quantity until review establishes a correction. Only tracked items in scanned locations may become missing. Missing defaults to **keep**, and one explicit apply step writes any resulting stock changes.

### Derived recipe, shopping, and nutrition layer

Stock-aware suggestions, recipe saving, actual ingredient use, assigned meal statistics, serving scaling, and reviewed substitutions belong to the current cooking release. The graph below also retains later sub-recipe and shopping capabilities, whose delivery follows the development plan. Their presence here defines reusable interfaces and preserved requirements.

```mermaid
flowchart LR
    R[Recipe / sub-recipe] --> Q[Scaled ingredient requirements]
    SUB[Substitution graph] --> Q
    CONV[Food/product conversion graph] --> Q
    S[Current usable stock] --> NEED[Derived shopping need]
    Q --> NEED
    NEED --> LIST[Shopping intent]
    Q --> N[Nutrition aggregation]
    L[Actual lots used] --> N
    Y[Cooked output weight / yield] --> N
```

- Conversion results are `exact`, `estimated`, or `incomplete` with provenance. Persist the chosen edge/path so a multi-step conversion can be explained and recalculated. Cross-dimension conversions require food/product-specific evidence.
- Food/product records may keep a recipe/consumption preferred unit separately from a preferred shopping unit.
- Recipe requirements are derived recursively through sub-recipes and substitutions, then stock is subtracted at action time. Substitution can reference a structured substitute food/product, a free-text note, or both.
- Shopping aggregation merges only compatible quantities while retaining every contributing recipe/reference/scale so a derived row can be explained and recomputed.
- Shopping intent records origin. An explicit user request survives automatic cleanup. Derived rows from recipe/minimum-stock rules may be recomputed or pruned when their evidence changes.
- A depletion action or missing recipe ingredient may create a shopping-list action while retaining its originating movement, recipe or explicit user action. The user can turn that suggestion into durable shopping intent without losing its provenance.
- Availability rules evaluate date type, source, certainty, and explicit household assessments. Estimated or uncertain expiry remains visible as uncertain evidence and prompts reassessment while useful partial predictions continue. Exact eligibility and trace-quantity thresholds remain design choices. Confirmed unusable or discarded stock is excluded under the selected rule; date passage alone does not erase stock. Incompatible or unknown units retain incomplete coverage.
- Current inventory and recipe matching cover edible products. Preserve non-food receipt lines as accounting evidence for the whole purchase. Product eligibility and accounting roles remain explicit so retained evidence can support later analysis.
- Nutrition keeps field-level unknowns and basis. Prepared-food nutrition can use actual ingredient lots and cooked-output weight. Missing conversions or nutrient fields produce an explicitly incomplete total.
- Later history-driven suggestions should remain explainable through recency/frequency/co-purchase evidence rather than an opaque recommendation score.

## 5. Provider and integration boundaries

```mermaid
flowchart TB
    CORE[Application services and domain commands]
    CORE --> OCR[Receipt OCR adapter]
    CORE --> PHOTO[Multi-image and label recognition adapters]
    CORE --> SEARCH[Search and page-fact extraction adapter]
    CORE --> OFF[Open Food Facts]
    CORE --> OP[Open Prices]
    CORE --> USDA[USDA / generic-food source]
    CORE --> OUT[Optional integration outbox]
    OUT --> GROCY[External Grocy if selected]
    OCR --> E[Candidates and field provenance]
    PHOTO --> E
    SEARCH --> K[Keenable candidate]
    SEARCH --> E
    OFF --> E
    USDA --> E
    OP --> PUBLIC[Separate public-price observations]
    E --> REVIEW[Human review and enrichment evidence]
    REVIEW --> CORE
```

Provider-specific data keeps provenance and last-checked time. The receipt remains authoritative for what **we actually paid**.

External processing consent is an inherited handling policy. Provider-specific defaults and consent UX remain open. Consent decisions are durable domain evidence. Each consent record keeps purpose, provider or provider class, data scope, policy/text version, subject account or device, grant time and revocation time. Revocation blocks future provider sends for that scope. External AI results remain reviewable proposals and cannot directly create authoritative stock movements.

### Offline state and portability boundary

- Offline reads and offline writes have separate persistence contracts. A derived per-user read cache may paint immediately and refresh in the background, but late cache hydration cannot overwrite fresher network/server state. The cache is disposable and never becomes ledger authority.
- Mobile SQLite persists supported write intents, payload hashes, original event times, pending/sending/failed transitions and attempts, scoped by household and member. The replay path distinguishes retryable failures and permanent conflicts, and retains failed rows for explicit recovery. Retryable failures persist bounded exponential retry scheduling; explicit targeted replay respects the documented retry policy. Remaining work includes runtime account switching and additional offline operations with verified semantics. Operations do not disappear because they became old. [Current operation matrix](../API_AND_SYNC.md#current-durable-mobile-mutation-policies)
- Export/share formats are versioned. Compressed imports are size-bounded before decode where applicable.
- Spreadsheet-oriented exports escape formula-like source text before writing CSV or XLSX cells. Exporting untrusted receipt/product text must not create executable spreadsheet formulas.
- Import validates and decodes all required artifacts before authoritative writes begin. Format/data-version migrations run deterministically during decode or in an idempotent repair step.
- Dependent restore writes run under a consistent lock/transaction boundary so a partially invalid archive cannot leave a half-restored household state.
- Older optional files may be omitted when compatibility rules define a safe default. Newer unsupported required semantics produce a clear review/error path.
- A maintenance verifier can re-check evidence hashes, referential integrity and derived monetary/unit arithmetic against preserved sources. Verification reports discrepancies for review and never silently rewrites source evidence.

## 6. Current implementation vs next work

### Before the refactor

The list below retains the pre-refactor implementation baseline. The next section records the merged implementation and remaining work.

- Expo/React Native mobile shell, local receipt-session resume state and a SQLite outbox skeleton. A `pantry_cache` table exists, while cache hydration/refresh precedence is not wired yet.
- API + database migrations for drafts, purchases, purchase lines, products, lots, movements, aliases, rejection memory, enrichment, public prices, matching telemetry.
- Receipt review and idempotent purchase confirmation.
- Quantity normalization and explicit price basis.
- Use/discard + undo foundations.
- Retailer-scoped history/alias matching.
- Exact barcode lookup including UPC-E expansion.
- Open Food Facts, Open Prices, and USDA enrichment paths.
- Matching telemetry and deterministic held-out scoring harness.

### Next implementation blocks

**Current baseline.** The prerequisite reviewed-write and transaction fixes are complete. The following map ties shipped slices to their owners and names the next contract gap. The earlier implementation blocks below remain the backlog for unfinished portions and regression detail. [Delivery and evidence gates](groceries-app-plan.md#current-delivery-and-evidence-gates)

| Area | Shipped boundary | Remaining gap |
|---|---|---|
| Review and receipt effects | Receipt services own intake, attempts, guarded review and subset confirmation. Operation identity, revisions and selected lines protect the write. Later approvals extend one purchase and committed replay returns the stored outcome. | Incomplete receipt behavior through normal OCR, multi-fragment lineage, targeted model retry and real field-quality baseline. |
| Household access | The Fastify pre-handler resolves bearer household sessions to server-derived household/member identity. Session issuance stores only token hashes and supports expiry/revocation. Mobile accepts operator-issued sessions and one-time invitations. It validates sessions with the API, uses platform secure storage and sends bearer credentials on protected requests. The designated owner can invite and remove members. Departures preserve attribution. The 27 November Mi A3 release runs cover native connect, secure restart restoration, logout, server revocation, rejected credential reuse, two independently issued same-member sessions sharing writes, foreign-household isolation, and authenticated receipt retry after accepted-response loss. Release mobile code rejects configured non-loopback HTTP, Android release builds deny cleartext by default, and the isolated QA cleartext escape hatch requires a separate application ID suffix. Trusted-network startup and the loopback legacy fallback remain available for bounded development. | Deploy the independent Worker HTTPS endpoint, durable retained/processing media, and the accepted upload → restart/retry → reviewed commit path against that environment. |
| Mobile/offline | Feature runtimes bind app state, scoped SQLite, household cache, and ordered replay. Sync uses revisions and changed snapshots. Queued writes retain stable identities and recover at explicit failure barriers. | Additional offline workflows, actual household conflicts and account transitions where implemented. Persisted retry scheduling is implemented. |
| Inventory and preparation | Kitchen supports lot actions, freshness and manual stocktake. Mobile exposes saved recipes, reviewed cooking, explicit prior-use linking, prepared dishes, member-attributed meals, Statistics and Shopping backed by server operations. | Validate multi-view fridge reconciliation and the end-to-end cooking, meal, statistics and shopping workflows with both household members. |
| Media and portability | Retained uploads use an API-owned, shared content-addressed root. Bounded logical backup and paired database/media recovery have separate paths. V7 embeds retained receipt, recovery and stocktake-observation bytes and supported member-scoped pending operations, including receipt intake and recovery-photo uploads. V6 added reviewed finds and proposal bindings. V7 adds departed member IDs. The Fastify API stages household-bound 512 KiB chunks, validates the complete archive before import, resumes after process restart, expires staging after 24 hours, and caps one archive at 128 MiB. The mobile transfer screen exports and imports these archives, retains the selected import under app-owned documents, and persists the household/member-scoped resume attempt in SQLite. Mi A3 separate-install rehearsals proved retained-media restoration, restart/resume, duplicate-import idempotency, conflict recovery, pending stock and recovery-photo replay, and a controlled incomplete-receipt transfer through reviewed confirmation. | Verify restored finds and proposal bindings on the target installation. Cover remaining source formats, accumulated-history size and memory, migration UX, hosted storage and household acceptance. |
| Operations | Pinned server migrations, migration-aware readiness, dependency checks and PostgreSQL/recovery checks are configured. Android debug/release and emulator workflow evidence is recorded. | Intended independent runtime and live provider proof, physical evidence, and native checks for each supported release platform. |

[Round-two evidence](../round-2-verification.md#review-disposition) · [Architecture conventions](../ARCHITECTURE.md)

The development plan supplies current ordering. These earlier blocks preserve requirement detail. Household identity, independent deployment, offline safety, and statistics now start earlier; basic cooking precedes advanced recipe/shopping extensions.

1. **Receipt identity and evidence hardening:** fiscal/retailer import identity and duplicate-review semantics.
2. **Receipt lineage and extraction provenance:** source ↔ logical-receipt split/merge, fragments/pages/regions, duplicate-fragment suppression, durable extraction attempts, user-triggered re-recognition, adaptive fallback attempts, tri-state integrity checks and development-calibrated review routing.
3. **Stable review history:** stable source-line targets, exact region links, bounded reversible review edits and structured correction/error taxonomy for retailer/provider/attempt analysis.
4. **Lot evidence:** raw GS1 symbol plus recognized/unknown AI evidence, explicit scan-resolution/mutation-readiness state, opened-lot events and derived effective expiry.
5. **Quick stocktake:** retain the implemented durable read-only audit and explicit correction movements with stale-action preconditions. Extend it with the reviewed photo-reconciliation workflow below.
6. **Multi-product photo reconciliation:** durable location-scoped session, overlap-aware merge, explicit missing decisions and review-before-apply.
7. **Offline state completion:** retain freshness precedence, payload identity, ordered replay, retry/recovery and conflict preconditions on supported mutations. Preserve the implemented persisted retry scheduling and validate more offline operations only where the quality and replay semantics are established.
8. **Conversion + recipe foundation:** food/product-specific conversion graph with path provenance, preferred shopping unit, substitutions, sub-recipes and provenance-preserving derived shopping requirements.
9. **Dish / leftover ledger:** atomic ingredient deductions + prepared-food lot, portions, freezing, eating, nutrition/yield, undo/conflicts.
10. **Explainable history suggestions:** frequency/recency/co-purchase evidence after shopping history is trustworthy.
11. **Backup/import and verification:** versioned formats, bounded decode, validate-all-before-write, migration/repair semantics, safe spreadsheet export and evidence/arithmetic verification.
12. **Household foundations and later extensions:** household/multi-device synchronization and initial statistics support the first release. Three-way shopping-list merge, consent/default design, notification payload policy, and currency-aware price-integrity analytics follow the features that use them.

Separate real-world evidence gates remain open: the 25–40 receipt held-out corpus and broader optical live-camera barcode robustness beyond the recorded controlled scan. They should not block implementation of the next modules.

## 7. Design lessons retained from comparator testing

- **Garde-manger:** capture/job/review ideas are useful; direct vision→stock and its old stock model are not authoritative for us.
- **Receipt Radar:** keep per-line retry state; reject global raw-name-only mappings.
- **Receipt Radar, second pass:** later compare verified same-product/same-store effective prices to prior compatible observations to distinguish a real discount from a weak promotion. Keep discount evidence separate from the derived verdict.
- **PantryRaider:** keep durable pending review, persistent read-only audits, stale-action preconditions and history-derived waste analytics; reject attaching price later to "newest lot", losing failed rows after partial success, and overwriting printed expiry during a freshness reassessment.
- **CookBook:** keep German normalization/ranking and retailer scoping; reject dimensionless pack-size matching and price deduplication that loses observations.
- **EverShelf:** keep one-item-at-a-time stocktake/correction UX; make the movement durable before marking an item answered. Distinguish deliberate shopping intent from automatic restock and evaluate usable family stock with compatible units, expiry and meaningful thresholds.
- **PantryAI:** keep durable jobs/backoff/parser registry; reject auto-commit and non-atomic confirmation/status changes.
- **Penny:** keep exact source-region linking and bounded review undo/redo. Review must also survive refresh/restart.
- **Grocy / Grocy Android:** useful behavior and fast transaction UX reference; optional downstream integration only, not a second source of truth. Preserve explicit opened state/date as a lot event rather than flattening it into availability.
- **receiptparser + doc-ai-receipts:** keep adaptive second attempts and tri-state validation, while retaining attempt/field provenance and checking cross-attempt coherence. Calibrate preselection and review-routing thresholds using development data and evaluate wrong or unscorable suggestions, coverage, review rate, and errors caught on held-out evidence. Human approval remains required.
- **Spesa:** keep logical receipt/fragments, overlap evidence and duplicate-fragment suppression for long/multi-photo receipts.
- **Receipt Intelligence Pipeline:** keep the correction-loop idea and structured correction/error telemetry. The current app already measures review duration, so add field/error/provider/retailer breakdowns. Reject index-based durable review targets and synthetic “retraining” as evidence for learning.
- **Barcode Buddy:** keep GS1 AI parsing ideas and its action-required state for identified barcodes that still need weight/quantity input. Preserve raw/unknown AI data that its normal processing path discards.
- **KitchenOwl:** keep durable queued operations and explainable history associations; reject arbitrary replay expiry. Our app now implements durable replay and explicit recovery for supported commands. Additional offline paths and scheduling retain their planned scope.
- **Tandoor:** keep graph/BFS conversion and separate preferred shopping unit.
- **Mealie:** keep recursive sub-recipes, compatible-unit shopping merge, recipe-reference provenance and structured/free-text substitutions.
- **ThatFridge:** keep location-scoped multi-photo reconciliation, overlap-aware quantity merge and missing-defaults-to-keep. Also keep its saved-data-first read-cache rule where stale hydration cannot overwrite fresher network data.
- **OpenNutriTracker:** keep versioned payload/import formats, bounded decompression, validate-before-write imports and explicit data-version repair semantics.
- **PriceWitness:** keep auditable observation history, unit-conflict/shrinkflation checks, evidence re-verification and spreadsheet-formula-safe export. Its fresh 54-test run passes, although Python 3.14 reports resource warnings for unclosed SQLite connections.
- **eBon Reader:** keep fiscal duplicate identity and German retailer parser fixtures. Fresh parser tests pass 69/69. Treat its full backend dependency stack as version-sensitive because SQLModel 0.0.22 with current Pydantic fails model collection.
- **Bonlo:** keep one-image-to-many-receipts splitting, explicit re-recognition as another extraction attempt, arithmetic-driven review, deposits separated from spending, and foreign-currency receipts isolated from normal price baselines.
- **The Pantry:** keep many-screenshots-to-one-order ingestion and the separation between inventory items and recipe-eligible ingredients.
- **Pastro + Pantry:** keep quick depletion/consumption paths that can feed shopping, cost and nutrition projections while retaining event provenance. Estimated shelf life remains explicitly marked as estimated evidence.
- **Bonloo:** keep purpose-scoped, versioned consent records and a local/manual route when external AI consent is absent. External AI output remains a proposal until reviewed.

## 8. Things to correct / decide

**Decision update · 2026-11-18.** Answered questions are recorded below with the remaining design and product choices.

The first users are the user and his wife with equal editing rights and transparent household and personal data, followed by friends and a possible wider audience. Initially develop as open source. Preserve original sources indefinitely by default and support full-history export/transfer. Assistance is configurable. Missing data triggers information requests and useful partial results with uncertainty. Costs are unknown and must be measured.

- Receipt subset approval, independent Worker hosting, general fridge stocktake, active dishes, optional dated meals, assignment to members, and both household and personal statistics are confirmed.
- Product-family relationships support exact products and generic cooking ingredients. Their physical database representation remains a design choice.
- Lot-level expiry evidence is retained. Exact field placement and derivation for printed, catalog, estimated, opened, or reassessed dates remain design work. Estimates must retain their basis.
- Grocy shipment is open. The architecture supports an optional downstream adapter and preserves the behavior tests independently.
- Kitchen/Cook navigation, fraction and finish denominators, default lot ordering, and meal-allocation interactions need prototypes and household feedback.
- Verify the configured Hyperdrive, Queues and R2 implementation on hosted infrastructure. Select the PostgreSQL origin, inference host, provider policy and any wider offline scope separately. Keenable provides unverified references only.
- Determine operating budgets and behavior at a limit after measurement. License, broader distribution, later intake/platform features, notification defaults and provider-specific policy UX remain open.
- Cross-household learning, granular member rights, advanced meal planning, retailer promotions, and advanced recipe features retain their later scope and unresolved timing.
- Current physical work uses Mi A3 and keeps the S22 Ultra untouched. Confirm the wife's intended device/platform before acceptance. Record actual second-device coverage without assuming a handset.

## 9. Modules and application contracts

These are proposed internal responsibilities for the confirmed outcomes. The modules can share one deployment and database. Their interfaces should allow later reuse without requiring separate services for every module.

For shared or untrusted deployment, household membership is derived from authenticated sessions at the server boundary. The current mobile session bootstrap validates an operator-issued token before mounting household state, keeps the bearer credential in platform secure storage, scopes the existing SQLite/cache/outbox runtime to the server-derived household/member identity, and drains the old lifecycle before logout clears credentials. Exercise missing, invalid, expired and revoked sessions, isolation on media/job/export and mutation routes, equal member actions, and released HTTPS/cleartext policy before enabling shared access. [Current access configuration](../../README.md#environment-configuration) · [Deployment gate](../round-2-refactor.md)

| Module | Owns and produces | Authority and reuse |
|---|---|---|
| Household and access | Member identities, membership, equal rights, shared visibility, access context | Every read, command, job, media fetch, sync, and export validates household scope. Personal statistics are member projections within the transparent household. |
| Intake and evidence | Original media, content hashes, receipt-to-fragment links, shop metadata, retention and lifecycle | Originals remain evidence. Supports receipts, label/package photos, and fridge perspectives with purpose-specific sessions. Later PDF/share/voice/email channels use the same evidence boundary. |
| Recognition and job orchestration | Durable attempts, provider/model/parser versions, raw observations, derived candidates, progress and recovery | On-phone OCR and inference endpoints return proposals. Persist intake before processing, reuse usable observations, retry only relevant work, and prevent late results from replacing edits. |
| Product identity and learning | Exact product, generic/family relationships, package evidence, shop-scoped labels, rejection memory and confirmation occurrences | Confirmed new line evidence adds an association or increments its existing count once. Preserve compatibility dimensions and household scope. Future shared learning has separate moderation/provenance. |
| Product enrichment and web facts | Label extraction, exact catalog lookup, search/fetch, field versions, nutritional basis, source URLs and timestamps | Reuse for receipt recovery, pantry details and cooking. Search results need exact-variant validation and fact extraction. Conflicting fields remain reviewable, and generic estimates stay marked. |
| Review and purchase accounting | Stable line targets, review revisions, human-approved subsets, purchase identity, paid prices and signed monetary roles | Applies the transaction contract below. Confirmed paid evidence stays separate from public prices and mutable catalog data. |
| Inventory and photo reconciliation | Lot origins, movements, stocktake sessions, repeated sightings, uncertainty and effective expiry | A durable photo session records location and views. Reconcile shared physical items across perspectives and show unresolved counts. Every resulting correction is explicitly applied. |
| Cooking, recipes and meals | Reusable recipe, actual preparation inputs, active prepared batch, optional dated meals, member assignments and discard | Cooking atomically links ingredient deductions and output. Eating and closing use distinct events and safe retries. Later recipe engines reuse the same evidence and quantity contracts. |
| Projections and assistance | Pantry, active dishes, spending/category charts, food use/waste, nutrition and personal/household statistics | Build rebuildable views from the ledger and evidence versions. Predictions use available facts and estimates with completeness/uncertainty. Configurable assistance requests missing data and proposes action. |
| Offline synchronization and transfer | Household-scoped SQLite cache/outbox, replay outcomes, conflict recovery, full-history archive | Keeps local actions durable, accounts for concurrent edits, and restores compatible records and originals consistently. |
| Provider adapters and diagnostics | OCR, vLLM, catalog/search, storage, queue and optional downstream contracts; quality/cost/error telemetry | Keep provider-specific payloads behind explicit interfaces. Record corrections, waits, calls, cache hits, retries, and storage/inference costs without claiming model training from telemetry alone. |

### Partial receipt confirmation and once-only effects

A logical purchase identity survives separate intake representations and all approvals. Stable source-line and purchase-line identities survive each subset operation. Use a purchase/source-line uniqueness rule and a confirmed-line effect record so approving the same line under a new operation cannot book it twice.

Each command carries household/member context, a durable operation identity, a canonical payload digest, the exact selected line identities, and the review revisions used for those decisions. Replay of a completed authorized command returns its stored outcome. Reusing its identity with a different payload is a conflict. Concurrent first approvals of one draft resolve to one purchase identity. Authoritative validation uses the current transactional state and serializes or rejects conflicting writes.

Within one transaction, create or reuse that purchase, snapshot newly approved purchase lines and price basis, create their lot/movement/paid-price effects, add or increment eligible learned associations, record the outcome and any downstream integration-outbox intent, and advance subset state. Unresolved lines and earlier approved subsets remain durable. A failed new subset rolls back only that subset. The final receipt completes when pending decisions are resolved, not merely when its first subset is saved.

Durable intake and review accept unknown receipt-level and line-level evidence, including unreadable totals, dates, identities, or amounts. Keep originals and review corrections distinct. Verify the fields needed for each selected authoritative line effect while other positions remain pending. Full-receipt balance or a complete enrichment record is not a prerequisite for saving a verified subset. Predictions retain unknown and estimated contributions explicitly. Preserve compatibility for previously confirmed drafts and stored operation outcomes.

The current Apple Vision parser can reject missing or unreconciled totals and unreadable amounts. Current draft contracts and storage require the printed total, purchase timestamp and line amounts. The first subset also writes a purchase with required timestamp and total. Trace the fields through review, integrity checks, duplicate detection and the first purchase write. Keep capture and approval time distinct from purchase time and the booked subtotal distinct from the printed total. Obtain or confirm facts required for the selected effect before booking. Keep other missing header facts unresolved on the purchase without storing zero totals or inferred timestamps as source facts. Start with one image and keep unresolved evidence separate from booked facts. In the target flow, a reviewed subset can add stock when its own required facts are known. Final completion still requires receipt-level evidence. [Draft schemas](../../packages/contracts/src/receipts.ts) · [Receipt and purchase storage](../../apps/api/db/migrations/001_initial.sql) · [First purchase write](../../apps/api/src/routes/receipts/receiptConfirmationRoutes.ts) · [Confirmation rules](../../packages/domain/src/receipts/confirmation.ts)

Full receipt reconciliation and partial booking have different completeness. Keep the printed total and raw monetary roles as evidence, report the confirmed subtotal and unresolved residual, and avoid allocating an unknown discount, currency, return, quantity, or tax contribution without evidence or an explicit reviewed rule. Corrections after approval preserve the original snapshot and use attributable adjustments. Derived cost revisions and historical cooking snapshots need explicit version semantics.

### Durable job and provider-dispatch boundary

Persist intake identity, retained source reference, and dispatch intent before acknowledging accepted intake. Use a recoverable dispatcher or transactional outbox so a database commit followed by queue failure cannot strand the source. Job identity, provider-attempt identity, and stock-command identity have separate purposes. Repeated job delivery must reuse or supersede recorded attempt state explicitly and cannot create purchase or stock effects.

Bind each attempt to its input sources and evidence/review versions. Keep observations from earlier attempts and merge evidence into review without overwriting newer user edits. Store provider errors, ambiguous timeouts, retry decisions, and billed usage where available. A technical retry may still incur provider cost, which is measured separately from once-only domain effects. The choice between database jobs, Queues, and Workflows requires the research and failure cases below.

Current intake persists the retained upload and durable attempt/claim state around the request-driven dispatcher. A live claim returns retryable HTTP 503 and reuse of an intake ID with different bytes conflicts with HTTP 409. Evaluate recovery after acceptance and before processing, after retryable timeout, and after a superseded owner's late result. Keep a durable accepted source and make retries resolve the existing intake before resending when the outcome is unknown. [Intake and replay contract](../API_AND_SYNC.md)

### Stock, dish and statistics consistency

Each lot records its origin and evidence. Purchased lots reference the actual purchase line. Manual/stocktake additions carry observed origin and possibly unknown cost. Prepared lots reference a preparation and actual ingredient allocations. The conceptual diagram uses optional origin links for non-purchase lots. Enforce one compatible origin per lot and retain source references rather than making every stock lot require every origin type. Query pantry lots independently of purchase-line existence, and expose missing cost and quantity evidence.

A cooking command consumes actual input lots once and produces one active dish/batch with the used price/nutrition versions and completeness. Previously recorded ingredient use linked to the dish is reconciled once. Optional eating records timestamp, quantity or fraction, reference amount, and member assignment. The interface must make the percentage basis explicit before applying it. Meal assignments allocate the recorded amount and do not add a second consumption. The treatment of unassigned amounts and split-assignment UX remains design work.

The current cook request supports both fresh lot deductions and explicitly selected eligible prior ingredient-use movements by stable identity. The user identifies which prior use belongs to the dish. Similar ingredients or nearby timestamps are insufficient evidence to reuse a movement. The cook transaction validates household ownership, lot compatibility, amount, prior reversal, prior allocation, and chronology, then persists the link with the prepared output and its evidence. Mixed prior and fresh use is accepted on the Mi A3: prior use produces no additional deduction, new use posts once, both inputs are retained on the preparation, restart restores the prepared dish, and exact-operation replay produces no duplicate stock, preparation, linkage, or output effect. Keep failure-before-output, changed-intent, and lost-response cases covered as this path evolves. [Current cook request](../../packages/contracts/src/recipes.ts)

Closing a dish discards its remaining stock. Replaying a meal or closure cannot repeat the effect. A stale offline close cannot discard an amount already eaten by another member. Validate the expected quantity/revision and recover through an explicit conflict. Household totals count each meal once. Personal totals use member assignments. Unrecorded eating remains unknown, and inferred consumption belongs to a separately marked estimated projection. Discard contributes to waste statistics, and ingredient deductions at preparation time do not count again as eaten calories.

Statistics distinguish actual paid spending, ingredient cost allocated to dishes, and recorded eating or waste. Preserve non-food and deposit roles for accounting while keeping food inventory edible-only. Category rules and initial charts are evaluated with the couple. Keep unknown contributions and source versions visible. Estimates and predictions remain derived and never silently rewrite the confirmed ledger.

### Recognition and incomplete-data behavior

Receipt recognition first uses confirmed shop history and local evidence. Usable local proposals go to human review. Paid processing is for local inability to produce usable results, with fallback criteria and costs established by measurement. A rejected proposal triggers targeted reprocessing. Continued rejection offers grouped product photos, editable product-to-line matches, targeted extra viewpoints/labels, or manual text details.

Fridge recognition receives several related views in one durable session and merges observations of shared items before proposing identities or counts. Track photo/crop origin, overlap links, unresolved sightings and the reason for a requested new perspective. Reuse valid results as new views arrive. Missing sightings default to preserving existing stock. Record manual additions/corrections explicitly.

Label processing preserves calories, protein, fat, carbohydrates, ingredients, net quantity, count, and nutritional basis. Exact-product web enrichment uses identity, brand, variant, market, barcode, and package evidence where available. Keep provider/source and field-level uncertainty. If evidence remains incomplete, request more information and return useful partial predictions or statistics with marked uncertainty and recovery options.

### Offline command and change-feed contract

The target contract uses a durable local operation record before sending each supported mutation. Receipt and stock commands already use this pattern; cooking, recipe-to-shopping and prepared-dish actions currently retain unresolved operation identity in memory, so process-death reconciliation remains required for those commands. Preserve the operation identity, payload digest, original event time, entity identifiers/revisions, household scope, retry state, and known server outcome. A UI retry reuses the same operation. Cached data and pending local effects form a visible provisional view; synchronization replaces acknowledged effects without applying them twice.

Server commands validate household access and current preconditions, atomically persist their effects/outcome, and expose committed changes for client refresh. Fetch/replay ordering and change-feed cursor design are implementation choices to prototype. A late cache hydrate cannot overwrite fresher committed or pending local state. Resolve overlapping lot deductions and receipt edits explicitly. Shopping-list merge may use three-way/tombstone semantics when that later feature ships; authoritative stock balances require ledger-aware validation.

Offline capabilities depend on available local evidence and model support. Retain captures, pending review, and operations through restart. Show pending/conflicted/failed states and continue useful read/prediction/manual work. Model or network failure must expose recovery rather than discard user work. Old queued operations remain recoverable. Account or household changes isolate cached records and pending work.

### Portability and retained originals

Keep original media and the stable identities needed for receipt fragments, review/correction history, purchase lines, prices, lots, movements, recipes, preparations, meals and assignments. Retention is indefinite by default. User-requested deletion, cleanup, and storage controls remain design choices. Temporary job payloads and diagnostic logs have a separate lifecycle from original household evidence.

A full-history export includes required originals, provenance, supported pending state, and references. Restore validates format/version, source hashes, required relationships, and quantity/price semantics before publishing a consistent destination state. Recovery must account for archives large enough to include retained media. Fastify writes [V7](../../apps/api/src/household/householdTransferBackup.ts) with retained receipt, recovery and stocktake-observation bytes plus supported member-scoped mobile outbox state. Readers validate V2–V6 archives, including the restrictions on V4 pending media. Older formats cannot supply omitted stocktake decisions or departure records. Filesystem and Worker R2 staging use household-bound 512 KiB chunks. Import sessions survive process restart, reject incomplete or hash-corrupt archives before publication, expire after 24 hours, and cap a staged archive at 128 MiB. The mobile flow writes exports to a user-selected folder and retains selected imports under app-owned documents so SQLite-backed attempt metadata can resume after app restart. A missing or expired server staging session is replaced for the same retained archive. Supported pending rows restore into the destination outbox before the persisted attempt and retained copy are cleared, and a restore failure preserves both for retry. Original operation identities and event times survive transfer. If the corresponding server operation intent was already committed, replay returns that stored result. If it was not committed, the restored operation executes once through the normal outbox path. Pending receipt intake and recovery-photo upload include their retained media bytes. Import validates the media and materializes it in destination-owned storage, rewrites the local URI and canonical payload digest, and restores the original operation identity. Conflicting destination identity is handled explicitly. The 26 November 2026 Mi A3 separate-install rehearsal proved a retained receipt byte round-trip, restart/resume, duplicate-import idempotency, and recovery from an explicit destination identity conflict for the exercised v2/v3-era archive path. Subsequent v3/v4/v5 Mi A3 rehearsals established stocktake-observation restoration, pending stock replay, retained recovery-photo upload replay, and controlled incomplete-receipt review and confirmation after transfer. Complete original-device-format retention, realistic accumulated-history size and memory acceptance, migration design, and independent-runtime staging remain open.

Current logical backup v1 uses a 4 MiB envelope and media descriptors. Payloads over the envelope receive HTTP 413 and guidance for paired recovery. For operational recovery use a matched PostgreSQL or PGlite snapshot and retained-media archive. Quiesce writers for a consistent recovery point and restore to an isolated target. For user transfer, prove original-byte round trips, including uploads with derivatives such as HEIC converted to JPEG. Keep the original and processing artifact identities distinguishable. Publish a verified destination only after validating the supported history, media references, scope and pending intent. [Current backup and recovery runbook](../../README.md#database-and-backups)

## 10. Deployment and unresolved technical decisions

The target is a small independent Cloudflare Worker backend, retaining the current domain and contract boundaries. PostgreSQL is the recorded authoritative data baseline and SQLite is the mobile persistence baseline. A database migration requires compatibility, transaction, existing-data, and restore evidence. Model serving and Worker request/job orchestration have separate adapter boundaries. Choose the inference hardware and host for vLLM through evaluation.

Repeat the locally rehearsed workflow on the intended independent HTTPS deployment. Start from the Fastify wire contract, authenticated identity, and PostgreSQL semantics. Verify that the Worker candidate preserves signed-money and lot outcomes, one receipt under retry, and readable media across restart. Prove the independent OCR/inference runtime explicitly because the default path invokes Swift on macOS. Include missing media, duplicate dispatch, expired or revoked membership, and over-limit behavior. Record a supported fallback and migration/rollback plan if the candidate stalls. Deployment or storage selection remains contingent on that evidence.

Cloudflare Hyperdrive documents access from Workers to existing PostgreSQL databases. Cloudflare Workflows documents durable multi-step execution, and Queues documents delivery that can repeat messages. These establish candidate mechanisms to test. Application operation identity and database constraints still own once-only effects. The local pilot uses Queues. Hosted delivery and quarantine recovery still require verification. [Hyperdrive](https://developers.cloudflare.com/hyperdrive/) · [Workflows](https://developers.cloudflare.com/workflows/) · [Queues delivery guarantees](https://developers.cloudflare.com/queues/reference/delivery-guarantees/)

vLLM documents multi-image inputs, and Keenable documents search interfaces. Benchmark model image limits, quality and cost, plus exact-product search coverage, source extraction and field accuracy, before provider selection. [vLLM multimodal inputs](https://docs.vllm.ai/en/latest/features/multimodal_inputs/) · [Keenable documentation](https://docs.keenable.ai/)

| Decision | Preserve while investigating | Evidence needed before selection |
|---|---|---|
| Worker API/runtime and database connectivity | Existing domain behavior, minor-unit money, transaction/replay contracts and source/lot identity | Run normal entry points and concurrent rollback/replay against the selected deployment and database. Validate any PGlite development adapter separately. |
| Job dispatcher and original media store | Durable intake before inference, resumable attempts, late-result revision guards, indefinite originals | Queue redelivery, accepted-upload/lost-response, retry/cancel/restart, media availability, source hashes, storage/egress costs, and restore. |
| Local OCR and paid fallback | Human review, exact receipt facts, useful partial results and manual recovery | Real German receipt/label recall, exact amounts and package dimensions, memory/battery/latency on Mi A3, fallback usefulness and observed cost. |
| vLLM model and serving host | Shared multi-image/crop contract and per-field provenance | Overlap/occlusion/count accuracy, informative-view requests, structured output, model limits, idle and invocation costs, and independent endpoint recovery. |
| Catalog/search and Keenable | Exact-product identity, separate public prices, field versions and known/generic estimates | Household product coverage, conflicting/reformulated labels, source dates, nutritional basis, cache freshness, latency/cost, attribution and data/media reuse conditions. |
| Household identity and offline synchronization | Equal transparent access, tenant isolation, durable original event/operation identity and explicit stock conflicts | Member sessions, offline restart/reconnect, overlapping subset approvals/cooking/eating/closure, lost-response replay, and actual household device coverage. |
| Dish fractions, categories and statistics | Source-backed actual use, optional dated assigned meals, discard separation and useful incomplete charts | Prototype visible percentage/lot scope, assignment completeness, category mappings, projections, and correction/undo behavior with both users. |
| Full archive and independent transfer | Originals, stable identifiers, corrections, ledger history and supported pending state | Full round trip, incompatible/invalid archive, duplicate import, interrupted restore, committed-versus-pending replay, and cost of retained media. |
| Costs, license and optional frameworks | Open-source direction, own ledger authority, existing reusable modules and later scope | Actual per-workflow and projected monthly costs with fixed/idle/variable/storage assumptions; code/data license checks; evidence for any new framework, vector store, adapter or platform. |

Later meal planning uses pantry evidence, recipes, and household/member taste, health-preference, and diet-goal constraints to propose weekly or longer-term regimes and derive shopping lists. Optional pattern analysis can explain repeated spoilage and frequently used ingredients from attributable history. Retailer promotions remain future edible-product observations.

The development plan defines the full research experiments and deliverables. Budgets, model/provider choices, framework migrations, notification/default policy, percentage interactions, optional Grocy shipping, wife's device, and public release/license choices remain open. Broader meal planning, edible-product retailer promotions, shared learning, and granular member rights retain later scope.

## 11. Architecture acceptance and migration

The 19 November cross-check reproduced stale review and overlapping PGlite rollback failures. The merged refactor closes the engineering prerequisite and preserves the acceptance cases below for future changes. The project is pre-beta. For beta or any release offering upgrade compatibility, declare supported installed clients and repeat the relevant native and migration checks. The source-built Android v2 → v6 rehearsal is migration characterization. Authenticated session code is present in the API and mobile app, while native/shared-household acceptance and released HTTPS remain open. iOS native execution, physical HEIC, lower-end performance, real receipt accuracy and live provider gates also remain open where applicable. [Round-two disposition](../round-2-verification.md#review-disposition)

- Verify review revisions inside subset commits, then race member edits and confirmations. A stale request must produce its original outcome if already committed or an explicit current conflict if uncommitted. Include same-purchase imports in another representation and distinct purchases with similar totals.
- Verify rollback isolation under overlapping operations on every supported database adapter and the intended Worker/database deployment. Preserve already approved receipt subsets after a later subset fails.
- Reopen after capture, recognition, review edit, partial confirmation, stock use, optional meal, or dish closure. Resend the stored operation after a lost response and verify once-only effects and learning counts.
- Show positive manual and prepared lots in pantry reads with unknown costs explicit. Preserve original receipt price bases across g/ml normalization and corrections.
- Reconcile repeated photo sightings and unseen items, allow editable group-photo assignments, and request targeted views. Validate exact labels/search enrichment while retaining uncertainty and provenance.
- Cook from actual lots, save the recipe, inspect the active dish, record optional member-assigned eating, and close the remainder. Check active stock, meals, waste, cost snapshots, and personal/household totals independently.
- Verify equal member access and household isolation, fresh-cache precedence, durable offline pending state, conflicting lot actions, and the actual supported devices. Continue Mi A3 work while keeping the S22 Ultra untouched.
- Export/restore the household with original media and history to a separate installation. Test interruption and replay of archived pending commands against preserved committed outcomes.
- Measure effort and corrections on repeat shops, source/quantity drift, extra photos, provider failures, and actual costs. Keep the 25–40 real redacted receipt corpus across 3–4 retailer scopes and broader optical barcode robustness visible as outstanding evidence. The controlled optical scan has prior device evidence. Preserve purchase-lineage split isolation and never tune on held-out receipts.

Delivery starts from the merged baseline. Finish authenticated shared-deployment and receipt/pantry quality work alongside early statistics, then deliver photos/enrichment and cooking/assigned meals, and complete offline household acceptance and transfer. Shopping lists follow cooking help. Earlier GS1, preferred-unit, sub-recipe, thaw/shelf-life, advanced accounting and price-analysis requirements retain their backlog and comparator scope.
