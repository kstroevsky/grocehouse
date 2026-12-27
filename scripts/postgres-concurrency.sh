#!/usr/bin/env bash
set -euo pipefail

# Run against a disposable PostgreSQL server. The API tests reset schemas in
# their assigned databases, so these databases must not contain user data.
: "${POSTGRES_TEST_ADMIN_URL:?Set POSTGRES_TEST_ADMIN_URL to a disposable PostgreSQL admin database URL}"

pnpm --filter @groceries/api exec node -e '
const { Client } = require("pg");
const databases = ["txn", "migrations", "household", "recovery", "stocktake", "inventory", "freshness", "safe_writes", "recipe_cooking", "minimum_stock", "manual_fields"];

(async () => {
  const client = new Client({ connectionString: process.env.POSTGRES_TEST_ADMIN_URL });
  await client.connect();
  try {
    const versionResult = await client.query("SHOW server_version_num");
    const versionNumber = Number(versionResult.rows[0]?.server_version_num);
    if (!Number.isSafeInteger(versionNumber) || Math.floor(versionNumber / 10000) !== 18) {
      throw new Error(`PostgreSQL 18 is required for integration tests, found ${versionResult.rows[0]?.server_version_num ?? "unknown"}`);
    }
    console.log(`PostgreSQL ${versionNumber} integration target confirmed.`);
    for (const database of databases) {
      await client.query(`CREATE DATABASE "${database}"`);
    }
  } finally {
    await client.end();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
'

database_url() {
  node -e 'const url = new URL(process.argv[1]); url.pathname = `/${process.argv[2]}`; process.stdout.write(url.toString())' \
    "$POSTGRES_TEST_ADMIN_URL" "$1"
}

export GROCERIES_TRANSACTION_POSTGRES_URL="$(database_url txn)"
export GROCERIES_MIGRATION_POSTGRES_URL="$(database_url migrations)"
export GROCERIES_HOUSEHOLD_POSTGRES_URL="$(database_url household)"
export GROCERIES_RECOVERY_POSTGRES_URL="$(database_url recovery)"
export GROCERIES_STOCKTAKE_TEST_DATABASE_URL="$(database_url stocktake)"
export GROCERIES_INVENTORY_TEST_DATABASE_URL="$(database_url inventory)"
export GROCERIES_LOT_FRESHNESS_TEST_DATABASE_URL="$(database_url freshness)"
export GROCERIES_SAFE_WRITES_POSTGRES_URL="$(database_url safe_writes)"
export GROCERIES_RECIPE_COOKING_TEST_DATABASE_URL="$(database_url recipe_cooking)"
export GROCERIES_MANUAL_FIELD_POSTGRES_URL="$(database_url manual_fields)"
export GROCERIES_MINIMUM_STOCK_TEST_DATABASE_URL="$(database_url minimum_stock)"

DATABASE_URL="$GROCERIES_TRANSACTION_POSTGRES_URL" pnpm --filter @groceries/api db:migrate

cd apps/api
test_log="$(mktemp)"
trap 'rm -f "$test_log"' EXIT
node --import tsx --test --test-concurrency=1 $(find src -type f -name '*.test.ts' -print | sort) 2>&1 | tee "$test_log"

skipped_count="$(awk '/^# skipped / { count = $3 } END { print count }' "$test_log")"
if [[ "$skipped_count" != "0" ]]; then
  printf 'Expected zero skipped API tests in the PostgreSQL run, found %s.\n' "${skipped_count:-unknown}" >&2
  exit 1
fi
