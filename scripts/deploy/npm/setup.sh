#!/usr/bin/env bash
# One-time Nginx Proxy Manager setup for the self-hosted deploy.
#
# NPM publishes the only public port (80). It routes:
#   - web-owned API paths (/api/aeo, /api/auth, /api/cron, ...) -> web:3000
#   - everything else under /api/*                              -> server:80
#   - all other paths                                           -> web:3000
#
# Run on the VM once, after the NPM container is up:
#   bash scripts/deploy/npm/setup.sh
#
# Idempotent: when the admin already exists it skips creation and only
# ensures the proxy host config matches advanced.conf.
set -euo pipefail

NPM_DIR="${NPM_DIR:-$HOME/npm-proxy}"
ADMIN_EMAIL="${NPM_ADMIN_EMAIL:-admin@ansvisor.local}"
ADMIN_PASS="${NPM_ADMIN_PASS:-Admin@123456}"
PUBLIC_HOST="${PUBLIC_HOST:-43.142.172.188}"
ADVANCED_CONF="${ADVANCED_CONF:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/advanced.conf}"
API="http://127.0.0.1:81/api"

[ -f "$ADVANCED_CONF" ] || { echo "ERROR: $ADVANCED_CONF not found." >&2; exit 1; }

echo "==> Waiting for NPM API..."
for i in $(seq 1 30); do
  curl -sf -o /dev/null "$API/" && break || sleep 2
done

echo "==> Ensuring admin user exists..."
TOKEN=$(curl -sf -H 'Content-Type: application/json' \
  -d "{\"identity\":\"$ADMIN_EMAIL\",\"secret\":\"$ADMIN_PASS\"}" \
  "$API/tokens" | python3 -c 'import sys,json; print(json.load(sys.stdin).get("token",""))' 2>/dev/null || true)

if [ -z "$TOKEN" ]; then
  curl -sf -H 'Content-Type: application/json' \
    -d "{\"name\":\"Admin\",\"nickname\":\"Admin\",\"email\":\"$ADMIN_EMAIL\",\"roles\":[\"admin\"],\"auth\":{\"type\":\"password\",\"secret\":\"$ADMIN_PASS\"}}" \
    "$API/users" >/dev/null
  TOKEN=$(curl -sf -H 'Content-Type: application/json' \
    -d "{\"identity\":\"$ADMIN_EMAIL\",\"secret\":\"$ADMIN_PASS\"}" \
    "$API/tokens" | python3 -c 'import sys,json; print(json.load(sys.stdin)["token"])')
  echo "    admin created."
else
  echo "    admin already present."
fi

echo "==> Ensuring proxy host for $PUBLIC_HOST..."
ADV=$(cat "$ADVANCED_CONF")
export TOKEN ADV PUBLIC_HOST
python3 <<'PY'
import json, os, urllib.request, urllib.error
token = os.environ['TOKEN']; adv = os.environ['ADV']; host = os.environ['PUBLIC_HOST']
api = 'http://127.0.0.1:81/api'
h = {'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'}

def req(url, method='GET', body=None):
    data = json.dumps(body).encode() if body is not None else None
    return urllib.request.urlopen(urllib.request.Request(url, data=data, method=method, headers=h), timeout=20)

existing = json.loads(req(api + '/nginx/proxy-hosts').read())
mine = next((p for p in existing if host in p.get('domain_names', [])), None)
payload = {
    'domain_names': [host],
    'forward_scheme': 'http', 'forward_host': 'web', 'forward_port': 3000,
    'ssl_forced': False, 'block_exploits': True, 'caching_enabled': False,
    'allow_websocket_upgrade': True, 'http2_support': False, 'enabled': True,
    'advanced_config': adv, 'meta': {},
}
if mine:
    req(api + '/nginx/proxy-hosts/' + str(mine['id']), 'PUT', payload)
    print('    proxy host updated (id=%s).' % mine['id'])
else:
    r = json.loads(req(api + '/nginx/proxy-hosts', 'POST', payload).read())
    print('    proxy host created (id=%s).' % r.get('id'))
PY

echo "==> Testing nginx config..."
docker exec npm-proxy nginx -t 2>&1 | tail -2
echo "==> Done. Site: http://$PUBLIC_HOST/sign-in"
