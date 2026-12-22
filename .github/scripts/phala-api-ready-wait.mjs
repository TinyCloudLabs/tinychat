#!/usr/bin/env node
// Extra start-up window for the production API after `phala deploy --wait` stops waiting.
//
// `phala deploy --wait` waits 300 s for the CVM to report ready and then exits non-zero, even when the update was
// accepted and the backend is still starting. The deploy step then runs this: it polls the API's own server-info until
// it serves the deployed build (backendRevision == the deployed commit and backendVersion == backend/package.json),
// and the workflow continues with its usual checks. If the API never answers, or still serves another build at the
// deadline, this exits 1 and the deploy fails as before.
//
//   node .github/scripts/phala-api-ready-wait.mjs --url <server-info URL> --revision <full SHA> --version <version>
//
// Env: API_READY_EXTRA_WAIT_SECONDS (default 600), API_READY_POLL_SECONDS (default 10). Whole seconds, 0 or more.
// Exit codes: 0 the deployed build is live, 1 not live by the deadline, 2 bad arguments or settings.
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export const DEFAULT_WAIT_SECONDS = 600;
export const DEFAULT_POLL_SECONDS = 10;
export const REQUEST_TIMEOUT_MS = 15_000;

// A whole number of seconds from the environment; unset or empty means the default, anything else malformed throws.
export function seconds(name, value, fallback) {
  if (value === undefined || value === "") return fallback;
  if (!/^[0-9]+$/.test(value)) throw new Error(`${name} must be a whole number of seconds, got '${value}'`);
  return Number(value);
}

// One GET of server-info. Never throws: a network error, timeout, non-200 status or unreadable body is a miss.
export async function probeServerInfo(url, { fetchImpl = fetch, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  let response;
  try {
    response = await fetchImpl(url, {
      headers: { accept: "application/json", "cache-control": "no-cache" },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return { ok: false, detail: `no answer (${error?.name === "TimeoutError" ? `timed out after ${timeoutMs} ms` : error?.cause?.code || error?.message || error})` };
  }
  let body;
  try {
    body = await response.text();
  } catch (error) {
    return { ok: false, status: response.status, detail: `HTTP ${response.status}, body unreadable (${error?.message || error})` };
  }
  if (response.status !== 200) return { ok: false, status: response.status, detail: `HTTP ${response.status}` };
  let info;
  try {
    info = JSON.parse(body);
  } catch {
    return { ok: false, status: 200, detail: "HTTP 200, body is not JSON" };
  }
  const revision = typeof info?.backendRevision === "string" ? info.backendRevision : "";
  const version = typeof info?.backendVersion === "string" ? info.backendVersion : "";
  return { ok: true, status: 200, revision, version, detail: `HTTP 200 backendRevision=${revision || "?"} backendVersion=${version || "?"}` };
}

// Poll until server-info serves exactly { revision, version }, or the wait is over. At least one probe always runs.
export async function waitForServerInfo({
  url,
  revision,
  version,
  waitMs = DEFAULT_WAIT_SECONDS * 1000,
  intervalMs = DEFAULT_POLL_SECONDS * 1000,
  timeoutMs = REQUEST_TIMEOUT_MS,
  fetchImpl = fetch,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = console.log,
}) {
  const deadline = now() + waitMs;
  let last = { detail: "not probed" };
  for (let attempt = 1; ; attempt++) {
    last = await probeServerInfo(url, { fetchImpl, timeoutMs });
    const live = last.ok && last.revision === revision && last.version === version;
    const left = Math.max(0, Math.ceil((deadline - now()) / 1000));
    log(`Attempt ${attempt}: ${last.detail}${live ? "" : ` (${left} s left)`}`);
    if (live) return { live: true, attempts: attempt, revision: last.revision, version: last.version, detail: last.detail };
    const remaining = deadline - now();
    if (remaining <= 0) {
      return { live: false, attempts: attempt, revision: last.revision ?? "", version: last.version ?? "", detail: last.detail };
    }
    await sleep(Math.min(intervalMs, remaining));
  }
}

async function main(argv, env) {
  let values;
  let waitSeconds;
  let pollSeconds;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: { url: { type: "string" }, revision: { type: "string" }, version: { type: "string" } },
      strict: true,
    }));
    if (!values.url || !/^https?:\/\//.test(values.url)) throw new Error("--url must be the http(s) server-info URL");
    if (!/^[0-9a-f]{40}$/.test(values.revision ?? "")) throw new Error("--revision must be a full 40-character commit SHA");
    if (!values.version) throw new Error("--version is required");
    waitSeconds = seconds("API_READY_EXTRA_WAIT_SECONDS", env.API_READY_EXTRA_WAIT_SECONDS, DEFAULT_WAIT_SECONDS);
    pollSeconds = seconds("API_READY_POLL_SECONDS", env.API_READY_POLL_SECONDS, DEFAULT_POLL_SECONDS);
    if (pollSeconds < 1) throw new Error("API_READY_POLL_SECONDS must be at least 1");
  } catch (error) {
    console.error(`::error title=API start-up wait::${error.message}`);
    return 2;
  }

  console.log(`Waiting up to ${waitSeconds} s for ${values.url} to serve backendRevision=${values.revision} backendVersion=${values.version} (every ${pollSeconds} s)`);
  const result = await waitForServerInfo({
    url: values.url,
    revision: values.revision,
    version: values.version,
    waitMs: waitSeconds * 1000,
    intervalMs: pollSeconds * 1000,
  });
  if (result.live) {
    console.log(`The API serves the deployed build (attempt ${result.attempts}).`);
    return 0;
  }
  console.error(
    `::error title=API not ready::${values.url} did not serve backendRevision=${values.revision} backendVersion=${values.version} within ${waitSeconds} s after the Phala ready wait. Last result: ${result.detail}`,
  );
  return 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await main(process.argv.slice(2), process.env);
}
