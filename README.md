# Groceries own app

P0 implementation for the own groceries application. It establishes the shared domain, versioned contracts, deterministic receipt fixtures, PostgreSQL ledger schema, mobile SQLite cache/outbox, API shell, and serial-pinned Android harness.

## P0 verification

```bash
corepack pnpm install
pnpm p0:verify
```

P0 defaults to a repo-local PGlite database so the PostgreSQL migrations can run without a system service. Set `DATABASE_URL=postgres://...` to run the same migration, seed, reset and smoke scripts against a PostgreSQL server. `docker compose up -d postgres` exposes the bundled PostgreSQL service on host port `15439` when Docker storage is available.

The Android wrapper defaults to the Mi A3 serial `08782d7d0baf` and rejects Samsung SM-S908 devices. A future S23 Ultra run must supply its serial explicitly with `TARGET_DEVICE=s23-ultra S23_SERIAL=...`.

## PostgreSQL backups

Create a verified custom-format backup of the Compose PostgreSQL database with:

```bash
pnpm db:backup
```

The command writes a private, timestamped archive under `backups/` and checks that PostgreSQL can read its archive catalog. Pass a directory as the first argument to store the archive elsewhere.

To verify a backup restore, create an empty database and restore the archive into it:

```bash
docker compose exec -T postgres createdb -U groceries groceries_restore_test
docker compose exec -T postgres pg_restore -U groceries -d groceries_restore_test --no-owner --no-acl < backups/<backup-file>.dump
```

The restore target must be an empty database. Keep copies of important backups outside the machine that hosts Docker.
