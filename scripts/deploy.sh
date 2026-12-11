#!/bin/sh
# Builds the site and deploys it to Cloudflare: `deploy.sh production` for anyps5.gg (site, API and the Discord bot),
# `deploy.sh demo` for demo.anyps5.gg, which is kept out of search engines.
set -eu
target="${1:?usage: deploy.sh demo|production}"
case "$target" in
  production) env="production"; export SITE_URL="${SITE_URL:-https://anyps5.gg}" ;;
  demo) env=""; export SITE_URL="https://demo.anyps5.gg" ;;
  *) echo "usage: deploy.sh demo|production" >&2 && exit 2 ;;
esac

# Refresh the data first, as the Update site workflow does, so a deploy from a laptop never puts older data over the
# workflow's. SKIP_SYNC=1 skips it, for a quick look at a code change, but only when the data was refreshed in the last
# 30 minutes: older data would replace whatever the workflow deployed since.
fresh=$(find data/generated/coverage.json -mmin -30 2>/dev/null || true)
if [ "${SKIP_SYNC:-}" = 1 ] && [ -z "$fresh" ]; then
  echo "SKIP_SYNC ignored: the data is more than 30 minutes old, so refreshing it first."
fi
if [ "${SKIP_SYNC:-}" != 1 ] || [ -z "$fresh" ]; then
  export GITHUB_TOKEN="${GITHUB_TOKEN:-$(gh auth token)}"
  npm run sync
  npm run fetch:upstream
  npm run fetch:coverage
  npm run fetch:commits
fi

npm run build
{
  echo "/*"
  if [ "$target" = demo ]; then echo "  X-Robots-Tag: noindex"; fi
  cat <<'HEADERS'
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
/_astro/*
  Cache-Control: public, max-age=31536000, immutable
# Screenshot and art copies are named after the image they were made from, so a name's content never changes.
/community/*
  Cache-Control: public, max-age=31536000, immutable
/art/*
  Cache-Control: public, max-age=31536000, immutable
HEADERS
} > dist/_headers

# Each database's migrations; applying them needs "D1: Edit" on the Cloudflare token. Without it, the running Worker
# says which migrations each database has (/api/schema), and the deploy stops if this code needs one it doesn't.
# migrate <binding> <migrations folder> <its list in /api/schema> <what it is>
migrate() {
  npx wrangler d1 migrations apply "$1" --remote --env="$env" && return 0
  schema=$(curl -sS -w '\n%{http_code}' "$SITE_URL/api/schema" || printf '\n000')
  status=$(printf '%s' "$schema" | tail -n 1)
  if [ "$status" != 200 ] && [ "$status" != 404 ]; then
    echo "::error::Could not apply the $4's migrations, and $SITE_URL/api/schema answered $status." && exit 1
  fi
  # 404, or no list for this database: a Worker from before the check existed, or none yet. Nothing to compare against.
  have=$(printf '%s' "$schema" | sed '$d' | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try { const list = JSON.parse(s)[process.argv[1]]; if (!list) process.exit(3); console.log(list.join("\n")); } catch { process.exit(3); }
    });' "$3") || {
    echo "::warning::Could not apply the $4's migrations or check them; check the token has D1 Edit."
    return 0
  }
  missing=""
  for file in "$2"/*.sql; do
    name=$(basename "$file")
    printf '%s\n' "$have" | grep -qx "$name" || missing="$missing $name"
  done
  if [ -n "$missing" ]; then
    echo "::error::The $4 is missing migrations:$missing. Give the token D1 Edit, or run: npx wrangler d1 migrations apply $1 --remote --env=\"$env\"" && exit 1
  fi
  echo "::warning::Could not apply the $4's migrations, but it has them all; check the token has D1 Edit."
}
migrate SITE_DB worker/site-migrations migrations "site database"
# The bot's database is production's alone (the demo has no bot).
if [ "$target" = production ]; then migrate DB worker/migrations bot "bot database"; fi

npx wrangler deploy --env="$env"
