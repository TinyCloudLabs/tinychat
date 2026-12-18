#!/usr/bin/env bash
# Verifies TLS 1.3 key exchange groups (X25519MLKEM768, X25519, P-256, P-384)
# and entrypoint behavior (CLIENT_MAX_BODY_SIZE, /.bootstrapped fast-start)
# for the Phala ingress image (TC-2518).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DOCKER="${DOCKER:-docker}"
IMAGE="${IMAGE:-tinychat-phala-ingress:test}"
CONTAINER="phala-ingress-pq-test-$$"
DOMAIN="ingress.test.local"
WORK_DIR="$(mktemp -d -p "${TMPDIR:-/tmp}" phala-ingress-test.XXXXXX)"

cleanup() {
  "$DOCKER" rm -f "$CONTAINER" >/dev/null 2>&1 || true
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

if [ "${SKIP_BUILD:-0}" != "1" ]; then
  echo "=== Building $IMAGE ==="
  "$DOCKER" build --platform linux/amd64 -t "$IMAGE" "$here"
fi

echo "=== Verifying invalid CLIENT_MAX_BODY_SIZE rejection ==="
for bad in "0" "abc" "2g" "1234567m" "-1m" "1.5m"; do
  if "$DOCKER" run --rm -e "CLIENT_MAX_BODY_SIZE=$bad" "$IMAGE" true >/dev/null 2>&1; then
    echo "FAIL: invalid CLIENT_MAX_BODY_SIZE='$bad' was accepted" >&2
    exit 1
  fi
done
echo "ok: invalid CLIENT_MAX_BODY_SIZE values rejected"

mkdir -p \
  "$WORK_DIR/seed-certs/live/$DOMAIN" \
  "$WORK_DIR/seed-certs/accounts/acme-v02.api.letsencrypt.org/directory/test-acct"

printf '{"uri":"https://acme-v02.api.letsencrypt.org/acme/acct/12345"}\n' \
  > "$WORK_DIR/seed-certs/accounts/acme-v02.api.letsencrypt.org/directory/test-acct/regr.json"

"$DOCKER" run --rm \
  --user "$(id -u):$(id -g)" \
  -v "$WORK_DIR/seed-certs:/seed-certs" \
  --entrypoint openssl \
  "$IMAGE" \
  req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -keyout "/seed-certs/live/$DOMAIN/privkey.pem" \
  -out "/seed-certs/live/$DOMAIN/fullchain.pem" \
  -days 1 \
  -subj "/CN=$DOMAIN" \
  -addext "subjectAltName=DNS:$DOMAIN" >/dev/null 2>&1

cat <<'EOF' > "$WORK_DIR/mock_servers.py"
import http.server
import json
import os
import socketserver
import threading

SOCK_PATH = "/var/run/dstack.sock"
if os.path.exists(SOCK_PATH):
    os.unlink(SOCK_PATH)
os.makedirs(os.path.dirname(SOCK_PATH), exist_ok=True)


class DstackHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path.startswith("/Info"):
            body = json.dumps({"app_id": "test-app-id"}).encode()
        elif self.path.startswith("/GetQuote"):
            body = json.dumps({"quote": "test-quote", "event_log": "[]"}).encode()
        else:
            self.send_response(404)
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def address_string(self):
        return "unix"

    def log_message(self, format, *args):
        pass


class ThreadingUnixHTTPServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


class UpstreamHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/healthz":
            body = b"ok\n"
            self.send_response(200)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_response(404)
            self.end_headers()

    def do_POST(self):
        if self.path == "/upload":
            length = int(self.headers.get("Content-Length", "0"))
            remaining = length
            while remaining > 0:
                chunk = self.rfile.read(min(remaining, 65536))
                if not chunk:
                    break
                remaining -= len(chunk)
            body = f"received={length - remaining}\n".encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_response(404)
            self.end_headers()

    def log_message(self, format, *args):
        pass


class ThreadingTCPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    allow_reuse_address = True
    daemon_threads = True


unix_srv = ThreadingUnixHTTPServer(SOCK_PATH, DstackHandler)
tcp_srv = ThreadingTCPServer(("127.0.0.1", 18080), UpstreamHandler)

threading.Thread(target=unix_srv.serve_forever, daemon=True).start()
tcp_srv.serve_forever()
EOF

cat <<'EOF' > "$WORK_DIR/start_container.sh"
#!/usr/bin/env bash
set -euo pipefail

cp -a /seed-certs/. /etc/letsencrypt/
python3 /mock/mock_servers.py &
mock_pid=$!
for _ in $(seq 100); do
  if [ -S /var/run/dstack.sock ] && curl -sf http://127.0.0.1:18080/healthz >/dev/null 2>&1; then
    break
  fi
  sleep 0.1
done
[ -S /var/run/dstack.sock ] || { echo "mock dstack.sock failed to start" >&2; kill "$mock_pid" 2>/dev/null || true; exit 1; }
curl -sf http://127.0.0.1:18080/healthz >/dev/null || { echo "mock upstream failed to start" >&2; kill "$mock_pid" 2>/dev/null || true; exit 1; }
exec /scripts/entrypoint.sh nginx -g "daemon off;"
EOF
chmod +x "$WORK_DIR/start_container.sh"

echo "=== Starting container via entrypoint.sh with /.bootstrapped fast-start and CLIENT_MAX_BODY_SIZE=2m ==="
"$DOCKER" run -d --name "$CONTAINER" \
  -v "$WORK_DIR/seed-certs:/seed-certs:ro" \
  -v "$WORK_DIR/mock_servers.py:/mock/mock_servers.py:ro" \
  -v "$WORK_DIR/start_container.sh:/mock/start_container.sh:ro" \
  -e "DOMAIN=$DOMAIN" \
  -e "TARGET_ENDPOINT=http://127.0.0.1:18080" \
  -e "PORT=443" \
  -e "CLIENT_MAX_BODY_SIZE=2m" \
  -e "DNS_PROVIDER=cloudflare" \
  -e "CLOUDFLARE_API_TOKEN=ci-placeholder" \
  -e "GATEWAY_DOMAIN=gateway.test.invalid" \
  -e "CERTBOT_EMAIL=test@example.com" \
  -e "SET_CAA=false" \
  --entrypoint /mock/start_container.sh \
  "$IMAGE" >/dev/null

ready=0
for _ in $(seq 1 240); do
  if ! "$DOCKER" inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null | grep -qx 'true'; then
    echo "FAIL: container exited before becoming ready" >&2
    "$DOCKER" logs "$CONTAINER" >&2 || true
    exit 1
  fi
  if "$DOCKER" exec "$CONTAINER" curl -skf --tlsv1.3 --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/healthz" >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 0.5
done
if [ "$ready" != "1" ]; then
  echo "FAIL: ingress did not become ready within 120s" >&2
  "$DOCKER" logs "$CONTAINER" >&2 || true
  exit 1
fi

echo "=== Verifying /.bootstrapped fast-start and generated nginx config ==="
"$DOCKER" exec "$CONTAINER" test -f /.bootstrapped
"$DOCKER" exec "$CONTAINER" test -s /evidences/quote.json
"$DOCKER" exec "$CONTAINER" test -s "/evidences/cert-${DOMAIN}.pem"
"$DOCKER" exec "$CONTAINER" grep -qF 'ssl_ecdh_curve X25519MLKEM768:X25519:prime256v1:secp384r1;' /etc/nginx/conf.d/default.conf
"$DOCKER" exec "$CONTAINER" grep -qF 'client_max_body_size 2m;' /etc/nginx/conf.d/client-max-body-size.conf

logs="$("$DOCKER" logs "$CONTAINER" 2>&1)"
printf '%s\n' "$logs" | grep -qF "Existing certificate found for ${DOMAIN}; skipping DNS bootstrap"
printf '%s\n' "$logs" | grep -qF "Certificate for ${DOMAIN} already exists"
if printf '%s\n' "$logs" | grep -qF "Bootstrap: Setting up domains"; then
  echo "FAIL: DNS bootstrap ran despite existing certificates" >&2
  exit 1
fi
echo "ok: /.bootstrapped fast-start and nginx config verified"

echo "=== Verifying TLS 1.3 key exchange negotiation ==="
assert_tls_group() {
  local offer="$1"
  local expected_re="$2"
  local output
  if ! output="$("$DOCKER" exec -i "$CONTAINER" openssl s_client \
    -connect 127.0.0.1:443 -servername "$DOMAIN" -tls1_3 -groups "$offer" </dev/null 2>&1)"; then
    echo "FAIL: TLS 1.3 handshake failed for groups '$offer'" >&2
    printf '%s\n' "$output" >&2
    exit 1
  fi
  if ! printf '%s\n' "$output" | grep -qE 'New, TLSv1\.3,|Protocol[[:space:]]*:[[:space:]]*TLSv1\.3'; then
    echo "FAIL: expected TLSv1.3 for groups '$offer'" >&2
    printf '%s\n' "$output" >&2
    exit 1
  fi
  if ! printf '%s\n' "$output" | grep -qE "(Negotiated TLS1\.3 group:[[:space:]]*(${expected_re})|Peer Temp Key:[[:space:]]*(ECDH,[[:space:]]*)?(${expected_re}))\b"; then
    echo "FAIL: expected negotiated TLS 1.3 group matching /${expected_re}/ for offer '$offer'" >&2
    printf '%s\n' "$output" >&2
    exit 1
  fi
  echo "ok: TLS 1.3 offer '$offer' negotiated /${expected_re}/"
}

assert_tls_group "X25519MLKEM768:X25519:P-256:P-384" "X25519MLKEM768"
assert_tls_group "X25519MLKEM768" "X25519MLKEM768"
assert_tls_group "X25519" "X25519"
assert_tls_group "P-256" "secp256r1|P-256|prime256v1"
assert_tls_group "P-384" "secp384r1|P-384"

echo "=== Verifying CLIENT_MAX_BODY_SIZE=2m enforcement and unset fallback ==="
"$DOCKER" exec "$CONTAINER" sh -c '
  dd if=/dev/zero bs=1024 count=1536 of=/tmp/payload-1536k 2>/dev/null
  dd if=/dev/zero bs=1024 count=2252 of=/tmp/payload-2252k 2>/dev/null
'
status_1536="$("$DOCKER" exec "$CONTAINER" curl -sk -o /dev/null -w '%{http_code}' --tlsv1.3 --resolve "$DOMAIN:443:127.0.0.1" -X POST --data-binary @/tmp/payload-1536k "https://$DOMAIN/upload")"
[ "$status_1536" = "200" ] || { echo "FAIL: expected HTTP 200 for 1.5 MiB body with CLIENT_MAX_BODY_SIZE=2m, got $status_1536" >&2; exit 1; }

status_2252="$("$DOCKER" exec "$CONTAINER" curl -sk -o /dev/null -w '%{http_code}' --tlsv1.3 --resolve "$DOMAIN:443:127.0.0.1" -X POST --data-binary @/tmp/payload-2252k "https://$DOMAIN/upload")"
[ "$status_2252" = "413" ] || { echo "FAIL: expected HTTP 413 for 2.2 MiB body with CLIENT_MAX_BODY_SIZE=2m, got $status_2252" >&2; exit 1; }
echo "ok: CLIENT_MAX_BODY_SIZE=2m accepted 1.5 MiB (200) and rejected 2.2 MiB (413)"

"$DOCKER" exec "$CONTAINER" bash -c 'env -u CLIENT_MAX_BODY_SIZE /scripts/entrypoint.sh nginx -t </dev/null >/tmp/reentry.log 2>&1'
if "$DOCKER" exec "$CONTAINER" test -e /etc/nginx/conf.d/client-max-body-size.conf; then
  echo "FAIL: client-max-body-size.conf was not removed when CLIENT_MAX_BODY_SIZE was unset" >&2
  "$DOCKER" exec "$CONTAINER" cat /tmp/reentry.log >&2 || true
  exit 1
fi
"$DOCKER" exec "$CONTAINER" nginx -s reload >/dev/null
status_default=""
for _ in $(seq 1 50); do
  status_default="$("$DOCKER" exec "$CONTAINER" curl -sk -o /dev/null -w '%{http_code}' --tlsv1.3 --resolve "$DOMAIN:443:127.0.0.1" -X POST --data-binary @/tmp/payload-1536k "https://$DOMAIN/upload")"
  if [ "$status_default" = "413" ]; then
    break
  fi
  sleep 0.1
done
[ "$status_default" = "413" ] || { echo "FAIL: expected HTTP 413 for 1.5 MiB body after unsetting CLIENT_MAX_BODY_SIZE, got $status_default" >&2; exit 1; }
echo "ok: unset CLIENT_MAX_BODY_SIZE removed override and restored 1m default (413)"

echo "All Phala ingress PQ TLS and entrypoint checks passed."
