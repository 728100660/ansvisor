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

# --- build + start ---------------------------------------------------------
log "Building images (NPM_REGISTRY=$NPM_REGISTRY)"
cd "$current"
# docker-compose interpolates ${NEXT_PUBLIC_*} from the shell into build args.
# Load only the NEXT_PUBLIC_* keys from web.env into the environment — no
# secrets are needed at build time, and we never source arbitrary env content.
while IFS='=' read -r key value; do
  case "$key" in
    NEXT_PUBLIC_*) export "$key=$value" ;;
  esac
done < "$root/env/web.env"
NPM_CONFIG_REGISTRY="$NPM_REGISTRY" YARN_REGISTRY="$NPM_REGISTRY" \
  docker compose build server web

log "Starting containers"
docker compose up -d --force-recreate

# --- health check ----------------------------------------------------------
healthy() {
  # web: /sign-in must answer 200. server: /api/health sits behind auth, so
  # 401 also means the server is up and answering.
  sleep 20
  local web server
  web=$(curl -s -o /dev/null -m 10 -w '%{http_code}' http://localhost:3000/sign-in)
  server=$(curl -s -o /dev/null -m 10 -w '%{http_code}' http://localhost/api/health)
  echo "web /sign-in: $web, server /api/health: $server"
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
