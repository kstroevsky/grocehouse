# Grocehouse roadmap audit · 27 December 2026

**Decision · continue pre-beta engineering. The [V7 transfer](#v7-local-verification) passes locally. Verify hosted capacity and target devices before relying on household transfer.** The app supports the purchase → pantry → cooking → meal → Shopping loop. The November reviewed-write milestone remains closed. The independent household pilot, measured receipt usefulness and first release remain open.

Scope reviewed at `77c7dc0` on `refactor/backend-technological-shift`, plus the [CI correction](../../scripts/postgres-concurrency.sh) in `4d473f4`. The original audit recorded 94 local commits. See [branch verification](#branch-verification) for the later upstream comparison and clean runs. The assessment uses the [17-area feature matrix](groceries-app-feature-status-matrix.md), [delivery gates](groceries-app-plan.md#current-delivery-and-evidence-gates), [architecture](own-app-architecture.md), [overview](own-app-architecture-review.md) and the backend remediation, Android OCR, Kitchen and Product Intelligence handoffs. Earlier dated device and benchmark reports are historical evidence. Phone, household and new OCR dataset trials remain deferred.

## Branch verification

At `d0f1dfa` on 31 December 2026, `refactor/backend-technological-shift` was 38 commits ahead of the freshly fetched upstream `5db1c59`, with no upstream-only commits. The earlier 94-commit figure describes the original audit. [GitHub Actions](https://github.com/kstroevsky/grocehouse/actions/runs/52176198227) passed on `5db1c59`. The local changes still need hosted CI after publication.

Two clean archives of that commit passed the local [CI checks](../../.github/workflows/ci.yml) using Node 22.23.5 and pnpm 11.29.0.

- **Linux container.** The frozen install, dependency boundaries and workspace typechecks passed. `pnpm test` passed 1,862 tests across 11 root checks, 221 shared package tests, 605 mobile logic tests, 451 UI tests and 574 API tests. It skipped 36 opt-in database tests.
- **Dedicated database run.** On macOS with disposable PostgreSQL 18.7, `bash scripts/postgres-concurrency.sh` passed all 617 tests with zero skips. This overlaps the ordinary API suite. The database and receipt-media recovery rehearsal also passed, including credential invalidation and missing or corrupt media checks.
- **Timing.** The database test phase took 18 minutes 39 seconds while the Linux suite ran on the same machine. The hosted job allows 20 minutes including setup and recovery. Check the first hosted run on the new head before deciding whether to change that limit.

| Area | Verified locally | Remaining evidence |
|---|---|---|
| Membership | [Interrupted joins](#interrupted-joins-on-android), owner invitations, departure, session revocation and restored-access invalidation | Repeat on the independent HTTPS service with separate member sessions and an outsider. |
| Receipts | [Queued manual entry](#android-transfer-with-a-queued-purchase), [image uploads](#android-transfer-with-a-queued-camera-image) and [ML Kit observations](#android-transfer-with-saved-ml-kit-observations) survived Android emulator transfers. | Test real images, HEIC consent and the first analysis after a cold start on the target devices. Track the [SQLite issue](#android-sqlite-statement-lifetime) separately. |
| Transfer | [V7](#v7-local-verification) is the writer. V6 added reviewed stocktake finds and proposal bindings. V7 also preserves departures. [SQLite v9](#android-sqlite-v8-to-v9-upgrade) is the phone database version. | Repeat the stocktake review, duplicate rejection and Apply on the destination phone. Measure accumulated history against the 128 MiB archive limit and hosted memory budget. |
| Receipt quality | Re-running both P2 scorers found zero eligible held-out receipts, zero matching runs and no extraction routes to score. | Keep the 25–40 labelled receipts from 3–4 real retailer scopes separate from the household trial and synthetic tests. |

Deploy compatible readers and migrations through 036 before enabling new writers. Finish older interrupted transfers before the SQLite upgrade. Keep Android OCR submission opt-in. The [read-only pilot check](../../README.md#read-only-pilot-check) covers reachability, readiness and roster isolation. Verify writes, revocation, storage and queue recovery separately.

## Interrupted joins on Android

On 29 December 2026 at `02004b2`, the Android 16 API 36 ARM64 emulator ran an isolated release build with authenticated sessions enabled. The QA package used the debug signing key and loopback HTTP through an emulator port forward. APK SHA-256 was `e9c1e9f2e7da5cdec76d7e64a5685d28528e35bf3f3bf565a5707c4c9c45e425`. A temporary local proxy controlled timing around the Fastify API backed by a disposable PGlite database. Two synthetic members used separate operator invitations.

| Scenario | Observed result |
|---|---|
| Hold the first join before forwarding it to the API. Force-stop the app and reopen it. | Session validation returned 401. The phone showed **Retry saved session** and **Cancel join** and did not open Kitchen. |
| Release the original request, then select **Retry saved session**. | One join completed. Session validation and household snapshot returned 200. Kitchen opened without another join. A second cold start validated the session, loaded the snapshot and showed SQLite v9 with zero queued changes. Logout returned 200. |
| Join as the second member. After the API accepts, substitute HTTP 503 for the success response. Choose **Cancel**. | The app warned that cancellation could end this phone’s access. The API returned 200 to `DELETE /session/join`. A cold start showed **Connect household** with no further request in the observation window. |

Android System UI briefly stopped responding during emulator startup. The first automated code entry was truncated and the API rejected it. Retrying with the complete code succeeded. The app crash log was empty for the QA package. The test app, port forward, database and emulator session were removed or stopped after the run.

This covers a fresh SQLite v9 installation and interrupted joins on one emulator. The separate upgrade check follows below.

## Android SQLite v8 to v9 upgrade

On 30 December 2026, two in-place upgrades ran on a read-only Android 16 API 36 ARM64 emulator. Each run started with an isolated v8 installation built from `4827e26`, a fresh disposable local API and PGlite database, and a synthetic household and member whose IDs both contained colons. The APKs used the same QA package and signing key. The server used loopback HTTP. Android System UI stalled during startup and resumed before the purchase tests.

1. Enter one apple for €2.49 manually. Let the API create the draft, then substitute HTTP 503 for successful creation responses. Check that the phone keeps the manual receipt queued.
2. Force-stop the app and install v9 over v8 without clearing data. The original installation timestamp stayed unchanged. The saved session reopened Kitchen with the manual receipt and one queued change. The automatic retry received another substituted 503.
3. Allow the real response and choose **Retry queued changes**. All three creation requests carried identical bytes. Each run produced one draft and zero purchases, lots, movements or price observations before confirmation.
4. The first run reported two recoveries because the retry press itself was counted. After the fix, the second run reported **Recovered 1 queued change** and SQLite v9 showed zero queued. The API still accepted both the retry event and the subsequent review control event.
5. On the second run, cold-start again before resuming the review. The item and total survived. Confirm the single ready line. Each run ended with one purchase, one stock lot, one movement and one price observation.

| QA build | APK SHA-256 |
|---|---|
| SQLite v8 | `0a148dfecdf9fd82e6b38267d6338a9a952e28c0bfbc03ab328409cf3f54d40a` |
| SQLite v9 before count fix | `e9c1e9f2e7da5cdec76d7e64a5685d28528e35bf3f3bf565a5707c4c9c45e425` |
| SQLite v9 with count fix | `3e14715d7dc9509c1e3a261f01629770466b2382f2b3fa24593f32465bc798c2` |

This establishes one manual purchase upgrade path. This upgrade used no images or interrupted archive transfers. The QA installation and disposable services were removed or stopped after the run.

## Android V7 transfer across restart

On 30 December 2026 at `b62b11a`, the Android 16 API 36 ARM64 emulator ran the SQLite v9 QA APK with the count fix listed above. Two clean installations used separate disposable PGlite databases and media directories behind the authenticated Fastify API over loopback HTTP. Android System UI stalled at emulator startup and was restarted before testing.

1. Export through **Kitchen → Household** to a new subfolder in Android Downloads. The archive contained two members, one 960,000-byte synthetic receipt object and no pending work. Its 1,283,484 bytes spanned three chunks. The exported file matched the server SHA-256 `33f0fd359a3e2816a8a4c727203c2b9b5e5ed224a478ff85821b1208045b6000`.
2. Uninstall the QA app, prepare the exporting member on a fresh server from the verified archive and reinstall the same APK. The destination rejected the source credential. Sign in with a newly issued session and select the archive using Android’s file picker.
3. After the server saved chunk 0, the local proxy returned HTTP 503 in place of its acknowledgement. No receipt source or second membership had been inserted. Force-stop the app and rename the file in Downloads. After a cold start, **Resume import** used the retained copy without opening the picker. The API log showed one status lookup followed by uploads of chunks 1 and 2 only.
4. Finalization inserted three records and recognized three existing records. Both names appeared on the phone. The destination had zero owner grants, purchases and lots. All 960,000 restored bytes matched the source.
5. Select the renamed archive again. The second import inserted zero records and recognized six existing records. The media still matched. After another cold start, the screen offered **Import household archive** and SQLite reported zero queued changes.

The QA app, emulator, port forward and disposable API processes were removed or stopped afterward. This run covers Android file handling and interrupted upload recovery. It does not measure optical recognition, physical two-phone transfer, a nonempty mobile queue, hosted storage or performance on accumulated household history.

## Android transfer with a queued purchase

On 30 December 2026 at `c9ff1d9`, two clean installations on one Android 16 API 36 ARM64 emulator used the same SQLite v9 QA APK as the preceding check. The authenticated source and destination used separate disposable PGlite databases and media stores. A loopback proxy simulated request failures.

1. Enter one apple for €2.49 manually. Return HTTP 503 before the source API receives the purchase. The phone retained the pending command. The source database contained zero drafts, purchases, lots, movements and prices.
2. Export through Android Downloads. The 1,284,041-byte V7 archive contained exactly one pending manual draft command. Its operation ID and evidence matched the intercepted request. The three-chunk archive matched the source SHA-256 `8a4d8f249379eda29ab8eea9fbd7f3f484915eb7b559f57633ab44aec79ba395`.
3. Uninstall the QA app, prepare the exporting member on the destination and reinstall. The destination rejected the source credential. Use a fresh session to import the archive. After a cold start with manual writes still blocked, Kitchen showed one queued change and the retained manual receipt.
4. Allow the destination to save the draft, substitute HTTP 503 for the first successful response and restart. The command stayed queued. Choose **Retry queued changes**. Both destination submissions matched the source request byte for byte. The server kept one draft and the app reported one recovered change. No stock or purchase existed before confirmation.
5. Review the reconciled total and confirm one line. Reimport the original pending archive after confirmation. The second import inserted zero records. After another cold start Kitchen showed one apple and zero queued changes. Database counts remained one each for drafts, purchases, stock lots, movements and price observations.

Both imports restored a separate 960,000-byte synthetic receipt object byte for byte. The queued purchase itself had no attached image. A separate camera transfer check follows below. Physical two-phone transfer, hosted operation and household acceptance remain open. The QA installation, emulator and temporary services were removed or stopped after testing.

## Android transfer with a queued camera image

On 30 December 2026, the Android 16 API 36 ARM64 emulator used the image upload path with a fixed test extractor behind the authenticated Fastify API. The source and two fresh destinations used separate disposable PGlite databases and media stores over loopback HTTP. The camera photographed the emulator scene. The comparison starts at the JPEG prepared by the app. It measures transfer integrity and replay only.

1. Block image submission before it reaches the source API. The source had zero drafts. Android exported one pending receipt operation and one matching pending media object in a three-chunk V7 archive. The archive was 1,360,067 bytes with SHA-256 `648e2ef0864e98aadf87b9161460470fec1ccf8f7144cb3e92fa469b65b9cac6`.
2. Reinstall the isolated app and import the archive with a fresh session. The source upload, archived JPEG, destination upload and stored JPEG matched byte for byte on both runs. The 56,891-byte image had SHA-256 `6ccddb59cbe484261f0b950ae856ca2a468d527898d33cdaa6a8c3125dfc090d`. The client intake ID was unchanged. Each run also restored the separate 960,000-byte synthetic object.
3. After a cold restart, let the destination save the draft and replace the successful reply with HTTP 503. On the first run, tapping **Retry queued changes** during automatic backoff queued a retry event without sending the receipt. A later retry reopened the review. The intake screen also described server analysis as local. Both issues were corrected.
4. Repeat with the rebuilt QA APK (SHA-256 `fc9a5a392175b0934cc70b5ac1eb72dec1f4028f2c4be0a415fdbb57e571accf`). The API received the explicit retry 3.423 seconds after the substituted error, before the automatic deadline. Kitchen showed **Recovered 1 queued change** and **Resume review**. Each run logged one accepted image upload, one extraction and one draft, with no purchase, stock movement or price effect.

The test did not evaluate OCR accuracy, the opt-in Android observation path, HEIC capture, physical phones or hosted operation. The manual purchase check above covers explicit confirmation separately.

## Android transfer with saved ML Kit observations

On 30 December 2026, the Android 16 API 36 ARM64 emulator ran the release variant of an isolated QA package with authenticated sessions and `EXPO_PUBLIC_RECEIPT_OCR_SUBMISSION=1`. Two clean installations used separate disposable PGlite databases, local media stores and Fastify over loopback HTTP. The API had no image extractor. The QA APK SHA-256 was `b0aa685dc83955d0812023662fdcfc81b7369337f6d917c13400d27fd7af3e6d`.

**Build check.** Before the Gradle fix, changing the flag reused the previous image-only bundle. After declaring the Expo build inputs, running `:app:createBundleReleaseJsAndAssets` again with identical settings reused the bundle. Unsetting the flag rebuilt it and reproduced the original image-only digest. Setting it to 1 rebuilt it again and reproduced the native digest. The off and on bundle hashes started with `30207268ff96` and `a68ed39f7263` respectively.

**Transfer and recovery.** Select the [existing synthetic two-item fixture](android-ocr-device-evidence-2026-12-19.md) from the gallery. Use the suggested day because the fixture has no printed date. Block the first observation upload before the source API. Export one pending `receipt_native_create` operation through Android Downloads. The three-chunk V7 archive contained 1,327,624 bytes and had SHA-256 `4b09fd1837b4ca2c9db14823e6ee42e757f62478640c7f9701a7cecf5aeed3a4`. The 28,508-byte PNG matched at selection, submission, export and destination storage. The full v20 observations matched across the intercepted request, archive and destination request.

On the destination, import and cold-start. The server accepted one observation upload. Replace its success response with HTTP 503. **Retry queued changes** fetched the accepted intake and draft with no second upload. Both prices required review. The database had one draft and one extraction attempt throughout review.

| Checkpoint | Purchases | Lots | Movements | Price observations |
|---|---:|---:|---:|---:|
| Before approval | 0 | 0 | 0 | 0 |
| MILCH €1.00 explicitly saved and approved | 1 | 1 | 1 | 1 |
| Cold restart, then BROT €2.00 explicitly saved and approved | 1 | 2 | 2 | 2 |

A final cold start showed both items and zero queued changes. Android System UI stalled during emulator startup. The first Analyze tap reported a released Expo SQLite NativeStatement before any upload. A second tap worked. Two additional clean installations queued the same fixture on the first tap. The cause of the SQLite error remains unresolved. This single synthetic example establishes neither real receipt accuracy nor physical two-phone or hosted acceptance.

## Android SQLite statement lifetime

On 30 December 2026, following the first-Analyze error above, we tested the Android shared-object registry in `expo-modules-core@3.0.30` with `expo-sqlite@16.0.10`. The installed registry read its mutable map without the lock used for additions and removals. [Expo issue 50855](https://github.com/expo/expo/issues/50855) describes the same race. The [version-pinned pnpm patch](../../patches/expo-modules-core@3.0.30.patch) follows [Expo PR 50939](https://github.com/expo/expo/pull/50939). Both lookup paths now use the existing registry lock. No database or queue retry policy changed.

**JVM reproduction.** Compile the actual registry source with lightweight substitutes for Android bridge types. In each of four rounds retain 12,000 objects, check 24,000 sequential lookups, then repeatedly resolve the retained objects by ID and by JavaScript peer while a writer registers 180,000 other objects and removes half. Verify all retained objects after the writer stops. Also verify rejection of a deliberately released ID and an invalid ID.

| Registry | Concurrent iterations | False released errors | Missing peer lookups |
|---|---:|---:|---:|
| Installed baseline | 3,474,328 | 5,724 | 5,700 |
| Patched | 1,079,961 | 0 | 0 |

All four baseline rounds failed on live objects. Sequential checks and the two intentional rejection checks passed in both versions. Iteration counts depend on thread scheduling. This is a correctness probe, not a speed comparison. An earlier diagnostic run that lost its own weakly referenced runtime was excluded. The final harness kept its runtime alive through the end of each round.

**Android check.** A temporary diagnostic entry point ran the same workload before and after the patch on an Android 16 ARM64 emulator. Each run completed 16 ML Kit receipt submissions to the local queue, 1,000 serial reads, 500 pairs of reads, 200 batches of ten reads and another 16 OCR queue cycles with overlapping reads. Both runs reported zero errors. The regular QA release used the original app entry point. Its JavaScript bundle matched the pre-patch bundle, and inspection of its compiled Android code confirmed both synchronized lookups. The app queued the synthetic PNG on the first tap with submission blocked. Cold restart retained one queued change and retried with the same bytes and observations.

The isolated test reproduces a registry fault that can explain the symptom. The original tap failure was intermittent and did not recur in the unpatched Android stress run. Physical-device regression testing remains open.

## V7 local verification

On 29 December 2026 at `c55640a`, `pnpm worker:rehearse --pooled --capacity` ran the bundled Worker with a restricted PostgreSQL 18 login, a two-connection transaction pool and emulated storage. It checked the V7 departure list, reviewed stocktake data, receipt bytes and replay. The same run verified owner invitations, removal, session revocation and separate household rosters.

At the same checkpoint, `bash scripts/postgres-concurrency.sh` ran the API suite locally with PostgreSQL 18.7 enabled. All 615 tests passed with zero skips, including competing household writes, invitation redemption, session revocation and staged stocktake recovery. Both `pnpm db:recovery:verify` and `pnpm db:recovery:verify:pglite` passed. Each restored one session and two invitations from a snapshot, invalidated them while retaining the owner assignment, and detected missing and corrupt receipt media.

The separate [capacity fixture](../../scripts/transfer-capacity.mjs) used synthetic originals without purchases or pending work. Export took 4.946 s for 127,278,084 archive bytes across 243 chunks. The relay verified chunk and archive digests. After the fixture removed its original rows and objects, finalization took 10.243 s and restored all 15 originals (95,449,770 bytes) with matching sizes and digests. These timings exclude the relay. Adding a sixteenth original of the same size triggered HTTP 413 in 0.725 s and left no additional staged keys.

Keep the 128 MiB limit. Actual capacity depends on image sizes, processing copies, pending work and household history. Measure memory and end-to-end transfer time on the hosted deployment and target phones. Keep the paired database and media backup until the destination is verified.

## Follow-up · V6 local verification

The [staged transfer test](../../apps/api/src/household/__tests__/householdTransferTransport.test.ts) failed against the V5 writer on both targets. The original fresh-installation reproduction now restores one open session, one photo, one reviewed find, two proposals and zero movements. Both installations reject the second overlapping count with HTTP 409.

- PGlite and PostgreSQL 18 targets passed staged V6 import, including recovery after an older import, conflict rollback and repeat import. The streamed bytes matched the in-memory export. Tests include a removed historical item without a binding, a shared product referenced only by finds, an unrelated household, invalid references, inconsistent counts and conflicting group assignments. Applying twice left one movement of two pieces.
- The [local Worker rehearsal](../../scripts/worker-pilot-rehearsal.mjs) used a disposable PostgreSQL database and emulated R2. The 724,469-byte sample spanned two chunks. A restart after chunk one preserved progress. Finalization restored 8,192 proposal bindings and one find. A second finalization inserted zero rows. The overlapping count returned 409. The separate R2 rehearsal passed digest, retry and isolation checks.
- Sampling workerd processes every 350 ms during the full local rehearsal observed a maximum individual process RSS of 179,232 KiB. This includes runtime overhead and other scenarios. It cannot establish isolate heap usage, the true peak or hosted capacity. The sample reused a single small image. Test realistic accumulated media on the target runtime before changing limits.
- Upgrade the receiving API first. V2–V5 imports with sessions warn updated mobile clients about missing evidence. Only a fresh export from a source that still has the records can carry them forward. Logical V1 stays frozen. No migration is needed for the format change.

## Hosted readiness follow-up

A read-only Wrangler check on 27 December found an authenticated session. The configured pilot Worker was absent in the connected account. The inventory returned no matching pilot buckets or queues, and the checked-in Hyperdrive ID remains a placeholder. Recheck the intended account before provisioning. The plan requires PostgreSQL and leaves the provider open.

The local bundle previously returned a 500 with the disposable database name when connection establishment failed. The [Worker rehearsal](../../scripts/worker-pilot-rehearsal.mjs) now checks an unreachable database name, a protected request during the outage, bodyless HEAD responses, a missing migration and subsequent recovery. The [monitoring endpoints](../../README.md#local-worker-rehearsal) distinguish process health from database readiness. Actual hosted routing, database pooling, cache policy, R2 and queue behavior still require verification.

### Transaction pooling

The [optional pool rehearsal](../../scripts/worker-transaction-pool.mjs) used PostgreSQL 18 and PgBouncer 1.26.1 with two server connections. It forces [session reset after each transaction](https://www.pgbouncer.org/config.html#server_reset_query_always). A holdable cursor yielded a row inside a transaction and failed with PostgreSQL code `34000` after commit. This checks that the test can detect reliance on session state. The Worker login could neither create permanent tables in the public schema nor update migration records. Revoking its read access to migration records made readiness return 503. Restoring access returned readiness to 200.

The bundled Worker passed authenticated intake, restart, concurrent cooking, V6 review transfer and replay, duplicate protection, session revocation and queue recovery under these conditions. Keep migration access separate from runtime access. Streaming export needs temporary table access. Check the same flows with the intended [Hyperdrive transaction pool](https://developers.cloudflare.com/hyperdrive/concepts/connection-pooling/) before household use. The local reset policy deliberately stresses session assumptions and does not model hosted latency, query caching or provider limits.

## V6 capacity check

The [optional local rehearsal](../../scripts/transfer-capacity.mjs) ran against the bundled Worker, PostgreSQL 18 and emulated R2. The capacity household contained synthetic receipt sources with random bytes, no pending operations and no purchases. These sizes exercise media transfer independently of OCR and household ledger growth.

| Scenario | Local result |
|---|---|
| 15 distinct originals of 6,363,318 bytes | 95,449,770 original bytes became 127,278,061 archive bytes in 243 chunks. Export took 5.000 s. The relay verified chunk and archive digests. |
| Restore after removing the synthetic source rows and objects | Finalization took 14.762 s. All 15 rows were inserted and every recovered object matched its original size and SHA-256. These timings exclude the relay. The mobile request timeout is 20 s per call. |
| 16 originals | Base64 alone needs 135,750,784 bytes. The rejection and staging cleanup check took 10.607 s before the early size check and 0.535 s afterward. Both returned HTTP 413 with no extra staged keys. A regression test verifies rejection before the first byte or retained read, shared references counted once, and pending objects counted separately. |
| Memory | At 350 ms sampling intervals, maximum observed local workerd process RSS reached 458,448 KiB during export, 561,280 KiB during restore and 661,824 KiB over the whole run. The process also runs the emulator and storage. RSS cannot isolate Worker heap usage or establish a hosted limit. |

The pooled repeat with `pnpm worker:rehearse --pooled --capacity` transferred 127,278,057 bytes in 243 chunks and restored all 95,449,770 original bytes. Export took 2.437 s, finalization 6.476 s and the oversize rejection and cleanup check 0.590 s. The runs were independent local samples. They do not establish a performance advantage from pooling.

Keep the 128 MiB limit. Verify server request duration, isolate memory, accumulated household metadata and real mobile transfer on the target deployment. A household above the limit still needs the paired database and original media recovery set. An older archive or a smaller partial export cannot replace it.

## Original V5 reproduction

**Fail.** I streamed a V5 archive from an isolated PGlite household and restored it into a second installation with a separate media store. The source had an open stocktake, one retained observation and two photo proposals for the same overlap group. The normal found-item route accepted a two-piece Beans count against the first proposal. No stocktake was applied.

| Check | Source | Fresh restore |
|---|---:|---:|
| Stocktake sessions | 1 | 1 |
| Observations | 1 | 1 |
| Reviewed found items | 1 | 0 |
| Proposal-to-overlap records | 2 | 0 |
| Stock movements before the second request | 0 | 0 |
| Submit the other proposal without a client-supplied group | HTTP 409 | HTTP 200 |

This proves loss of reviewed work and different duplicate protection. It does **not** show a duplicate inventory movement. The [stocktake reader](../../apps/api/src/inventory/stocktakeRead.ts) needs found items and the [write route](../../apps/api/src/routes/inventory/stocktakeRoutes.ts) resolves overlap membership from the saved proposals. Photo bytes cannot recreate those decisions. Until repaired, retain the original installation and a verified paired database/media recovery set. Do not rely on V5 alone to move or retire a household with this evidence.

I compared the 45 application tables in a migrated disposable PostgreSQL 18 database with the 39 [frozen logical V1 tables](../../apps/api/src/household/householdBackupV1Schema.ts). [V5](../../apps/api/src/household/householdTransferBackup.ts) adds stocktake observations. Of the five remaining tables, sessions and external lookup caches should stay out. Public price observations are separate from paid history and require an explicit retention/portability decision. Neither [found items](../../apps/api/db/migrations/029_stocktake_found_items.sql) nor [photo proposal bindings](../../apps/api/db/migrations/031_stocktake_photo_proposal_provenance.sql) are in the V5 archive. The extra live column on V1 tables, enrichment ownership, already has a [provider-specific restore rule](../../apps/api/src/household/householdBackup.ts). Table coverage alone cannot prove semantic fidelity.

### Acceptance criteria from the audit

1. Turn the reproduction into a failing integration test. Include two households, a found-only linked product, an active item, a removed item, an overlap group and an older item with no group. Test the actual streamed route and the in-memory exporter.
2. Keep V1 frozen. Extend the versioned transfer contract for both tables, including counts, stable keys, scoped product dependencies and the original evidence links. Reject lost or foreign session, observation and product references. Preserve the [active overlap constraint](../../apps/api/db/migrations/030_stocktake_found_overlap_groups.sql). Do not reconstruct missing rows from photographs.
3. Validate before effects. Restore atomically in dependency order, detect conflicting destination rows, make identical import a no-op, and retain prior archive readers. A legacy archive cannot establish whether these records ever existed. Make that limitation visible. Upgrade readers before writers, including mobile validation and pending replay.
4. Check PGlite, PostgreSQL 18 and local Worker/R2. Require the same visible draft, 409 for the second proposal, zero ledger effects on import, one set of effects after explicit Apply and no duplicates on replay. Exercise interruption, resume, digest mismatch, rollback and a second import. Repeat size and memory checks with the extra rows.

## Roadmap position by feature

| Matrix | Current implementation and evidence | Remaining decision or verification |
|---|---|---|
| 1–2 · Foundation and UX | [Mobile shell](../../apps/mobile/App.tsx), scoped SQLite and Fastify services. Android is the tracked native target. | Test ordinary navigation and correction effort with both members. No iOS native acceptance. |
| 3–5 · Intake, OCR and review | Durable intake, partial confirmation, manual recovery, retry and duplicate review. Android ML Kit observation submission is opt-in. The [writer](../../apps/mobile/src/receipts/intake/createNativeReceiptSubmission.ts) emits v20 and [readers](../../packages/contracts/src/receiptOcr.ts) accept 1–20. Node macOS Vision is a distinct host path. | Check the HEIC original and JPEG processing copy on physical devices. Other converted formats retain only the processing copy. Keep PDF, sharing, multipart receipt lineage and retailer ingestion separate from single-photo recovery. Do not infer native iOS Vision from macOS results. |
| 6–8 · Product Intelligence | [Identity](../../apps/api/src/products/productAliases.ts), [migration 033](../../apps/api/db/migrations/033_global_gtin_identity.sql), package review, household USDA references, scoped label facts, [nutrient decisions](../../apps/api/src/products/nutritionEvidence.ts) and guarded corrections. Keenable results are references only. | Verify real variant, market, reformulation and provider rights. Complete wider barcode/GS1 evidence when justified. Stage 4 is experimental and Stage 5 household evaluation remains open. |
| 9 · Accounting and prices | [History](../../apps/mobile/src/screens/historyScreen.tsx) compares paid prices with source lines, checks confirmed sums and filters comparable increases. [Statistics](../../apps/mobile/src/statistics/statisticsOverview.tsx) compares completed months. | Validate usefulness on accumulated history. Read-only checks cover selected records. Advanced coupon attribution, returns, FX and promotion analysis remain separate work. |
| 10–11 · Inventory and freshness | Lot movements, undo, typed date clarification, location and multi-view stocktake are implemented. The [Kitchen record](groceries-app-feature-status-matrix.md#kitchen-implementation-update--2026-12-26) distinguishes local device checks from household use. | Verify V7 on the target installation. Measure drift, overlap, actual shelf changes and extra views required. |
| 12 · Sync | [Queue recovery](../../apps/mobile/src/offline/queuedChangesWorkflow.ts) reports pending, sending and failed changes. [SQLite discard](../../apps/mobile/src/localDb/outboxStore.ts) protects confirmations and rechecks the reviewed operation. | Exercise independent network loss, access changes and client upgrades. Manual product edits are online only. |
| 13 · Kitchen and cooking | Stock-aware previews, guarded lot draws, saved recipes, active dishes, assigned meals, closure and [batch evidence](../../apps/api/src/preparations/preparationEvidence.ts). Local recipe benchmarking used 30 generated recipes and 66 lots. | Kitchen steps 1–4 have implementation evidence. Step 5 still needs real dinner choices, corrections, time to choose and reconciliation. |
| 14 · Shopping | Explicit, minimum, depletion and recipe origins. [Cost estimates](../../apps/mobile/src/shopping/shoppingCost.ts) explain unsupported rows. [Suggestion controls](../../apps/mobile/src/shopping/shoppingSuggestions.tsx) last for one screen visit. | Confirm household value, coverage and duplicate handling. Persistent preferences, opt-in reminders and meal-plan generation remain later decisions. |
| 15 · Access and privacy | Bearer sessions, owner invitations, voluntary departure, owner removal and session revocation are implemented. [Worker bindings](../../apps/api/src/cloudflareWorker.ts) require authenticated access. Offline cold start is an independent Android opt-in. | Hosted expiry and revocation, provider consent and original retention, operational support and household trials of onboarding and member management before friends beta. |
| 16 · Portability and adapters | Database/media recovery and supported staged archive cases have local evidence. The V5 counterexample passes under V6 and V7 locally. Android V7 transfer has emulator evidence for queued purchases and receipt images. | Capacity, real hosted storage and physical pending-work transfer. Grocy remains optional. |
| 17 · Evaluation | [Corpus manifest](../../packages/testing/fixtures/p2-corpus.manifest.json) contains three development receipts. [Extraction records](../../packages/testing/fixtures/p2-extraction.runs.json) contain six entries across those three. [Matching runs](../../packages/testing/fixtures/p2-corpus.runs.json) is empty. | Zero held-out receipts and zero completed held-out runs. The gate remains 25–40 independently labelled receipts across 3–4 real retailer scopes. Neither package crops nor development extraction records count. |

The [first panel run](package-panel-mi-a3-2026-12-26.md) and [second run](package-panel-mi-a3-2026-12-27.md) explain why manual entry stays primary. The later Mi A3 run offered six values on three of 223 crops. Only one value was outside development. The two-phone Product Intelligence check used authenticated shell requests. It did not exercise the camera or the two app interfaces. Keep further OCR tuning deferred until a user-effort comparison is possible.

## Independent operation and release order

1. **Before transfer acceptance**, upgrade the receiving API first, export V7 and check former memberships and the restored stocktake review before Apply. Keep the 128 MiB cap visible. Sixteen 6,363,318-byte images require 135,750,784 base64 bytes before JSON, beyond 134,217,728 bytes. Test realistic accumulated history, peak memory and retained-original recovery before changing the cap.
2. **Before a hosted household pilot**, use the [local Worker rehearsal](../../README.md#local-worker-rehearsal) as the checklist. The [Worker entry](../../apps/api/src/workerEntry.ts) shares a ready Fastify router and binds a database context per request. The [transfer producer](../../apps/api/src/household/householdTransferBackup.ts) consumes snapshot cursors in a transaction. Local emulation cannot settle actual connection pooling, CPU, peak memory or latency. The [configuration](../../apps/api/wrangler.jsonc) still has a placeholder Hyperdrive ID. Run the [read-only pilot check](../../README.md#read-only-pilot-check) with two members and an outsider. Separately verify cache-disabled reads after writes, session revocation, both R2 buckets, [queue recovery](../runbooks/receipt-extraction-queue-recovery.md), transfer and restore on the authorized HTTPS endpoint. Test the actual deployed compatibility date.
3. **Keep hosting, database and inference separate.** The remediation proposal chose Neon as an initial managed PostgreSQL candidate. The code requires compatible PostgreSQL, not a Neon SDK. A managed pilot still needs an origin and verified pool behavior. Track database compute/storage and connections, Worker CPU/requests, queue retries, R2 retained bytes/operations and inference calls separately. No current hosted usage or cost threshold was measured. Keep free-tier eligibility unconfirmed until measured loads can be compared with the chosen providers’ quotas. Do not buy inference or add a vector database on the basis of this audit.
4. **When the household trial resumes**, run one real shop through review, pantry, dinner, meal and Shopping with two authenticated members. Check stock, prices and meal attribution independently after a lost response and restart. Compare recurring effort to manual entry. Keep full held-out scoring separate. Verify transfer on another installation before inviting friends.
5. **Before sharing this branch**, refresh the [branch comparison](#branch-verification) and isolate coherent changes while preserving author and dates. Check hosted CI on the published head and keep deployment and household acceptance separate.

## Verification ledger

| Evidence | Result and boundary |
|---|---|
| This audit · static inspection | Checked all four planning documents, the three implementation handoffs and original remediation checklist, tracked sources, manifest counts and migration/table coverage. No scorer, phone or dataset reruns. |
| This audit · manual correction concurrency | Reproduced a missing PostgreSQL case with a misleading zero skips. Added the dedicated target to [the CI runner](../../scripts/postgres-concurrency.sh) and made the [test](../../apps/api/src/products/__tests__/manualProductFields.test.ts) report its missing URL explicitly. With no URL, one PGlite pass and one explicit skip. All 11 distinct API test database environment keys are now exported. |
| This audit · disposable PostgreSQL 18.7 | Used the runner's setup and a focused selection of client, Hyperdrive adapter, migration, sync and manual-edit tests. 54 passed, zero skipped. This was not the full PostgreSQL job or a live Hyperdrive connection. |
| This audit · portable stocktake | The separate V5 PGlite round-trip assertion failed as recorded above. The passing suite did not cover this case. |
| This audit · workspace | Recursive type checking and dependency boundaries passed. |
| Prior local evidence | [27 December checkpoint](groceries-app-plan.md#household-sync-and-pilot-readiness--27-december-2026) records local Worker, transfer-store and paired restore rehearsals. No hosted deployment was performed. |
