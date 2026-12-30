"""Local upstream, HTTPS client and log assertions for test-access-log.sh."""

from collections import Counter
from http.client import HTTPConnection, HTTPResponse, HTTPSConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import socket
import ssl
import sys
from threading import Event
import time

ADDRESS = "0x0123456789abcdef0123456789abcdef01234567"
TOKEN = "example-routing-token"
METHOD = "FIXTUREMETHOD"
HOST = "ingress.test.local"
HEADERS = {
    "Host": HOST,
    "Authorization": "Bearer " + "example-session-value",
    "Referer": "https://example.invalid/example-referrer-value",
    "User-Agent": "example-ingress-client",
    "X-Forwarded-For": "198.51.100.27",
}
STREAM = (b"data: first\n\n", b"data: second\n\n")
UPLOAD = 1023 * 1024  # Just below the image's default 1 MiB ingress limit.
UNKNOWN_SEGMENT = "example-unmapped-segment"
ODD_PROTOCOL = "HTTP/1.999"
LARGE_HEADER = "example-oversized-header"
ABSOLUTE_USER = "example-absolute-user"
ABSOLUTE_PASSWORD = "example-absolute-password"
CASES = (
    ("GET", f"/api/auth/nonce?address={ADDRESS}", 200, "GET", "/api/auth"),
    (METHOD, f"/api/bots/{TOKEN}", 200, "<other>", "/api/bots"),
    ("GET", f"/api/bots/{TOKEN}/unavailable", 502, "GET", "/api/bots"),
    ("GET", f"/records/{TOKEN}", 200, "GET", "<other>"),
    ("GET", "/api/", 200, "GET", "<other>"),
    ("GET", f"/api/{UNKNOWN_SEGMENT}?address={ADDRESS}", 200, "GET", "<other>"),
    ("GET", "/api/authentication", 200, "GET", "<other>"),
    ("GET", "/api/openapi.json", 200, "GET", "/api/openapi.json"),
    ("GET", "/health?probe=1", 200, "GET", "/health"),
    ("GET", "/healthz", 200, "GET", "/healthz"),
    ("GET", f"/v1/bots/{TOKEN}", 200, "GET", "/v1/bots"),
    ("GET", "/v1/bots-extra", 200, "GET", "<other>"),
    ("GET", "/v1/internal/telemetry", 200, "GET", "/v1/internal"),
    ("GET", f"/v1/mcp-events/webhook/{TOKEN}", 200, "GET", "/v1/mcp-events"),
    ("GET", f"/evidences/{TOKEN}", 404, "GET", "/evidences/"),
)


def upstream():
    stream_read = Event()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def reply(self, body):
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path.endswith("/unavailable"):
                self.close_connection = True
            elif self.path == "/api/chat/stream":
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("X-Accel-Buffering", "no")
                self.send_header("Content-Length", str(sum(map(len, STREAM))))
                self.end_headers()
                self.wfile.write(STREAM[0])
                self.wfile.flush()
                if stream_read.wait(10):
                    self.wfile.write(STREAM[1])
            elif self.path == "/stream-read":
                stream_read.set()
                self.reply(b"ok")
            else:
                self.reply(b"ok")

        do_FIXTUREMETHOD = do_GET

        def do_POST(self):
            body = self.rfile.read(int(self.headers["Content-Length"]))
            self.reply(str(len(body)).encode())

    ThreadingHTTPServer(("0.0.0.0", 18080), Handler).serve_forever()


def request(host, port=443):
    port = int(port)
    for _ in range(100):
        try:
            with socket.create_connection((host, port), timeout=0.2):
                with socket.create_connection((host, 18080), timeout=0.2):
                    break
        except OSError:
            time.sleep(0.1)
    else:
        raise AssertionError("Ingress or upstream did not start")
    context = ssl._create_unverified_context()
    https = HTTPSConnection(host, port, timeout=5, context=context)

    for method, path, status, _, _ in CASES:
        https.request(method, path, headers=HEADERS)
        res = https.getresponse()
        assert res.status == status, (method, path, res.status, status)
        body = res.read()
        if status == 200:
            assert body == b"ok", (method, path, body)

    https.request("POST", "/api/transcriber/upload", body=b"x" * UPLOAD, headers=HEADERS)
    res = https.getresponse()
    assert res.status == 200 and res.read() == str(UPLOAD).encode(), "Near-limit upload"

    https.request("GET", "/api/chat/stream", headers=HEADERS)
    res = https.getresponse()
    assert res.status == 200 and res.headers["Content-Type"] == "text/event-stream"
    assert res.readline() + res.readline() == STREAM[0], "First event before upstream completion"
    ack = HTTPConnection(host, 18080, timeout=5)
    ack.request("GET", "/stream-read")
    assert ack.getresponse().read() == b"ok"
    ack.close()
    assert res.read() == STREAM[1], "Second event"
    https.close()

    for label, request_line, extra_header, status in (
        ("Odd protocol", f"GET /health {ODD_PROTOCOL}", "", 200),
        ("Oversized header", "GET /health HTTP/1.1", f"X-Fixture: {LARGE_HEADER * 500}\r\n", 400),
        ("Absolute form", f"GET http://{ABSOLUTE_USER}:{ABSOLUTE_PASSWORD}@{HOST}/api/auth/{TOKEN} HTTP/1.1", "", 400),
    ):
        with context.wrap_socket(socket.create_connection((host, port), timeout=5), server_hostname=HOST) as client:
            client.sendall(f"{request_line}\r\nHost: {HOST}\r\nConnection: close\r\n{extra_header}\r\n".encode())
            res = HTTPResponse(client)
            res.begin()
            assert res.status == status, (label, res.status, status)
            res.close()


def logs(work, peer):
    assert peer, "Missing client address"
    streams = {name: (Path(work) / name).read_bytes() for name in ("stdout", "stderr", "files")}
    for name, stream in streams.items():
        for marker in (ADDRESS, TOKEN, METHOD, peer, UNKNOWN_SEGMENT, ODD_PROTOCOL, LARGE_HEADER,
                       ABSOLUTE_USER, ABSOLUTE_PASSWORD, HEADERS["Authorization"].split()[1],
                       HEADERS["Referer"].rsplit("/", 1)[1], HEADERS["User-Agent"],
                       HEADERS["X-Forwarded-For"]):
            assert marker.encode() not in stream, f"Unexpected fixture value in {name}"
    assert b"start worker processes" in streams["stderr"], "No nginx process messages"
    assert not streams["files"], "Unexpected nginx log file contents"

    numbers = {"bytes": int, "request_time": (int, float)}
    text = ("time", "method", "route", "protocol", "status", "upstream_status",
            "upstream_connect_time", "upstream_response_time")
    fields = numbers | dict.fromkeys(text, str)
    actual = Counter()
    for line in streams["stdout"].splitlines():
        row = json.loads(line)
        assert row.keys() == fields.keys(), row
        assert all(isinstance(row[key], kind) for key, kind in fields.items()), row
        actual[row["method"], row["route"], row["protocol"], row["status"], row["upstream_status"]] += 1
    expected = Counter((method, route, "HTTP/1.1", str(status), str(status) if status != 404 else "")
                       for _, _, status, method, route in CASES)
    expected["POST", "/api/transcriber", "HTTP/1.1", "200", "200"] += 1
    expected["GET", "/api/chat", "HTTP/1.1", "200", "200"] += 1
    expected["GET", "/health", "<other>", "200", "200"] += 1
    expected["GET", "/health", "HTTP/1.1", "400", ""] += 1
    expected["<other>", "<other>", "<other>", "400", ""] += 1
    assert actual == expected, (actual, expected)


if __name__ == "__main__":
    {"upstream": upstream, "request": request, "logs": logs}[sys.argv[1]](*sys.argv[2:])
