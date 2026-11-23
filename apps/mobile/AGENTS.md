# React Native agent rules — apps/mobile/

Apply root `AGENTS.md` too. Read `../../docs/ARCHITECTURE.md` for structure/state/native decisions and `../../docs/API_AND_SYNC.md` for contract, session, retry or offline changes. Preserve actual React Native/Expo SDK, navigator, native-build mode and existing libraries.

- Keep navigation wiring thin (if Expo Router is used, keep ordinary feature logic outside its routes). Organize growing code by cohesive features; split UI, domain calculations and data adapters only when responsibilities justify it.
- Keep ephemeral UI state local, server resources in the existing query/cache owner, and durable drafts/queues in an explicit storage owner. Avoid duplicate global stores, redundant derived state and effect-driven state mirrors.
- Clean up subscriptions and handle stale async results, unmount, app backgrounding and account changes. Distinguish loading, empty, permission-denied, rejection, connectivity failure and ambiguous write outcomes when relevant.
- Use shared implementations by default; use small platform branches for small differences and compatible `.ios`, `.android`, `.native`, `.web` implementations for substantial differences. Test only supported targets; explicitly report unverified devices/platforms.
- Respect SDK-specific native modules, config plugins, Expo Go vs development builds, generated vs maintained native projects and OTA native-runtime compatibility. Do not add obsolete monorepo Metro workarounds blindly.
- Treat mobile bundles as public. Never embed server secrets or put tokens in `EXPO_PUBLIC_*`/plaintext Async Storage. Use appropriate secure storage and isolate user caches/pending operations on logout/account switch.
- Address permissions, navigation/deep links, background limits, accessibility/font scale, localization and keyboard/safe-area behavior where the changed feature touches them.
- For offline writes (only if supported), preserve operations through restarts, re-use an idempotency key for the same intent, reconcile unknown results and never silently drop unsent work.
- Run real configured unit/component checks and relevant Android/iOS/web build or device checks. JavaScript-only tests do not prove native behavior.
- Use file-specific size review thresholds in `../../docs/ARCHITECTURE.md`; never create tiny pass-through hooks/files merely to satisfy a line range.
