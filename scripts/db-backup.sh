#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
backup_dir="${1:-"$repo_root/backups"}"
umask 077
mkdir -p "$backup_dir"
backup_dir="$(cd "$backup_dir" && pwd)"
postgres_user="${POSTGRES_USER:-groceries}"
postgres_database="${POSTGRES_DB:-groceries}"

timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
backup_file="$backup_dir/groceries-$timestamp.dump"
temporary_file="$backup_file.partial"

if [[ -e "$backup_file" || -e "$temporary_file" ]]; then
  printf 'Backup already exists for timestamp %s\n' "$timestamp" >&2
  exit 1
fi

trap 'rm -f "$temporary_file"' EXIT

docker compose -f "$repo_root/docker-compose.yml" exec -T postgres \
  pg_dump -U "$postgres_user" -d "$postgres_database" --format=custom --no-owner --no-acl > "$temporary_file"

docker compose -f "$repo_root/docker-compose.yml" exec -T postgres \
  pg_restore --list < "$temporary_file" > /dev/null

mv "$temporary_file" "$backup_file"
trap - EXIT

printf 'Verified PostgreSQL backup written to %s\n' "$backup_file"
