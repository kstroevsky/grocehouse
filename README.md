# Groceries own app

Groceries is a pnpm monorepo with a Fastify API and an Expo/React Native mobile app. PostgreSQL is the production database model, PGlite is the default local API database, and Expo SQLite owns durable device cache and offline work.

## Runtime ownership

- API startup follows `apps/api/src/server.ts -> createApiApp -> registerP1Routes -> feature route registrars`. `apps/api/src/db/client.ts` owns database sessions and transactions. `apps/api/src/db/migrate.ts` owns ordered server migrations.
- Mobile startup follows `apps/mobile/index.ts -> App.tsx`. Feature workflows own user actions, `apps/mobile/src/localDb` owns SQLite state and schema migration, and the offline replay path owns queued send/apply/acknowledgement behavior.
- `packages/contracts` owns shared runtime request schemas. `packages/domain` owns reusable pure domain rules. Mobile response types are maintained manually. API-client generation and wire-drift checking are currently unconfigured.
- Server data is authoritative. Mobile pantry and household data is a local projection plus durable pending operations needed for offline and retry behavior.

Detailed ownership and compatibility rules live in the [architecture guide](docs/ARCHITECTURE.md), [API and sync guide](docs/API_AND_SYNC.md), and [advanced reference](docs/ADVANCED_REFERENCE.md). Agent instructions start at [AGENTS.md](AGENTS.md).

For product scope and upcoming work, see the [feature matrix](docs/product-planning/groceries-app-feature-status-matrix.md), [development plan](docs/product-planning/groceries-app-plan.md#current-delivery-and-evidence-gates), and [architecture overview](docs/product-planning/own-app-architecture-review.md).

## Toolchain and install

CI pins Node `22.23.5` and pnpm `11.29.0`. Use the same versions locally when reproducing CI behavior.

```bash
corepack enable pnpm
pnpm install --frozen-lockfile
```

pnpm applies a [small Android patch](patches/expo-modules-core@3.0.30.patch) to Expo Modules Core 3.0.30. It synchronizes shared-object lookups during concurrent SQLite work. Rebuild the native app after installation. When upgrading Expo, check for [Expo PR 50939](https://github.com/expo/expo/pull/50939) or an equivalent fix and remove the patch once the installed version includes it. See the [verification results](docs/product-planning/roadmap-audit-2026-12-27.md#android-sqlite-statement-lifetime).

## Verification

Run the ordinary checks with the workspace toolchain.

```bash
pnpm typecheck
pnpm test
```

The dedicated PostgreSQL CI job also runs the following checks. Set `POSTGRES_TEST_ADMIN_URL` to the admin database of a **fresh disposable PostgreSQL 18 server**. The first script creates eleven databases, resets test schemas and requires zero skipped API tests. Discard the server after the run. The second command starts and removes its own Docker container for database and receipt-media recovery.

```bash
bash scripts/postgres-concurrency.sh
pnpm db:recovery:verify
```

`pnpm p0:verify` is a reset-oriented development workflow. It runs typecheck and tests, rewrites generated fixtures, resets the selected database, migrates, seeds and smokes it, then checks the configured Android device. Use it with a disposable database and device setup intended for that workflow.

## Running the applications

Start the API with this command.

```bash
pnpm --filter @groceries/api start
```

The API listens on `127.0.0.1:4310` by default.

Start the Expo development client with this command.

```bash
pnpm --filter @groceries/mobile start
```

Tracked native sources currently cover Android. The mobile package exposes both `android` and `ios` commands. The iOS native-project and supported distribution policy still need an explicit product/release decision. The application is pre-beta, so the project does not currently promise backwards compatibility with earlier installed builds.

## Environment configuration

| Variable | Owner | Current behavior |
| --- | --- | --- |
| `DATABASE_URL` | API | Defaults to repo-local `pglite:.pglite/p0`. Use a PostgreSQL URL for PostgreSQL-backed development and migration checks. |
| `HOST` | API | Defaults to `127.0.0.1`. |
| `PORT` | API | Defaults to `4310`. |
| `GROCERIES_TRUSTED_NETWORK` | API | Required as `true` or `1` before binding `HOST` to a non-loopback address. Non-loopback mode requires explicit household/member headers and disables the headerless legacy fallback. Use this only for bounded trusted-network pre-beta testing. Independent shared deployment uses authenticated sessions over HTTPS. |
| `GROCERIES_RECEIPT_MEDIA_DIR` | API | Overrides the durable retained-receipt media root. API processes that share a database must use the same media root. |
| `RECEIPT_INFERENCE_ENDPOINT` | API / Cloudflare Worker | Optional receipt extraction endpoint. On macOS, local Vision OCR runs first and remote inference is the fallback. On other Node platforms, remote inference is primary. Both runtimes send retained image bytes as `application/octet-stream`, cap response bodies at 1 MiB and validate the receipt-draft JSON response. Configure it with the provider and parser-version values. |
| `RECEIPT_INFERENCE_PROVIDER` | API / Cloudflare Worker | Provider identity stored with each extraction attempt. Required when the receipt inference endpoint is configured. |
| `RECEIPT_INFERENCE_MODEL` | API / Cloudflare Worker | Optional model identifier stored with each extraction attempt. |
| `RECEIPT_INFERENCE_PARSER_VERSION` | API / Cloudflare Worker | Parser version stored with each extraction attempt. Required when the receipt inference endpoint is configured. |
| `RECEIPT_INFERENCE_TIMEOUT_MS` | API / Cloudflare Worker | Optional positive request timeout. Defaults to 30 seconds and is capped at 300 seconds. A processing claim becomes recoverable after 360 seconds. |
| `RECEIPT_INFERENCE_TOKEN` | API / Cloudflare Worker | Optional bearer credential for the receipt inference endpoint. |
| `STOCKTAKE_VLLM_CHAT_COMPLETIONS_ENDPOINT` | API / Cloudflare Worker | Optional OpenAI-compatible chat-completions endpoint for stocktake multi-view analysis. The Node API also shares it with grouped receipt-recovery photo detection. Configure it together with `STOCKTAKE_VLLM_MODEL`. |
| `STOCKTAKE_VLLM_MODEL` | API / Cloudflare Worker | Model identifier sent to the configured stocktake photo-inference endpoint. The Node API also uses it for grouped recovery-photo detection. |
| `STOCKTAKE_VLLM_REQUEST_TIMEOUT_MS` | API / Cloudflare Worker | Optional positive request timeout for stocktake photo inference. The Node API also applies it to grouped recovery-photo detection. Both analyzers default to 120 seconds. |
| `STOCKTAKE_VLLM_API_KEY` | API / Cloudflare Worker | Optional bearer credential for stocktake photo inference. The Node API also uses it for grouped recovery-photo detection. |
| `RECOVERY_PHOTO_INFERENCE_ENDPOINT` | Cloudflare Worker | Optional OpenAI-compatible chat-completions endpoint for grouped receipt-recovery photo detection in the Worker runtime. Configure it together with `RECOVERY_PHOTO_INFERENCE_MODEL`. |
| `RECOVERY_PHOTO_INFERENCE_MODEL` | Cloudflare Worker | Model identifier sent to the Worker recovery-photo inference endpoint. Required when Worker recovery-photo inference is enabled. |
| `RECOVERY_PHOTO_INFERENCE_TIMEOUT_MS` | Cloudflare Worker | Optional positive Worker recovery-photo request timeout. Defaults to 120 seconds. |
| `RECOVERY_PHOTO_INFERENCE_TOKEN` | Cloudflare Worker | Optional bearer credential for the Worker recovery-photo inference endpoint. |
| `USDA_FDC_API_KEY` | API | Optional USDA FoodData Central provider credential. |
| `OPENFOODFACTS_CONTACT` | API | Optional contact string used in Open Food Facts requests. |
| `EXPO_PUBLIC_API_BASE_URL` | Mobile | Defaults to `http://127.0.0.1:4310` for local development. Release mobile code rejects configured non-loopback `http://` endpoints. Use `https://` for remote release endpoints. |
| `EXPO_PUBLIC_RECEIPT_OCR_SUBMISSION` | Android | Set to `1` only with v20-compatible readers to enable native receipt submissions. Existing queued commands retain their replay path. |
| `EXPO_PUBLIC_GROCERIES_OFFLINE_SESSION` | Android | Set to `1` to allow a previously validated, unexpired session for this API base to start after a network failure or timeout. |
| `EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS` | Mobile | Set to `true` to require an authenticated household session before mounting household state. This is only a mode flag and must never contain a credential. |
| `EXPO_PUBLIC_GROCERIES_HOUSEHOLD_ID` | Mobile | Legacy development household identifier used only when authenticated sessions are disabled. Configure it together with the member identifier. |
| `EXPO_PUBLIC_GROCERIES_MEMBER_ID` | Mobile | Legacy development member identifier used only when authenticated sessions are disabled. Configure it together with the household identifier. |

Android release bundles track `EXPO_PUBLIC_*` environment settings, Expo environment switches, `NODE_ENV` and app-local dotenv files as Gradle inputs. Changing the OCR flag should rerun `:app:createBundleReleaseJsAndAssets` on an incremental build. See the [verified flag switch](docs/product-planning/roadmap-audit-2026-12-27.md#android-transfer-with-saved-ml-kit-observations).

The API can issue and revoke bounded household sessions and derives the household/member identity from the bearer token. With authenticated sessions enabled, the mobile app accepts a one-time invitation or operator-issued session token through the connect screen, validates it through `GET /session`, stores the token and derived identity with `expo-secure-store`, and sends only `Authorization: Bearer ...` on protected requests. Do not put bearer tokens in any `EXPO_PUBLIC_*` variable or plaintext mobile storage. The household/member environment identifiers remain a development fallback when authenticated sessions are disabled.

Headerless API requests use fixed legacy IDs only on loopback binds. A non-loopback bind still fails at startup unless `GROCERIES_TRUSTED_NETWORK=true` or `1` is explicitly configured. That trusted-network escape hatch is for bounded pre-beta testing while the API is served over HTTP. Release mobile code requires HTTPS for configured non-loopback endpoints. Android release builds also set `usesCleartextTraffic=false` by default. An isolated release-style QA package can enable local cleartext with `-PgrocehouseAllowCleartextRelease=true` together with a non-empty `-PgrocehouseApplicationIdSuffix=.qa...`. Gradle requires the isolated application ID suffix whenever release cleartext is enabled. Independent shared deployment still needs a deployed HTTPS endpoint plus retained-media and end-to-end workflow evidence.

### Invite a new household member

Apply migrations through 036 and enable authenticated sessions. The first member of a newly created household is the owner. For an existing household or a fresh installation restored from a portable archive, the operator must designate a current member once. Use the actual IDs with the intended database.

```sh
pnpm --filter @groceries/api household:set-owner -- home-a member-alex
```

1. The signed-in owner opens **Kitchen → Household → Show members**, enters a new member’s name and selects **Create invitation**.
2. Select **Share invitation** and send the code privately. Only the initial response contains the code. Switching apps hides it, even if the request finishes after you return. If you lose the code, refresh the roster, cancel the pending invitation and create another. One new-member invitation can be active at a time.
3. On the other phone, paste the code in **Connect household**, review the names and choose **Join household**. The code expires after 24 hours. Acceptance creates a new member with a 30-day session and access to shared history and photos.

Changing owners cancels the former owner’s outstanding invitation. Cancellation cannot remove someone who has already joined. Contact the operator for device recovery and session revocation.

### Leave a household or remove a member

In **Kitchen → Household → Show members**, a signed-in non-owner can choose **Leave household**. The owner can choose **Remove** next to another member. Review the name and confirm. If there is no designated owner, assign one first. An owner must transfer ownership through the operator before leaving.

Finish receipts and transfers and sync outstanding changes first. Leaving checks this device for unfinished work. Removing someone remotely cannot check their phone. Departure ends their sessions and pending device invitations for this household. It keeps historical attribution and does not erase offline files. A new invitation creates a new identity. For a lost phone, use session recovery instead.

### Sign out other sessions

From a trusted signed-in phone, open **Kitchen → Household → Check other sessions**. Review the count and choose **Sign out my other sessions** or **Keep sessions**. A change to the reviewed sessions requires another check. If a reply is lost, check again to see what remains active.

The action revokes only your other active sessions in this household. It keeps this session, other household members, invitations and your access to other households unchanged. Phones using the same token share one session. If a lost phone uses that token, if you have no trusted session left, or if an invitation may have leaked, use [operator recovery](#operator-managed-household-access). Revocation blocks future authenticated server requests. It cannot erase local data or prevent previously enabled offline startup while a cached session remains unexpired.

### Operator-managed household access

Use a migrated database and a trusted operator terminal. Set `DATABASE_URL` to the intended direct database before running these commands. The examples create a new home and two distinct members. Use unique IDs, even when two people share a display name.

```sh
pnpm --filter @groceries/api household:create -- home-a member-alex Alex "Shared home"
pnpm --filter @groceries/api household:add-member -- home-a member-sam Sam
pnpm --filter @groceries/api household:invite -- home-a member-alex 168
```

Creating a household also enrolls its first member. Duplicate identifiers and missing households fail atomically. An operator can issue one invitation per enrolled member at a time. Send the code privately. Anyone who obtains it can claim that member’s access. Never put it in a link, issue, build variable or log.

On the phone, paste the code in **Connect household**, choose **Review invitation**, check the household and member names, then select **Join household**. Check **Kitchen → Household → Show members** for the roster. A code expires after 24 hours. The last argument above sets the resulting device session lifetime in hours (1–720). Direct issuance through `pnpm --filter @groceries/api session:issue -- home-a member-alex 24` remains available for older clients.

If joining is interrupted, retry online to recover a session that may have been accepted. After a restart, **Retry saved session** checks the server without using the invitation again. **Cancel join** forgets the pending credential on this phone and asks the server to invalidate it. If the invitation was already accepted, the member stays in the household and may need a new device invitation. If cancellation is unconfirmed, check access from a trusted device or contact the operator.

- To withdraw an unused invitation, run `pnpm --filter @groceries/api household:cancel-invite -- home-a member-alex`. Existing sessions keep working. Issuing another invitation also replaces a pending one.
- If a code may already have been used or a member needs all sessions revoked, run `pnpm --filter @groceries/api session:revoke-member -- home-a member-alex`. This cancels pending invitations and revokes all active sessions for that member in that household. Reissue access for trusted devices. Membership and history remain intact.

Revocation cannot wipe offline data or invalidate legacy development headers. Use authenticated sessions on shared deployments.

## Local Worker rehearsal

Run `pnpm worker:rehearse` with Docker running. It builds the Wrangler deployment bundle locally, starts an isolated PostgreSQL 18 container, applies the checked-in migrations and runs the bundle in workerd with temporary R2 storage. It ignores the configured application database. The test creates two household members and an outsider. It exercises authenticated multipart intake, restart and retry, explicit review, concurrent cooking, transfer integrity and session revocation. It uploads a synthetic HEIC original and JPEG processing copy, retries after a restart, rejects a changed original and verifies that V7 import restores both deleted objects byte for byte. Camera capture and conversion require separate phone checks. It also [simulates receipt extraction outages](docs/runbooks/receipt-extraction-queue-recovery.md#local-rehearsal) through both queues and verifies recovery from quarantine. No account or inference provider is required. Run `node scripts/transfer-r2-rehearsal.mjs` for conflicting chunks, corrupted archives and retained-media checks.

Run `pnpm worker:rehearse --pooled` to check the same workflows with a restricted database login and a two-connection [transaction pool](scripts/worker-transaction-pool.mjs). This mode downloads PgBouncer from the Alpine package repository inside the disposable container. Migrations and fixture setup use the direct administrator connection. The Worker uses the pool, which clears session state after each transaction. This deliberately tests the loss of cursors held past commit. Verify pooling again on the intended [Hyperdrive deployment](https://developers.cloudflare.com/hyperdrive/concepts/connection-pooling/).

Run `pnpm worker:rehearse --capacity` or `pnpm worker:rehearse --pooled --capacity` with about 100 MB of synthetic originals. The [capacity check](scripts/transfer-capacity.mjs) relays one chunk at a time, removes only the synthetic originals and rows in the disposable fixture, restores them from the archive and checks each digest. It also checks that a sixteenth large original triggers HTTP 413 without leaving new staged objects. See the [local measurements](docs/product-planning/roadmap-audit-2026-12-27.md#v7-local-verification).

Wrangler starts [workerEntry.ts](apps/api/src/workerEntry.ts). Fastify must finish registering routes at module startup because its router generates functions. Database connections are scoped to individual requests. The [Node HTTP bridge](https://developers.cloudflare.com/workers/runtime-apis/nodejs/http/) passes requests to the shared router. The Fastify injection adapter remains available for Node integration tests.

For monitoring, use the exact paths below without query parameters. Both accept GET and HEAD.

- `/health` checks the running HTTP router. It stays available during database outages.
- `/ready` checks database access and the required migration names. A failed connection, failed query or missing migration returns 503 without database error details. Readiness responses disable HTTP caching. Check R2, queues, session revocation and write visibility separately.

The installed workerd supports compatibility dates through 2026-11-17. Both rehearsals use that date locally. The deployment config targets 2026-11-28. Before the hosted pilot, replace the placeholder Hyperdrive ID in the deployment configuration and verify the binding has [query caching disabled](https://developers.cloudflare.com/hyperdrive/concepts/query-caching/). Session revocation and pantry reads after writes require current data. Verify the same scenarios against the intended HTTPS endpoint, managed PostgreSQL pool, R2 buckets and [deployed queues](docs/runbooks/receipt-extraction-queue-recovery.md). Local runs do not establish hosted behavior.

## Read-only pilot check

After deployment, set `GROCERIES_PILOT_ORIGIN` to the trusted HTTPS origin of the pilot API, with no path or query. Run `pnpm worker:check`. It checks the service identity and PostgreSQL readiness, then verifies that anonymous requests to `/session` and `/household/members` return 401. All responses must specify `Cache-Control: no-store`. The check uses GET requests and refuses redirects.

For authenticated checks, privately supply three distinct, unexpired pilot session tokens through the environment and rerun the command. Use `GROCERIES_PILOT_FIRST_TOKEN` and `GROCERIES_PILOT_SECOND_TOKEN` for different members of one household, and `GROCERIES_PILOT_OUTSIDE_TOKEN` for a member of a separate household. Keep tokens out of shell history, reports and version control. The first two members must see the same member IDs and the third must see a disjoint roster. Omitting all three runs only the public checks.

This check creates no accounts or test data. Verify writes, revocation, media, queues and two-phone behavior separately.

## Cloudflare receipt extraction queue

The Worker publishes receipt extraction jobs to `grocehouse-receipt-extraction-pilot`. Its consumer processes one message per batch so a failed receipt does not cause unrelated receipts to be retried with it. A thrown extraction error leaves the message unacknowledged. Cloudflare redelivers it up to three times with a default 60-second retry delay. A duplicate delivery that finds an active extraction is explicitly delayed for 365 seconds, allowing the 360-second processing recovery threshold to pass. Completed intakes are acknowledged without running extraction again.

After the primary queue retries are exhausted, Cloudflare routes the message to `grocehouse-receipt-extraction-pilot-dlq`. The same Worker consumes this queue and retries extraction with its own bounded policy. Messages that still fail move to the terminal `grocehouse-receipt-extraction-recovery-dlq`, which has no consumer and requires operator review. Cloudflare's default retention is four days on Workers Paid and 24 hours on Workers Free. Confirm the target account's configured retention and review terminal messages before they expire. The inspection and replay procedure is in [the receipt extraction queue recovery runbook](docs/runbooks/receipt-extraction-queue-recovery.md). See the Cloudflare documentation for [queue retries](https://developers.cloudflare.com/queues/configuration/batching-retries/) and [dead-letter queues](https://developers.cloudflare.com/queues/configuration/dead-letter-queues/).

## Offline state and compatibility

The mobile SQLite schema is currently version `9`. Durable outbox rows are scoped to household/member identity and survive restart for replay. Receipt sessions and local household/cache projections use the same local database ownership boundary.

Before upgrading a pre-beta installation, finish interrupted household transfers and keep the original archive. If either ID contains a colon, older transfer records cannot prove who owns them. Version 9 preserves the files but does not automatically resume those transfers. Select the original archive again for import or start a fresh export. See [local transfer ownership](docs/API_AND_SYNC.md#local-transfer-ownership).

Receipt and recovery images selected on mobile are copied into app document storage before their durable outbox/session reference is created. Those local copies are transport staging files. Successful replay releases them only after the durable outbox row is cleared, and explicit discard removes the durable row before local cleanup. They are not part of the server backup set.

`apps/mobile/src/localDb/__tests__/fixtures/v2-source-history.sql` freezes a schema-and-queue sample derived from Git commit `f824df82223a6094c13e0c7a5f477c478083532d`, where the mobile database schema was version `2`. Treat it as source-history characterization evidence. Because the application is pre-beta, earlier installed builds are not a supported compatibility target. Preserve migration and replay tests that protect current durable data, and establish an explicit installed-client support horizon before beta or any release that promises upgrade compatibility.

## Database and backups

**Household transfer.** V7 records former members and includes reviewed stocktake finds and photo overlap groups. Upgrade the receiving API before exporting. Use a fresh V7 export from the original household when possible. V2–V5 cannot recover those decisions. Keep the installation and paired database/media recovery set until the restored household is verified. See the [transfer audit](docs/product-planning/roadmap-audit-2026-12-27.md).

Apply migrations through `036_household_departures.sql` before starting the updated API. Migration `033_global_gtin_identity.sql` checks equivalent global barcode representations across product IDs. If `products_global_gtin_unique` fails, keep writers stopped and review the conflicting records against package evidence before retrying. Preserve both IDs and their histories. Never merge by name or price. Set `OPENFOODFACTS_CONTACT` to an operator contact for shared deployments.

### Recover a household on a fresh server

For an existing destination membership, use normal authenticated import. On a new installation, recreating the same names manually gives different creation and join times. Use the original **V6 or V7** archive to establish the exporting identity first.

1. Save the SHA-256 shown on the exporting phone and keep it separate from the archive. Confirm the household ID and exporting member ID against trusted enrollment records. Verify the source and ownership independently. A checksum alone cannot identify the sender.
2. On the destination, migrate the intended database through 036. Keep the installation private until recovery is complete. Set `DATABASE_URL` to the destination and run the following from the repository root with the actual values.

```sh
pnpm --filter @groceries/api household:prepare-restore -- "$HOUSEHOLD_ID" "$MEMBER_ID" "$ARCHIVE_PATH" "$EXPECTED_SHA256"
pnpm --filter @groceries/api household:invite -- "$HOUSEHOLD_ID" "$MEMBER_ID" 24
```

3. Preparation creates only the original household, exporting member and membership. It refuses existing IDs. If the identity already exists, verify it before continuing. Never reset a conflicting database to make an import pass.
4. Send the invitation privately to the exporting member. On the destination app, join and use **Kitchen → Household → Import household archive** with the same file. Check the roster, pending work, retained media and stock before retiring the source. If import is interrupted, resume in the app.
5. Assign the [verified owner](#invite-a-new-household-member) explicitly after import and issue new access for other members. The portable archive carries no credentials or owner privileges.

### Database and media recovery

PGlite is the default local API database. For a complete PGlite recovery point, stop API writers, archive the PGlite data directory, and archive the matching retained receipt-media root.

```bash
export RECOVERY_DIR=/secure/grocehouse-recovery
mkdir -p "$RECOVERY_DIR"
pnpm db:backup:pglite "$RECOVERY_DIR/pglite-data.tgz"
tar -C "$GROCERIES_RECEIPT_MEDIA_DIR" -cf "$RECOVERY_DIR/receipt-media.tar" .
```

Restore into a new empty PGlite data directory, restore the matching media archive into an empty media root, then apply any migrations added after the archive was created.

```bash
pnpm db:restore:pglite "$PGLITE_DUMP" "$RECOVERY_PGLITE_DIR"
mkdir -p "$RECOVERY_MEDIA_DIR"
tar -C "$RECOVERY_MEDIA_DIR" -xf "$RECOVERY_MEDIA_ARCHIVE"
DATABASE_URL="pglite:$RECOVERY_PGLITE_DIR" pnpm db:migrate
```

Use the bundled PostgreSQL service with these commands.

```bash
docker compose up -d postgres
export DATABASE_URL=postgres://groceries:groceries@127.0.0.1:15439/groceries
pnpm db:migrate
```

Create a verified custom-format PostgreSQL backup with this command.

```bash
pnpm db:backup
```

The command writes a private timestamped archive under `backups/` unless another directory is passed. A complete recovery set also needs the retained receipt-media root named by `GROCERIES_RECEIPT_MEDIA_DIR`. Every API process that shares one database must mount that same durable root with filesystem semantics that support atomic hard-link publication. Per-instance local media roots can create database references that another API process cannot read. Quiesce API writers while taking the paired database and media snapshots so both represent one recovery point.

```bash
export RECOVERY_DIR=/secure/grocehouse-recovery
mkdir -p "$RECOVERY_DIR"
bash scripts/db-backup.sh "$RECOVERY_DIR"
tar -C "$GROCERIES_RECEIPT_MEDIA_DIR" -cf "$RECOVERY_DIR/receipt-media.tar" .
```

Restore the database archive into an empty PostgreSQL database, restore the matching media archive into an empty media root, then apply any migrations added after the archive was created. Verify the recovered target before routing application traffic to it.

```bash
pg_restore --exit-on-error --no-owner --no-acl --dbname "$RECOVERY_DATABASE_URL" "$RECOVERY_DUMP"
mkdir -p "$RECOVERY_MEDIA_DIR"
tar -C "$RECOVERY_MEDIA_DIR" -xf "$RECOVERY_MEDIA_ARCHIVE"
DATABASE_URL="$RECOVERY_DATABASE_URL" pnpm db:migrate
```

### Invalidate access after a full database restore

A database snapshot can bring back sessions and invitations withdrawn after the snapshot. Keep the recovered API and queue workers offline. Complete migrations on the restore target, verify the media, and set `RECOVERY_DATABASE_URL` to the **isolated destination**. For PGlite use `pglite:` followed by the absolute path of the restored directory. For PostgreSQL use a direct URL with an explicit database name. Keep `DATABASE_URL` pointing to the original database for the comparison check.

1. Run `pnpm db:recovery:access` to inspect counts of active sessions, outstanding invitation records and owner assignments. This is the default, read-only action.
2. Independently confirm the destination. The command rejects the configured database and common URL or path aliases, but cannot distinguish every DNS alias, proxy or connection pool.
3. On the isolated destination only, run `pnpm db:recovery:access --invalidate`. This revokes all unrevoked sessions and cancels all invitations, including prepared claims, across **every household** in one transaction. Run the inspection again and verify zero sessions and invitations.
4. Reconcile owners, memberships and departures against trusted records of changes since the snapshot. Invalidation preserves the snapshot’s identity records. Reissue access only to verified members. Enable authenticated sessions before routing traffic. Offline copies on devices cannot be erased by this command.

Do not repeat invalidation after issuing new credentials. It would also revoke them. This procedure applies to full database restores. Portable household transfers exclude access credentials.

The server media namespace is content-addressed and currently has no automatic garbage collection. A process interruption or a race after filesystem publication and before the database reference commits can leave an unreferenced object. Do not delete unreferenced digests by age alone. Any future reconciliation must compare database references, allow a grace window for in-flight writers, and preserve shared duplicate content.

The logical household backup API has a 4 MiB payload envelope. Backups within that envelope can be exported, validated and imported through the household backup routes. Larger households receive HTTP 413 guidance to use the recovery procedure for the active database kind plus retained receipt media. The v1 logical payload remains unchanged.

Run both disposable recovery rehearsals with these commands. Both use disposable databases and media directories. They demonstrate that restoring an older snapshot revives revoked credentials, invalidate them on the isolated target, and check owner and departure records, ledger state, and missing or corrupt media. The PostgreSQL rehearsal also upgrades a schema-020 archive through the current migrations.

```bash
pnpm db:recovery:verify:pglite
pnpm db:recovery:verify
```

The round-two audit's `INSTALL.md` checklist came from the external template used during the audit. Project-specific working guidance now lives in the root and scoped `AGENTS.md` files plus the documents linked above.

The second refactor round is closed under the pre-beta policy. Its scope and evidence remain available in the [round-two plan](docs/round-2-refactor.md) and [verification record](docs/round-2-verification.md#review-disposition).
