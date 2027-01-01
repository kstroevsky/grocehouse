# Groceries app — architecture for review

**Pilot status · 31 December 2026.** Use V7 for new household exports and upgrade the receiving API first. V7 records former members. V6 and V7 preserve reviewed stocktake finds and proposal bindings that V2–V5 omit. Keep the source installation and paired database and media backup until the destination is verified. See the [current verification and remaining pilot checks](roadmap-audit-2026-12-27.md#branch-verification).

Post-refactor reconciliation · 2026-11-25 · repository baseline `493f21e`. [Round-two verification](../round-2-verification.md)

Original cross-document reconciliation dated 2026-11-19. Historical evidence reference `/Users/kstroevsky/Documents/Codex/2026-11-18/outputs/groceries-cross-document-check/cross-check-report.md` (original workstation).

Status · post-refactor architecture overview for review. The [detailed architecture](own-app-architecture.md) defines current ownership and target contracts. The [feature matrix](groceries-app-feature-status-matrix.md) and [development plan](groceries-app-plan.md) govern scope and delivery.

The product is **our own application**. Comparator projects are sources of ideas, tests, and optional integrations. Our purchase, stock, price, and history model remains authoritative.

## 1. System shape

**Implemented.** The Expo Android client uses SQLite and an ordered outbox. Bundled ML Kit supports opt-in v20 receipt submission and a separate experimental package-panel review. Node uses macOS Vision where available or configured inference. Fastify also runs in a locally rehearsed Worker with required sessions, request-scoped database access, R2 and Queues. PostgreSQL 18 is the server baseline and PGlite supports local development.

**Independent deployment.** The diagram shows the target operating environment. Verify remote HTTPS, cache-disabled Hyperdrive reads after writes, production-like storage, queue retries and provider behavior. The [local rehearsal](../../README.md#local-worker-rehearsal) does not close hosted acceptance.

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

### Core invariant

OCR, AI, barcode lookup, external catalogs, and integrations may **propose** facts. Only our authoritative transaction layer may change purchases, lots, stock movements, aliases, and user-paid price history.

## 2. Purchase workflow

The merged app persists a single-image intake and review before approved subsets extend the same purchase. The default extraction path still rejects some incomplete evidence, and automated grouped recovery needs a configured detector. The diagram describes the target local-first, fragmented-source and targeted-recovery flow.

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

Matching should become cheaper with repeated shopping. Accepted retailer aliases are reusable when package evidence remains compatible. Rejected suggestions are remembered so they do not immediately reappear. Uncertain or contradictory evidence stays reviewable.

## 3. Authoritative data model

The diagram models the target relationships. The [detailed architecture](own-app-architecture.md#3-authoritative-data-model) links to the actual server migrations and tracks unfinished portions.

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

- **Product** is reusable identity and metadata.
- **Purchase line** is immutable evidence of what the receipt said and what was paid.
- **Stock lot** has an explicit purchase, prepared-batch, or manual/stocktake origin. Pantry reads include valid positive lots of every supported origin.
- **Stock movement** records every purchase, consumption, discard, correction, transfer, prepared-food input/output, or reversal.
- **Paid-price observation** records one original paid-price fact per purchase line and explicit price basis, with corrections preserved. Public-price observations are separate.
- Quantity normalization cannot reinterpret a package-paid price as a per-g or per-ml price.

## 4. Everyday inventory and cooking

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
    OUT --> FREEZE[Later freezing extension]
    M --> UNDO[Logical reversal / explicit conflict]
```

Cooking should deduct ingredient lots and create the prepared-food lot in one transaction. A failed cook must not leave ingredients consumed without the prepared food being recorded.

The server already supports that transaction, prepared-dish eating and remainder discard. The household still needs mobile Cook, reviewed actual ingredient use, the meal percentage and assignment experience, and related statistics. The server still needs a cook contract that links eligible previously recorded ingredient movements once.

## 5. External data and integrations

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

Every imported field keeps provider, provider record ID, fetch time, and provenance. Public price observations never replace what the user's receipt says they paid.

## 6. What comparator research changes

The broad research is complete enough to stop general app testing. The strongest retained patterns are:

- **Receipt correctness** — BasketIndex normalized receipt contract, PriceWitness price/unit provenance, doc-ai-receipts arithmetic reconciliation, Spesa multi-photo provenance, Receipt Intelligence Pipeline correction history.
- **Matching and review** — CookBook German normalization and retailer-scoped aliases, Receipt Radar per-line retry, PantryRaider durable pending review, Penny source-linked correction UI.
- **Inventory** — EverShelf one-item-at-a-time stocktake, ThatFridge barcode → review → confirm and reversible actions, Grocy/Grocy Android transaction and lot behavior as reference.
- **Offline / household** — KitchenOwl durable serialized offline queue and original event timestamps, extended in our app with operation IDs, idempotency, and explicit conflict semantics.
- **Recipes / nutrition** — Tandoor serving/substitution/availability ideas, Mealie recipe import/scaling reference, OpenNutriTracker nutrient aggregation and serving model.
- **Closed-product UX** — Pastro, bonly, The Pantry, Pantry, Bonlo, Bonli, and Bonloo are UX references where their stateful internals are inaccessible.

Patterns explicitly rejected include global raw-name-only mappings, price attachment to whichever lot is newest later, clearing failed rows after partial success, dimensionless pack-size matching, price-history deduplication that loses observations, in-memory-only mutation queues, default auto-commit, and non-atomic confirmation/status updates.

## 7. Current implementation and next build sequence

Earlier dedicated-app evidence carried into the refactor:

- durable receipt review and resume
- authoritative purchases, purchase lines, lots, and movements
- explicit price basis and price observations
- retailer-scoped alias learning and rejection memory
- exact barcode lookup, GTIN validation, UPC-E expansion
- Open Food Facts, Open Prices, and USDA enrichment with provenance
- matching telemetry and held-out scoring harness
- use/discard and undo foundations
- Mi A3 verification of the current P2 matching/barcode/enrichment slice

Next:

Round two closed the reviewed-write, migration and replay engineering work under the pre-beta policy. Android emulator evidence covers JPEG intake, review, stocktake, camera launch, restart and replay. The [Android v8 to v9 upgrade](roadmap-audit-2026-12-27.md#android-sqlite-v8-to-v9-upgrade) retained a pending manual purchase through restart and replay. API-issued household sessions and secure mobile bearer bootstrap are implemented. The 27 November Mi A3 release runs now cover native connect, secure restart restoration, logout, server revocation, rejected credential reuse, independently issued same-member sessions sharing state, foreign-household isolation, authenticated accepted-response-loss recovery, and Android release cleartext enforcement. Shared deployment still needs the independent Worker HTTPS endpoint, durable media backing, physical HEIC, iOS native execution, lower-end device behavior, held-out receipt quality and applicable live-provider checks.

Reuse the guarded receipt/pantry, stocktake, cooking, meal, Statistics and Shopping flows. The mobile cooking path supports reviewed ingredient deductions, explicit prior-use linking, prepared portions and member-attributed meals; the household-facing Shopping surface supports active intent management. These paths have bounded Mi A3 evidence; household usability remains open. Logical backup v1 and paired database/media recovery cover operational recovery. Fastify stages V7 archives containing retained receipt, recovery and stocktake-observation bytes plus supported member-scoped pending work. [Android emulator checks](roadmap-audit-2026-12-27.md#android-v7-transfer-across-restart) cover a fresh installation and interrupted upload. Earlier readers must be upgraded before receiving V7. Mobile retains the selected archive under app-owned documents, persists scoped resume metadata through restart, restores supported pending rows before cleanup, and retains the archive for retry if restoration fails. Mi A3 separate-install rehearsals cover retained bytes, restart/resume, duplicate imports, conflict recovery, exactly-once pending stock and recovery-photo replay, and the 1 December controlled incomplete-receipt transfer through partial and final confirmation with unchanged ledgers after confirmation replay. First-release portability requires physical verification of restored finds and overlap proposals, complete supported source-format coverage, realistic accumulated-history size and memory acceptance under the current 128 MiB archive limit, independent-runtime storage evidence, and household acceptance with both members and devices. [Development gates](groceries-app-plan.md#current-delivery-and-evidence-gates) · [Refactor evidence](../round-2-verification.md#review-disposition)

The diagram retains the product dependency order. The first stages reuse shipped foundations and finish the remaining shared and receipt gates.

```mermaid
flowchart LR
    A[Safe reviewed writes and independent household foundations] --> B[Receipt subsets, pantry and durable offline operations]
    B --> C[Early useful statistics]
    C --> D[Photo recovery, multi-view stocktake and enrichment]
    D --> E[Cooking, active dishes and assigned meals]
    E --> F[Household Shopping and early insights]
    F --> G[Transfer fidelity and household acceptance]
```

One P2 evidence gate remains open. Collect and score 25–40 real redacted held-out receipts across 3–4 retailer scopes with independent frozen eligibility and ground truth and one complete run per held-out receipt. The manifest contains three development receipts and six extraction entries. It has zero held-out receipts and zero completed held-out runs. The Mi A3 optical barcode gate is complete for the controlled package-photo campaign, including expected EAN-13/EAN-8 decodes and a no-barcode control. Broader real physical-package distance and natural package-orientation robustness remains additional evidence work alongside feature development.

The stocktake photo-analysis slice now also has bounded physical-device evidence. On 28 November 2026, isolated release package `com.kstroevsky.groceries.stocktakeqa` with APK SHA-256 `af6e3831ae779222b5abed15dd4dce740282be5f89e30cba23932672e658e5d9` analyzed retained overview and package observations on the Mi A3 in 58.926 seconds. It returned exactly one PHILADELPHIA proposal with Opened package state, unknown quantity, 95% confidence, no Sprite false positive, and no barcode without barcode-view evidence. Analysis left both stocktake items unseen and left pantry, purchase, movement, and price snapshots byte-identical. A follow-up current-`main` release APK with SHA-256 `bf9a2759c277d211aac10b15e987867a7452e9b96c94aaf9447f30b2aa0284e5` preserved the stocktake across reinstall, captured real Overview and Perspective observations through the Mi A3 camera, and analyzed the resulting four retained observations in 225.271 seconds. It again rendered PHILADELPHIA as Opened with unknown quantity and 95% confidence, then requested a Package view. The in-app **Use Package purpose** action switched the active capture purpose from Perspective to Package. The new camera images showed the QA laptop/desk scene, so this verifies the physical capture and actionable follow-up path while leaving controlled numeric-overlap quality open. Pantry, purchase, movement, and price snapshots remained byte-identical to their saved baselines. The analyzer collapses compatible repeated unknown-quantity presence proposals across views and can now reconcile compatible numeric sightings only when the provider explicitly marks them as the same overlapping physical product group, taking the maximum per-view amount and merging evidence. Uncertain overlap and conflicting sightings remain reviewable, and unresolved same-item/unit numeric groups now receive a deterministic perspective follow-up unless the provider already supplied the same request. Broader overlap evidence and quantity generalization remain open.

## 8. Decisions I want you to correct

**Decision update · 2026-11-18.** The earlier questions have been reconciled with confirmed answers and remaining choices.

The first release serves the user and his wife with equal and transparent household access. Friends and possibly other measurement-oriented users follow. Initially develop as open source. Preserve original media indefinitely by default, support full history export/transfer, configure proactive assistance, and continue useful predictions from incomplete data while asking for more information.

Confirmed receipt and stock commands require human approval. Verified receipt subsets can be saved while unresolved lines remain pending. Learning adds or increments the product's shop-specific printed-name association once per confirmed occurrence. Prefer usable local processing, with paid inference for unusable local results. Keenable remains a candidate for exact-product web enrichment.

Both grouped receipt recovery and general multi-view fridge stocktake belong to the cooking release. Use vLLM-backed recognition behind a reusable provider interface, editable assignments and targeted follow-up perspectives. Recorded cooking creates an active dish and links actual ingredient use. Optional dated meals can be assigned to members. Closing discards the remaining food. Household and personal statistics share the underlying ledger, and food inventory is edible-only.

The [detailed architecture plan](own-app-architecture.md) defines modules, subset command/replay rules, lot origins, cooking/meal/waste consistency, offline sync and full-archive restore.

Later meal planning includes tastes, health preferences, diet goals, weekly or longer-term plans, and derived shopping lists. Optional insights can explain repeated spoilage or frequently used ingredients.

Open choices include physical product-family/expiry representation, lot/fraction defaults, exact navigation, providers and vLLM host, database/job/media mechanisms, measured costs and later budgets, optional Grocy shipping, notification/policy defaults, license/public rollout, and the wife's intended device/platform. Future shared learning, broader planning, retailer promotions, advanced recipe features and granular rights retain later scope. Mi A3 remains the current physical test target and the S22 Ultra stays untouched.
