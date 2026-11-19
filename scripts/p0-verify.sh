#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
export DATABASE_URL="${DATABASE_URL:-pglite:$ROOT_DIR/.pglite/p0}"

pnpm typecheck
pnpm test
pnpm fixtures:write
pnpm db:reset
pnpm db:migrate
pnpm db:seed
pnpm db:smoke
bash scripts/android-target.sh get-state

echo "P0 verification passed"
