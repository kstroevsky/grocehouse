# Groceries own app

P0 implementation for the own groceries application. It establishes the shared domain, versioned contracts, deterministic receipt fixtures, PostgreSQL ledger schema, mobile SQLite cache/outbox, API shell, and serial-pinned Android harness.

## P0 verification

```bash
corepack pnpm install
pnpm p0:verify
```

P0 defaults to a repo-local PGlite database so the PostgreSQL migrations can run without a system service. Set `DATABASE_URL=postgres://...` to run the same migration, seed, reset and smoke scripts against a PostgreSQL server. `docker compose up -d postgres` exposes the bundled PostgreSQL service on host port `15439` when Docker storage is available.

The Android wrapper defaults to the Mi A3 serial `08782d7d0baf` and rejects Samsung SM-S908 devices. A future S23 Ultra run must supply its serial explicitly with `TARGET_DEVICE=s23-ultra S23_SERIAL=...`.
