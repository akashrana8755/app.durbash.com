#!/usr/bin/env bash
set -euo pipefail
umask 077

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
env_file="${1:-${script_dir}/.env}"
if [[ ! -f "$env_file" ]]; then
  printf 'Deployment environment file is missing.\n' >&2
  exit 1
fi
# The deployment .env is trusted operator configuration, written as shell-safe
# assignments. Never enable shell tracing around passwords or URLs.
set -a
# shellcheck disable=SC1090
source "$env_file"
set +a

required=(POSTGRES_DB POSTGRES_USER POSTGRES_PASSWORD DURBASH_MIGRATOR_PASSWORD DURBASH_APP_PASSWORD DURBASH_WORKER_PASSWORD DURBASH_WORKSPACE_ID DURBASH_WORKSPACE_SLUG DURBASH_WORKSPACE_NAME DURBASH_PRINCIPAL_ID DURBASH_PRINCIPAL_NAME)
for variable in "${required[@]}"; do
  if [[ -z "${!variable:-}" ]]; then
    printf 'Required deployment setting is missing: %s\n' "$variable" >&2
    exit 1
  fi
done
if [[ ! "$POSTGRES_DB" =~ ^[a-z][a-z0-9_]{2,62}$ ]] || [[ ! "$POSTGRES_USER" =~ ^[a-z][a-z0-9_]{2,62}$ ]]; then
  printf 'Database and bootstrap role names must be lowercase SQL identifiers.\n' >&2
  exit 1
fi
for variable in POSTGRES_PASSWORD DURBASH_MIGRATOR_PASSWORD DURBASH_APP_PASSWORD DURBASH_WORKER_PASSWORD; do
  password_value="${!variable}"
  if [[ ${#password_value} -lt 32 ]]; then
    printf 'Database passwords must each contain at least 32 characters.\n' >&2
    exit 1
  fi
done
unset password_value

compose=(docker compose --project-name durbash-loan --env-file "$env_file" --file "${script_dir}/compose.yaml")
# This creates only the isolated deployment database/volume defined by Compose.
# The PostgreSQL image performs the checked-in role/extension bootstrap once.
"${compose[@]}" up --detach --wait --wait-timeout 120 postgres
"${compose[@]}" --profile tools run --rm migrate
"${compose[@]}" exec -T \
  -e DURBASH_WORKSPACE_ID -e DURBASH_WORKSPACE_SLUG -e DURBASH_WORKSPACE_NAME \
  -e DURBASH_PRINCIPAL_ID -e DURBASH_PRINCIPAL_NAME \
  postgres psql -X --no-password --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  --set ON_ERROR_STOP=1 < "${script_dir}/bootstrap-workspace.sql"

if [[ -n "${LOAN_KNOWLEDGE_WORKER_PRINCIPAL_ID:-}" ]]; then
  "${compose[@]}" exec -T \
    -e DURBASH_WORKSPACE_ID -e DURBASH_PRINCIPAL_ID -e LOAN_KNOWLEDGE_WORKER_PRINCIPAL_ID \
    postgres psql -X --no-password --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
    --set ON_ERROR_STOP=1 < "${script_dir}/bootstrap-knowledge.sql"
fi

if [[ -n "${LOAN_AUTOMATION_PRINCIPAL_ID:-}" ]]; then
  "${compose[@]}" exec -T \
    -e DURBASH_WORKSPACE_ID -e DURBASH_PRINCIPAL_ID -e LOAN_AUTOMATION_PRINCIPAL_ID \
    postgres psql -X --no-password --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
    --set ON_ERROR_STOP=1 < "${script_dir}/bootstrap-automation.sql"
fi

printf 'Production schema and loan operator are ready; no demonstration records were created.\n'
