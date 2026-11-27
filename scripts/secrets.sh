#!/usr/bin/env bash
# Saves Worker secrets for the live site, and keeps a copy of each in a local file only you can read.
#   bash scripts/secrets.sh SITE_GITHUB_CLIENT_ID SITE_GITHUB_CLIENT_SECRET SITE_DISPATCH_TOKEN
# Each value is asked for with typing hidden, then sent to `wrangler secret put <NAME> --env production` and written
# to ~/.config/anyps5/production.env (or $ANYPS5_SECRETS). Leave a value empty to skip that name.
set -euo pipefail
cd "$(dirname "$0")/.."

if [ $# -eq 0 ]; then
  echo "Usage: bash scripts/secrets.sh NAME [NAME...]" >&2
  exit 1
fi

SAVED="${ANYPS5_SECRETS:-$HOME/.config/anyps5/production.env}"
mkdir -p "$(dirname "$SAVED")" && chmod 700 "$(dirname "$SAVED")"
touch "$SAVED" && chmod 600 "$SAVED"

for name in "$@"; do
  case "$name" in *[!A-Z0-9_]*|"") echo "Skipping $name: names are capitals, digits and underscores." >&2; continue ;; esac
  read -rsp "$name (hidden, empty to skip): " value
  echo
  [ -z "$value" ] && { echo "  skipped"; continue; }
  printf '%s' "$value" | npx --no-install wrangler secret put "$name" --env production >/dev/null
  sed -i "/^$name=/d" "$SAVED"
  printf '%s=%s\n' "$name" "$value" >> "$SAVED"
  echo "  saved to production and $SAVED"
done
unset value
