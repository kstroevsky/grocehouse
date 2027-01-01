#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
scratch_dir="$(mktemp -d)"
container_name="grocehouse-recovery-rehearsal-$$"

cleanup() {
  docker rm -f "$container_name" >/dev/null 2>&1 || true
  rm -rf "$scratch_dir"
}
trap cleanup EXIT

docker run --rm -d \
  --name "$container_name" \
  -e POSTGRES_USER=groceries \
  -e POSTGRES_PASSWORD=groceries \
  -e POSTGRES_DB=postgres \
  -p 127.0.0.1::5432 \
  postgres:18-alpine >/dev/null

ready=0
for _ in {1..30}; do
  if docker exec \
    -e PGPASSWORD=groceries \
    "$container_name" \
    psql -h 127.0.0.1 -U groceries -d postgres -v ON_ERROR_STOP=1 -Atqc 'SELECT 1' \
    >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 1
done
if [[ "$ready" != "1" ]]; then
  docker logs "$container_name" >&2
  exit 1
fi

server_version="$(docker exec \
  -e PGPASSWORD=groceries \
  "$container_name" \
  psql -h 127.0.0.1 -U groceries -d postgres -v ON_ERROR_STOP=1 -Atqc 'SHOW server_version')"
if [[ "${server_version%%.*}" != "18" ]]; then
  printf 'Expected PostgreSQL 18 for the recovery rehearsal, found %s.\n' "$server_version" >&2
  exit 1
fi
printf 'Recovery rehearsal database is PostgreSQL %s.\n' "$server_version"

port_binding="$(docker port "$container_name" 5432/tcp | head -n 1)"
host_port="${port_binding##*:}"

database_url() {
  printf 'postgres://groceries:groceries@127.0.0.1:%s/%s' "$host_port" "$1"
}

for database in current_source current_target legacy_source legacy_target; do
  docker exec "$container_name" createdb -U groceries "$database"
done

current_source_url="$(database_url current_source)"
current_target_url="$(database_url current_target)"
legacy_source_url="$(database_url legacy_source)"
legacy_target_url="$(database_url legacy_target)"

current_source_media="$scratch_dir/current-source-media"
current_target_media="$scratch_dir/current-target-media"
current_missing_media="$scratch_dir/current-missing-media"
current_corrupt_media="$scratch_dir/current-corrupt-media"
legacy_source_media="$scratch_dir/legacy-source-media"
legacy_target_media="$scratch_dir/legacy-target-media"
mkdir -p \
  "$current_source_media" \
  "$current_target_media" \
  "$current_missing_media" \
  "$current_corrupt_media" \
  "$legacy_source_media" \
  "$legacy_target_media"

run_rehearsal() {
  pnpm --filter @groceries/api exec tsx src/testing/recoveryRehearsal.ts "$@"
}

DATABASE_URL="$current_source_url" pnpm --filter @groceries/api db:migrate
run_rehearsal seed-current "$current_source_url" "$current_source_media"

current_archive="$scratch_dir/current.dump"
current_media_archive="$scratch_dir/current-media.tar"
docker exec "$container_name" pg_dump -U groceries -d current_source --format=custom --no-owner --no-acl > "$current_archive"
docker exec -i "$container_name" pg_restore --list < "$current_archive" >/dev/null
tar -C "$current_source_media" -cf "$current_media_archive" .

docker exec -i "$container_name" pg_restore -U groceries -d current_target --exit-on-error < "$current_archive"
tar -C "$current_target_media" -xf "$current_media_archive"
run_rehearsal revoke-after-snapshot "$current_source_url" "$current_source_media"
run_rehearsal verify-restored-access "$current_target_url" "$current_target_media"
DATABASE_URL="$current_source_url" RECOVERY_DATABASE_URL="$current_target_url" pnpm db:recovery:access
DATABASE_URL="$current_source_url" RECOVERY_DATABASE_URL="$current_target_url" pnpm db:recovery:access --invalidate
run_rehearsal verify-current "$current_target_url" "$current_target_media"

tar -C "$current_missing_media" -xf "$current_media_archive"
run_rehearsal verify-media-missing "$current_target_url" "$current_missing_media"
tar -C "$current_corrupt_media" -xf "$current_media_archive"
run_rehearsal verify-media-corrupt "$current_target_url" "$current_corrupt_media"

legacy_migrations_dir="$scratch_dir/legacy-migrations"
mkdir -p "$legacy_migrations_dir"
for migration in "$repo_root"/apps/api/db/migrations/*.sql; do
  migration_name="$(basename "$migration")"
  if [[ "$migration_name" < "021_" ]]; then
    cp "$migration" "$legacy_migrations_dir/$migration_name"
  fi
done

run_rehearsal migrate-directory "$legacy_source_url" "$legacy_migrations_dir"
run_rehearsal seed-legacy "$legacy_source_url" "$legacy_source_media"

legacy_archive="$scratch_dir/legacy.dump"
legacy_media_archive="$scratch_dir/legacy-media.tar"
docker exec "$container_name" pg_dump -U groceries -d legacy_source --format=custom --no-owner --no-acl > "$legacy_archive"
docker exec -i "$container_name" pg_restore --list < "$legacy_archive" >/dev/null
tar -C "$legacy_source_media" -cf "$legacy_media_archive" .

docker exec -i "$container_name" pg_restore -U groceries -d legacy_target --exit-on-error < "$legacy_archive"
tar -C "$legacy_target_media" -xf "$legacy_media_archive"
DATABASE_URL="$legacy_target_url" pnpm --filter @groceries/api db:migrate
run_rehearsal verify-legacy "$legacy_target_url" "$legacy_target_media"

printf 'PostgreSQL plus receipt-media recovery rehearsal passed.\n'
