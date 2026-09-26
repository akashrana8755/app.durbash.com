#!/usr/bin/env bash
set -euo pipefail
umask 077

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
env_file="${1:-${script_dir}/.env}"
if [[ ! -f "$env_file" ]]; then
  printf 'Deployment environment file is missing.\n' >&2
  exit 1
fi
set -a
# shellcheck disable=SC1090
source "$env_file"
set +a
: "${POSTGRES_DB:?POSTGRES_DB is required}"
: "${POSTGRES_USER:?POSTGRES_USER is required}"
if [[ ! "$POSTGRES_DB" =~ ^[a-z][a-z0-9_]{2,62}$ ]]; then
  printf 'POSTGRES_DB must be a lowercase SQL identifier.\n' >&2
  exit 1
fi
backup_dir="${DURBASH_BACKUP_DIR:-/var/backups/durbash-loan}"
retention_days="${DURBASH_BACKUP_RETENTION_DAYS:-14}"
if [[ "$backup_dir" != /* ]] || [[ ! "$retention_days" =~ ^[0-9]+$ ]] || ((retention_days < 1 || retention_days > 3650)); then
  printf 'Use an absolute backup directory and retention between 1 and 3650 days.\n' >&2
  exit 1
fi
mkdir -p -- "$backup_dir"
chmod 700 -- "$backup_dir"
archive="${backup_dir}/${POSTGRES_DB}_$(date -u +%Y%m%dT%H%M%SZ)_$$.dump"
if [[ -e "$archive" ]]; then
  printf 'A backup with this name already exists.\n' >&2
  exit 1
fi
temporary="$(mktemp "${backup_dir}/.durbash-backup.XXXXXX")"
trap 'rm -f -- "$temporary"' EXIT
compose=(docker compose --project-name durbash-loan --env-file "$env_file" --file "${script_dir}/compose.yaml")

# The bootstrap role can dump all tenant rows despite forced RLS. Its password
# stays inside the PostgreSQL container; no database port is exposed publicly.
"${compose[@]}" exec -T postgres pg_dump --no-password \
  --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  --format=custom --compress=6 > "$temporary"
# Read the entire archive before treating it as complete, not only the TOC.
"${compose[@]}" exec -T postgres pg_restore --file=/dev/null < "$temporary"
mv -- "$temporary" "$archive"
chmod 600 -- "$archive"
(cd -- "$backup_dir" && sha256sum -- "$(basename -- "$archive")" > "$(basename -- "$archive").sha256")

# Retain older backups unless a new complete archive was successfully created.
while IFS= read -r -d '' expired; do
  rm -f -- "$expired" "${expired}.sha256"
done < <(find "$backup_dir" -maxdepth 1 -type f -name "${POSTGRES_DB}_*.dump" -mmin "+$((retention_days * 1440))" -print0)
printf 'Backup saved: %s\n' "$archive"
