#!/usr/bin/env bash
# Replaces Vercel Cron on a self-hosted VM. Vercel used to call these three
# endpoints; on a VM nothing does, so tracking and reports silently stop.
# This script is called by crontab and hits the endpoints with CRON_SECRET.
#
# Usage:
#   bash scripts/deploy/cron.sh install          # install the crontab entries
#   bash scripts/deploy/cron.sh run <path>       # called by cron (do not run by hand)
#
# Env is read from $DEPLOY_PATH/env/web.env (CRON_SECRET) and an APP_URL value:
# APP_URL is taken from web.env's NEXT_PUBLIC_APP_URL if set, else $APP_URL.
set -euo pipefail

DEPLOY_PATH="${DEPLOY_PATH:-$HOME/ansvisor}"
WEB_ENV="$DEPLOY_PATH/env/web.env"
SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/cron.sh"

load_env_value() {
  # Print the value of KEY from the env file without sourcing it.
  sed -n "s/^[[:space:]]*$1=\(.*\)$/\1/p" "$WEB_ENV" | head -1 | tr -d '\r'
}

if [ "${1:-}" = install ]; then
  [ -f "$WEB_ENV" ] || { echo "ERROR: $WEB_ENV not found." >&2; exit 1; }
  echo "Installing crontab entries that call: $SCRIPT"
  (
    crontab -l 2>/dev/null || true
    echo "# ansvisor self-hosted cron (replaces Vercel Cron)"
    echo "0 2 * * *   DEPLOY_PATH='$DEPLOY_PATH' bash '$SCRIPT' run /api/cron/daily-tracking"
    echo "0 6 * * *   DEPLOY_PATH='$DEPLOY_PATH' bash '$SCRIPT' run /api/cron/health-report"
    echo "30 3 * * *  DEPLOY_PATH='$DEPLOY_PATH' bash '$SCRIPT' run /api/cron/no-card-trials"
  ) | crontab -
  echo "Installed. Verify with: crontab -l"
  exit 0
fi

if [ "${1:-}" = run ]; then
  path="${2:-}"
  case "$path" in
    /api/cron/daily-tracking|/api/cron/health-report|/api/cron/no-card-trials) ;;
    *) echo "ERROR: unknown cron path: $path" >&2; exit 1 ;;
  esac
  [ -f "$WEB_ENV" ] || { echo "ERROR: $WEB_ENV not found." >&2; exit 1; }
  secret="$(load_env_value CRON_SECRET)"
  app_url="$(load_env_value NEXT_PUBLIC_APP_URL)"
  app_url="${app_url:-${APP_URL:-}}"
  [ -n "$secret" ] || { echo "ERROR: CRON_SECRET is empty in $WEB_ENV." >&2; exit 1; }
  [ -n "$app_url" ] || { echo "ERROR: NEXT_PUBLIC_APP_URL / APP_URL is empty." >&2; exit 1; }
  code=$(curl -s -o /dev/null -m 120 -w '%{http_code}' \
    -H "Authorization: Bearer $secret" "${app_url%/}$path")
  echo "$(date -Is) $path -> $code"
  [ "$code" = 200 ] || { echo "ERROR: cron $path returned $code" >&2; exit 1; }
  exit 0
fi

echo "Usage: $0 install | run <path>" >&2
exit 2
