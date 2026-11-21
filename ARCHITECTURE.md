# React Native architecture decisions (consult only when relevant)

These are default decisions for a **TypeScript React Native** app built heavily with coding agents. They are not a migration mandate for an existing app. The current repository, installed versions, real product requirements, and user instructions take priority. Use this document for architecture-changing work, not every edit.

## 1. Organize around stable feature ownership

For a new or expanding Expo Router project, a possible *grown* layout is:

```text
project/
  AGENTS.md
  ARCHITECTURE.md
  src/
    app/                       # Expo Router route/layout entry points only
      _layout.tsx
      (tabs)/
        inventory.tsx
    features/
      inventory/
        inventory-screen.tsx
        inventory-row.tsx
        use-inventory.ts         # Only if coordination warrants a hook
        inventory-model.ts      # Pure domain functions
        inventory-repository.ts # Storage or data boundary when needed
        inventory-model.test.ts
      receipts/
        receipt-screen.tsx
        receipt-capture.tsx
        receipt-capture.web.tsx  # Only if web supported/different
        receipt-parser.ts
        receipt-parser.test.ts
    workflows/                  # Optional; cross-feature orchestration
    shared/
      ui/                       # Generic UI components, tokens
      api/                      # Generic transport, not domain API logic
      storage/                  # Generic storage primitives
  tests/
    e2e/                       # Only with an actual E2E setup
  package.json
```

- For **React Native CLI**, use the existing navigation entry point instead of introducing Expo Router or `src/app`.
- For **small applications**, the correct structure can be `src/screens`, `src/components`, and a few modules. Don't create empty folders, fake layers, or workspaces prematurely.
- A feature owns its behavior and tests. Shared modules should remain generic; avoid domain concepts leaking into `shared/`.
- Place assets, styles, and tests near their owners when practical. Centralize only when multiple parts of the app genuinely share them.

## 2. Decision rules for new files and abstractions

| Need | Default | Extract/separate when |
|---|---|---|
| Small screen | One screen component | Subsections have distinct responsibilities or independent interactions |
| Reusable view | Feature-local component | Multiple call sites need the same presentation and contract |
| Event or transient state | Component-local `useState`/reducer | Another component must own or coordinate it |
| Hook | Only for meaningful reusable React behavior / coordination | Lifecycle or component orchestration is substantial |
| Business calculation | Pure function in feature | Nontrivial rules, reuse, or focused tests justify separation |
| Data access | Existing query/cache/store/adapter pattern | Multiple consumers or persistence boundary needs clear ownership |
| Shared module | Keep local initially | There is stable, non-accidental reuse across features |
| Cross-feature flow | Coordination at route/application boundary | Multi-step workflow has clear independent ownership |
| Interface | Use concrete types first | Multiple implementations, stable public boundary, or test seam justify one |

Do not create a provider, context, custom hook, repository, service, model, and barrel for every feature by default. A two-file feature can be perfectly valid.

### 2a. File-size guidelines for agent-friendly TypeScript and TSX

The following ranges are **pragmatic review heuristics**, not results from a controlled experiment establishing optimal line counts. They apply primarily to hand-written code. The “preferred” column is a comfortable range for *substantial* files, **not a minimum**; a clear 20-line component is fine.

| File kind | Preferred lines | Review when above | What to inspect before splitting |
|---|---:|---:|---|
| Reusable UI component (`.tsx`) | 40–150 | 200 | Independent visual sections, stateful interactions, unrelated responsibilities |
| Screen / feature container | 100–250 | 350 | Data coordination mixed with rendering, independently understandable sections |
| Custom React hook | 40–150 | 200 | Distinct effects, unrelated state machines, separate external-system synchronization |
| Business logic / service | 100–300 | 400 | Multiple domain responsibilities or invariants that change independently |
| State store / reducer | 50–200 | 300 | Distinct state owners, broad subscriptions, unrelated actions |
| API client / persistence adapter | 75–250 | 350 | Multiple external resources, transport/persistence mixed with business rules |
| Types / validation schemas | 30–200 | 300 | Multiple unrelated domains or schemas with different ownership |
| Unit / component test | 100–350 | 500 | Unrelated behavior groups; whether setup duplication justifies helpers |
| Integration / workflow test | 150–500 | 700 | Separate scenarios that can run or be understood independently |

**How to apply these numbers:**

1. Assess *responsibility and context locality* before line count. Can an agent locate the right behavior and understand its required callers/tests without a sprawling exploration?
2. When a file exceeds its review threshold, check whether parts have independent reasons to change, independently meaningful names, stable interfaces, or focused tests. Extract only if this makes reasoning and verification easier.
3. Keep tightly coupled UI and local state together when splitting would require excessive prop drilling, circular imports, indirection, or a proliferation of one-use hooks.
4. Split screen composition from complex pure domain logic or infrastructure access when their concerns genuinely differ. A hook is **not automatically** the appropriate destination for every non-visual line of code.
5. Count readable **physical source lines** consistently if measuring with a tool. Do not remove whitespace, shorten identifiers, or compress code to meet a threshold; there is no required line-count gate in this template.
6. Generated code, large fixtures, localization resources, complicated native bridges, and deliberately cohesive parsers/state machines may exceed the ranges. Document an exception only when reviewers genuinely need the rationale.
7. After any split, check imports, accessibility, feature behavior, tests, and platform variants. A “cleaner” file tree that increases cross-file navigation or regressions is a negative outcome.

**Examples:** A 280-line inventory screen with coherent rendering and a handful of local handlers can remain one file. A 220-line screen that mixes UI, SQL migrations, network retries, and domain pricing should usually be decomposed. A 480-line cohesive parser with strong tests may remain intact. These are decisions about boundaries, not line-count arithmetic.

## 3. Boundary and import rules

- `app/` assembles navigation and providers; it does not own domain behavior.
- A feature may use shared infrastructure and its own internals. Do not deep-import another feature's private code.
- Cross-feature access should use a deliberately maintained public module (`api.ts`, an intentional `index.ts`, or direct named exports designated as public); **not every folder needs a barrel**.
- Use a workflow/orchestrator for a transaction that spans feature owners. Avoid circular feature dependencies and hidden global event buses for routine operations.
- Domain functions should not depend on React Native UI or navigation. UI may depend on domain functions.
- Enforce important import boundaries in lint/CI when the repository has enough complexity to justify tooling. Do not claim a rule is enforced merely because it appears here.

## 4. State, persistence, and data flow

| Kind of state | Typical owner | Principle |
|---|---|---|
| Input, dialog visibility, selection | Local component | Don't globalize ephemeral state |
| Complex local transitions | Local reducer or existing feature store | Explicit transitions, single authority |
| Shared client UI settings | Existing global store/context | Limit subscribers and avoid duplicate sources |
| Remote/server data | Existing query/cache layer | Deduplicate requests, define invalidation and retries |
| Offline durable data | Storage layer, owned by a feature | Migration strategy and durable identity |
| Authentication credentials | Existing secure storage/session mechanism | Never plain shared storage for secrets |

- Derived state should be computed/selectors, not mirrored into another store using effects.
- Treat external and persisted data as untrusted. Parse/validate boundary data before allowing it to enter stable domain operations.
- For async data, decide which response wins when requests race, what happens after unmount, and whether operations are safe to retry.
- When offline features exist, specify authoritative ownership, durable operation IDs, conflict rules, retry/backoff, partial failure behavior, and consistency expectations **for the feature**. Do not automatically introduce an offline synchronization framework to simple apps.
- For persistent schema changes, plan migrations and version compatibility; do not silently discard user data.

## 5. Platform decisions

- Default to shared TS/TSX logic when functionality is the same on Android and iOS.
- For small differences, use `Platform.OS` or `Platform.select`. For materially different implementations, use `name.ios.tsx`, `name.android.tsx`, `name.native.tsx`, `name.web.tsx` where supported.
- In **Expo Router's `app/`**, platform-specific route files need a non-platform route counterpart. Prefer platform variants of screen implementation outside `app/` to minimize routing complexity.
- Preserve the same typed API for all platform variants. Feature availability must be explicit, not silently replaced with nonfunctional placeholders.
- If the app supports web, verify behavior for browser APIs, file selection, gestures, storage, linking, accessibility, and layout rather than assuming native behavior carries over.
- When adding native SDKs, check Expo SDK and React Native compatibility, config plugins, permissions, and whether a custom development build is needed. Expo Go is not equivalent to a production development build.
- Do not manually alter `ios/`/`android/` if they are treated as generated by Continuous Native Generation; if they are maintained native source, follow existing policy and test both platforms.

## 6. User experience, quality, and performance

- Handle loading, blank, error, retry, and permission-denied states where the user can encounter them.
- Make interactive controls accessible: readable text, proper role/labels where necessary, touch target sizes, dynamic fonts where appropriate, safe areas, and keyboard behavior.
- Use stable list keys; virtualize lists that can grow. Prefer measuring actual slow screens before adding `memo`/`useMemo`/`useCallback` everywhere.
- Avoid rendering expensive transformations repeatedly. Use pure transformations and selectors; move truly expensive work to appropriate background/native paths when supported.
- Keep feature logic testable with ordinary TypeScript tests, not a real device, wherever possible. Use device tests for permissions, gestures, lifecycle, native modules, build integration, and other behavior unit tests cannot prove.

## 7. Verification matrix

| Change | Minimum useful verification (subject to available tooling) |
|---|---|
| Copy/styles only | Lint/typecheck if affected; visual check on supported target |
| Pure logic | Focused unit/regression tests and typecheck |
| Component interaction | Component tests and visual/interaction check |
| Remote API/data | Failure/empty/success and cancellation or races where relevant |
| Storage/schema/offline | Migration and persistence/retry/conflict tests |
| Route/navigation | Deep link, back behavior, screen life cycle, target platforms |
| Permissions/native API | Android and iOS device/simulator or explicitly report untested |
| Shared infrastructure | Wider affected test suite and platform smoke checks |

Use commands actually defined in the repository. For Expo-specific packages, prefer version-compatible `expo install` (using the existing package manager). `expo-doctor` can help diagnose SDK dependencies; it does not replace application tests. Avoid running expensive end-to-end and cloud builds for every trivial edit.

### Continuous integration and architectural enforcement

- Where the project already has CI, ensure PR checks run the existing typecheck, lint, and appropriate unit/integration tests. Add missing checks only when there is an actual test setup and a clear owner for failures.
- When cross-feature imports or cycles become a recurring issue, enforce **specific** rules with the existing lint/import tooling or a dependency graph checker. Document exactly what the checker enforces; folder names alone do not create architectural guarantees.
- Treat file-length thresholds as **review prompts**, not automatic CI failures; no new line-count plugin is required.
- Native permissions, platform-specific APIs, deep links, and release upgrades need Android/iOS verification in an emulator/device or build pipeline before release. A successful JavaScript CI run cannot establish those behaviors.
- Keep repository scripts, CI matrix, and platform test commands in version-controlled configuration. This document cannot specify real commands without seeing the application's installed tooling.

## 8. Agent context discipline

1. Find the owning feature via filenames, symbols, routes, and existing tests. Read focused files first.
2. Prefer exact search and available TypeScript language-server navigation; use repository graphs only when exploration is genuinely complex.
3. Inspect public contract and impacted call sites before changing a shared interface.
4. Make the smallest maintainable patch; avoid speculative abstractions and broad 'cleanup'.
5. Run targeted checks, look at diff, and expand tests when a change crosses boundaries.
6. In the final response, name changed behavior, actual verification, and untested platforms; do not claim unsupported accuracy or token savings.

## 9. How to evaluate whether a structural refactor helps agents

Do **not** infer efficiency from lower line counts alone. Use a fixed representative task set and compare the same model, tool access, test harness, and repository snapshots. Track:

- Acceptance-test success and regression rates.
- Input/output/cached tokens and cost **per successfully completed task**, including failed attempts and retries.
- Number of unrelated files touched; repeated file reads; code-review defects.
- Latency and device-level verification, especially for native changes.

Only adopt repo-wide architectural conventions that improve outcomes for your project's task mix. File-length ranges and architecture layout are pragmatic heuristics, not experimentally proven optima.

## 10. Documentation and durable decisions

- Document non-obvious architectural decisions only when they matter; do not duplicate code or generate long speculative README files.
- Keep `AGENTS.md` short. Update this document when a rule demonstrably needs changing; move feature-specific specifications next to their feature.
- The project's actual `package.json`, config, tested behavior, and version-matched official docs outrank stale design examples.
