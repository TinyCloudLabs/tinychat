#!/usr/bin/env node
// Local measurement stand-in for the TinyCloud backend: responds 404 JSON with CORS and logs request methods/paths.
import http from "node:http";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    port: { type: "string", default: process.env.BACKEND_STUB_PORT || "18788" },
    host: { type: "string", default: "127.0.0.1" },
  },
});

const port = Number.parseInt(values.port, 10) || 18788;
const log = [];

const server = http.createServer((req, res) => {
  const headers = {
    "access-control-allow-origin": req.headers.origin || "*",
    "access-control-allow-headers": "*",
    "access-control-allow-methods": "*",
    "access-control-allow-credentials": "true",
    "content-type": "application/json",
  };
  if (req.method === "OPTIONS") {
    res.writeHead(204, headers).end();
    return;
  }
  const pathOnly = (req.url || "/").split("?")[0];
  if (pathOnly === "/__log") {
    res.writeHead(200, headers).end(JSON.stringify({ count: log.length, requests: log }));
    return;
  }
  if (pathOnly === "/__reset" && req.method === "POST") {
    log.length = 0;
    res.writeHead(200, headers).end(JSON.stringify({ ok: true }));
    return;
  }
  log.push(`${req.method} ${pathOnly}`);
  res.writeHead(404, headers).end(JSON.stringify({ error: "stub" }));
});

server.listen(port, values.host, () => {
  console.log(`backend-stub listening on http://${values.host}:${port}`);
});
