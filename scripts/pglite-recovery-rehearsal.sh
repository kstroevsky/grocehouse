#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
scratch_dir="$(mktemp -d)"

cleanup() {
  rm -rf "$scratch_dir"
}
trap cleanup EXIT

source_db="$scratch_dir/source-db"
target_db="$scratch_dir/target-db"
source_url="pglite:$source_db"
target_url="pglite:$target_db"
source_media="$scratch_dir/source-media"
target_media="$scratch_dir/target-media"
missing_media="$scratch_dir/missing-media"
corrupt_media="$scratch_dir/corrupt-media"
database_archive="$scratch_dir/pglite-data.tgz"
media_archive="$scratch_dir/receipt-media.tar"
mkdir -p "$source_media" "$target_media" "$missing_media" "$corrupt_media"

run_rehearsal() {
  pnpm --filter @groceries/api exec tsx src/testing/recoveryRehearsal.ts "$@"
}

cd "$repo_root"
DATABASE_URL="$source_url" pnpm --filter @groceries/api db:migrate
run_rehearsal seed-current "$source_url" "$source_media" pglite

DATABASE_URL="$source_url" pnpm db:backup:pglite "$database_archive"
tar -C "$source_media" -cf "$media_archive" .

pnpm db:restore:pglite "$database_archive" "$target_db"
tar -C "$target_media" -xf "$media_archive"
DATABASE_URL="$target_url" pnpm --filter @groceries/api db:migrate
run_rehearsal revoke-after-snapshot "$source_url" "$source_media" pglite
run_rehearsal verify-restored-access "$target_url" "$target_media" pglite
DATABASE_URL="$source_url" RECOVERY_DATABASE_URL="$target_url" pnpm db:recovery:access
DATABASE_URL="$source_url" RECOVERY_DATABASE_URL="$target_url" pnpm db:recovery:access --invalidate
run_rehearsal verify-current "$target_url" "$target_media" pglite

tar -C "$missing_media" -xf "$media_archive"
run_rehearsal verify-media-missing "$target_url" "$missing_media" pglite
tar -C "$corrupt_media" -xf "$media_archive"
run_rehearsal verify-media-corrupt "$target_url" "$corrupt_media" pglite

printf 'PGlite plus receipt-media recovery rehearsal passed.\n'
