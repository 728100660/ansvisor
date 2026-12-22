#!/usr/bin/env bash
# Run ONCE on the VM, as a user with sudo, before the first deploy.
#   bash scripts/deploy/bootstrap.sh
# Installs Docker + Compose if missing, creates the deploy dirs, and prints
# the next steps. It does NOT clone the repo — the workflow pushes the source.
set -euo pipefail

log() { printf '\n==> %s\n' "$*"; }
fail() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

DEPLOY_PATH="${DEPLOY_PATH:-$HOME/ansvisor}"

if ! command -v docker >/dev/null 2>&1; then
  log "Installing Docker (official convenience script)"
  curl -fsSL https://get.docker.com | sudo sh
  sudo usermod -aG docker "$USER"
  echo "Docker installed. Log out and back in for the group change to take effect, then re-run this script."
  exit 0
fi
docker compose version >/dev/null 2>&1 || fail "docker compose v2 is required (update Docker)."

log "Creating deploy directories under $DEPLOY_PATH"
mkdir -p "$DEPLOY_PATH/releases" "$DEPLOY_PATH/env"
chmod 700 "$DEPLOY_PATH/env"

log "Bootstrap done"
cat <<EOF

Next steps:
  1. Put the two env files in $DEPLOY_PATH/env/ (the first deploy also copies
     them from the GitHub secrets SERVER_ENV / WEB_ENV if they're missing).
  2. Add an SSH deploy key for the GitHub Actions runner (see docs).
  3. Install cron jobs so the daily tracking / health report / trial reminders
     keep running:  bash scripts/deploy/cron.sh install
  4. In GitHub: Actions > Deploy (self-hosted) > Run workflow, with
     skip_ci_check=true for the first deploy.
EOF
