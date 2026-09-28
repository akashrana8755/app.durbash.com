#!/usr/bin/env bash
set -euo pipefail
umask 077

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
env_file="${1:-${script_dir}/.env}"
if [[ ! -f "$env_file" ]]; then
  printf 'Backup failed: protected deployment configuration is missing.\n' >&2
  exit 1
fi
# Trusted, shell-compatible operator configuration. Never enable shell tracing.
# The helper validates private permissions before reading/copying its contents.
if ! python3 "${script_dir}/backup.py" check-config "$env_file"; then
  exit 1
fi
set -a
# shellcheck disable=SC1090
source "$env_file" >/dev/null 2>&1
set +a
exec python3 "${script_dir}/backup.py" create "$script_dir" "$env_file"
