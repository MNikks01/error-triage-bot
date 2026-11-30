#!/usr/bin/env bash
# Smoke test a deployed API: health, readiness, a signed Sentry webhook and its redelivery, and the ranked issue list.
# Usage: scripts/smoke.sh <base-url> <api-key> <sentry-client-secret>
set -euo pipefail
BASE="${1:?usage: smoke.sh <base-url> <api-key> <sentry-client-secret>}"
KEY="${2:?api key required}"
SECRET="${3:?sentry client secret required}"
fail() { echo "SMOKE FAIL: $*" >&2; exit 1; }
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

[ "$(status "$BASE/healthz")" = 200 ] || fail "healthz"
[ "$(status "$BASE/readyz")" = 200 ] || fail "readyz"

EVENT_ID=$(openssl rand -hex 16)
BODY="{\"action\":\"created\",\"data\":{\"error\":{\"event_id\":\"$EVENT_ID\",\"project\":\"smoke\",\"exception\":{\"values\":[{\"type\":\"TypeError\",\"value\":\"smoke test error\",\"stacktrace\":{\"frames\":[{\"filename\":\"app.js\",\"function\":\"smoke\",\"in_app\":true}]}}]},\"user\":{\"id\":\"smoke-user\"}}}}"
SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$SECRET" -hex | awk '{print $NF}')
send() { curl -s -X POST "$BASE/webhooks/sentry" -H "content-type: application/json" -H "sentry-hook-resource: error" -H "sentry-hook-signature: $SIG" --data-binary "$BODY"; }
send | grep -q '"status":"\(created\|joined\|merged\)"' || fail "webhook ingest"
send | grep -q '"status":"duplicate"' || fail "redelivery was not deduplicated"
[ "$(status -X POST "$BASE/webhooks/sentry" -H "content-type: application/json" -H "sentry-hook-resource: error" -H "sentry-hook-signature: $(printf %064d 0)" --data-binary "$BODY")" = 401 ] || fail "bad signature accepted"
curl -sf "$BASE/v1/issues?project=smoke" -H "authorization: Bearer $KEY" | grep -q "smoke test error" || fail "issue list"
echo "smoke ok: $BASE"
