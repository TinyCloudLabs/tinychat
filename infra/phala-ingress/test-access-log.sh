#!/usr/bin/env bash
# Run the generated HTTPS server block and check its container log output.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
DOCKER=${DOCKER:-docker}
run_id="phala-ingress-log-test-$$-$RANDOM"
work=$(mktemp -d "${TMPDIR:-/var/tmp}/$run_id.XXXXXX")
ingress="$run_id-ingress"
client="$run_id-client"
built_image=

cleanup() {
  "$DOCKER" rm -f "$ingress" "$client" >/dev/null 2>&1 || true
  "$DOCKER" network rm "$run_id" >/dev/null 2>&1 || true
  if [[ -n "$built_image" ]]; then
    "$DOCKER" image rm "$built_image" >/dev/null 2>&1 || true
  fi
  rm -rf "$work"
}
trap cleanup EXIT

if [[ -z "${IMAGE:-}" ]]; then
  built_image="$run_id:test"
  IMAGE=$built_image
  "$DOCKER" build --platform linux/amd64 -t "$IMAGE" "$here"
fi

fixture="$here/test-access-log.py:/test-access-log.py:ro"
"$DOCKER" network create --internal "$run_id" >/dev/null
# The startup script expands its variables inside the container.
# shellcheck disable=SC2016
"$DOCKER" run -d --name "$ingress" --network "$run_id" --log-driver json-file \
  -v "$fixture" --entrypoint bash "$IMAGE" -ec '
    DOMAIN=ingress.test.local PORT=443 PROXY_CMD=proxy TARGET_ENDPOINT=http://127.0.0.1:18080
    certs=/etc/letsencrypt/live/$DOMAIN
    mkdir -p "$certs"
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 \
      -subj "/CN=$DOMAIN" -keyout "$certs/privkey.pem" -out "$certs/fullchain.pem" 2>/dev/null
    # Use the same generator as the entrypoint, without the certificate enrollment lifecycle.
    eval "$(sed -n "/^setup_nginx_conf() {/,/^set_alias_record() {/p" /scripts/entrypoint-original.sh | sed "\$d")"
    setup_nginx_conf
    python3 /test-access-log.py upstream &
    exec nginx -g "daemon off;"
  ' >/dev/null
"$DOCKER" run -d --name "$client" --network "$run_id" \
  -v "$fixture" --entrypoint sleep "$IMAGE" infinity >/dev/null
client_ip=$("$DOCKER" inspect -f "{{(index .NetworkSettings.Networks \"$run_id\").IPAddress}}" "$client")
if ! "$DOCKER" exec "$client" python3 /test-access-log.py request "$ingress"; then
  "$DOCKER" logs "$ingress" >&2
  exit 1
fi

"$DOCKER" exec "$ingress" find /var/log -type f -exec cat {} + >"$work/files"
"$DOCKER" stop --time 5 "$ingress" >/dev/null
"$DOCKER" logs "$ingress" >"$work/stdout" 2>"$work/stderr"
python3 "$here/test-access-log.py" logs "$work" "$client_ip"
echo "Ingress request log, upload and stream checks passed."
