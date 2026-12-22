#!/usr/bin/env bash
# Runs on the VM through SSH, with the source archive already at /tmp.
#
# In:  DEPLOY_PATH (e.g. ~/ansvisor), SHA, NPM_REGISTRY
# Does: unpack to a new release dir, make it current, build + start compose,
#       health-check, and roll back to the previous release on any failure.
#
# Layout on the VM:
#   $DEPLOY_PATH/
#     releases/<sha>/       # one unpacked source tree per deploy
#     current -> releases/<sha>
#     env/server.env        # written by the first deploy, kept across releases
#     env/web.env
# The compose file lives inside current/, so `docker compose` uses the release's
# images and configs while env/ stays stable outside the release.
set -euo pipefail

: "${DEPLOY_PATH:?}" "${SHA:?}"
NPM_REGISTRY="${NPM_REGISTRY:-https://registry.npmjs.org}"
archive="/tmp/ansvisor-$SHA.tar.gz"
root="${DEPLOY_PATH/#\~/$HOME}"
release="$root/releases/$SHA"
current="$root/current"

log() { printf '\n==> %s\n' "$*"; }
fail() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

[ -f "$archive" ] || fail "archive not found: $archive"
command -v docker >/dev/null || fail "docker is not installed on the VM."
docker compose version >/dev/null 2>&1 || fail "docker compose v2 is required."

mkdir -p "$root/releases" "$root/env"

# --- unlock the shared env files from the previous release -----------------
# Each release symlinks env/ into place. Remove the old symlinks before
# switching current so they never point at a half-unpacked directory.
if [ -L "$current" ]; then
  prev="$current"
  for f in server/.env web/.env; do
    [ -L "$prev/$f" ] && rm -f "$prev/$f"
  done
fi

# --- unpack ----------------------------------------------------------------
log "Unpacking $SHA"
rm -rf "$release"
mkdir -p "$release"
tar xzf "$archive" -C "$release"
# The workflow packages env files as shared/*.env. On the first deploy, copy
# them into $root/env (which survives across releases); later deploys leave
# any manual edits on the VM untouched — set OVERWRITE_ENV=1 to force a reset.
if [ ! -s "$root/env/server.env" ] || [ "${OVERWRITE_ENV:-0}" = 1 ]; then
  cp "$release/shared/server.env" "$root/env/server.env"
fi
if [ ! -s "$root/env/web.env" ] || [ "${OVERWRITE_ENV:-0}" = 1 ]; then
  cp "$release/shared/web.env" "$root/env/web.env"
fi
chmod 600 "$root/env/server.env" "$root/env/web.env"
ln -sfn "$root/env/server.env" "$release/server/.env"
ln -sfn "$root/env/web.env" "$release/web/.env"

# --- point current at the new release --------------------------------------
ln -sfn "$release" "$current.new"
mv -Tf "$current.new" "$current"
log "current -> $release"

# --- remember what ran, for rollback ---------------------------------------
prev_release=""
if [ -n "${prev:-}" ] && [ -d "$prev" ]; then
  prev_release="$prev"
fi

# --- ensure the shared network + reverse proxy -----------------------------
# Only NPM publishes a public port; web/server talk to it over ansvisor-net.
log "Ensuring ansvisor-net + Nginx Proxy Manager"
docker network inspect ansvisor-net >/dev/null 2>&1 || docker network create ansvisor-net
npm_dir="$root/npm-proxy"
if [ -f "$current/scripts/deploy/npm/docker-compose.yml" ]; then
  mkdir -p "$npm_dir"
  cp "$current/scripts/deploy/npm/docker-compose.yml" "$npm_dir/docker-compose.yml"
  cp "$current/scripts/deploy/npm/advanced.conf" "$npm_dir/advanced.conf"
  (cd "$npm_dir" && docker compose up -d)
  # Idempotent admin + proxy-host setup (waits for the API, configures routes).
  bash "$current/scripts/deploy/npm/setup.sh" || echo "WARNING: NPM setup reported an issue." >&2
fi

# --- build + start ---------------------------------------------------------
log "Building images (NPM_REGISTRY=$NPM_REGISTRY)"
cd "$current"
# docker-compose interpolates build args from the shell. Load NEXT_PUBLIC_* for
# client inlining, plus the two build-time placeholders next build needs to
# evaluate modules that construct Supabase/Stripe clients. No real secrets here.
while IFS='=' read -r key value; do
  case "$key" in
    NEXT_PUBLIC_*) export "$key=$value" ;;
  esac
done < "$root/env/web.env"
export SUPABASE_SERVICE_ROLE_KEY="${SUPABASE_SERVICE_ROLE_KEY:-build-placeholder-service-role-key}"
export STRIPE_SECRET_KEY="${STRIPE_SECRET_KEY:-sk_test_build_placeholder}"
NPM_CONFIG_REGISTRY="$NPM_REGISTRY" YARN_REGISTRY="$NPM_REGISTRY" \
  docker compose build server web

log "Starting containers"
docker compose up -d --force-recreate
# A config change (e.g. new container names) needs NPM to re-resolve DNS.
docker restart npm-proxy >/dev/null 2>&1 || true

# --- health check ----------------------------------------------------------
healthy() {
  # Everything is behind NPM on port 80. Derive the Host header from the
  # configured public app URL so it matches the proxy host's domain_names.
  sleep 20
  local host web server
  host=$(sed -n 's#^NEXT_PUBLIC_APP_URL=https\?://\([^/]*\).*#\1#p' "$root/env/web.env" | head -1)
  host="${host:-localhost}"
  web=$(curl -s -o /dev/null -m 10 -w '%{http_code}' -H "Host: $host" http://localhost/sign-in)
  server=$(curl -s -o /dev/null -m 10 -w '%{http_code}' -H "Host: $host" http://localhost/api/health)
  echo "web /sign-in: $web, server /api/health: $server (Host: $host)"
  [ "$web" = 200 ] && { [ "$server" = 200 ] || [ "$server" = 401 ]; }
}

if healthy; then
  log "Deploy OK"
  docker compose ps
  rm -f "$archive"
  # Keep only the last 3 releases.
  (cd "$root/releases" && ls -1 | sort | head -n -3 | xargs -r rm -rf)
  exit 0
fi

# --- rollback --------------------------------------------------------------
echo "New release is not healthy; last log lines:" >&2
docker compose logs --tail 40 2>&1 >&2 || true

if [ -z "$prev_release" ]; then
  fail "No previous release to roll back to."
fi
log "Rolling back to $prev_release"
ln -sfn "$prev_release" "$current.new"
mv -Tf "$current.new" "$current"
cd "$current"
docker compose up -d --force-recreate
healthy || echo "WARNING: rolled-back release is not healthy either." >&2
fail "Deploy failed and was rolled back."
