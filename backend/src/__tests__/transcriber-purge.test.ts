// TC-3136: Remove (and the account-deletion step) must purge the capture provider's copy and PROVE it.
// The proof is the private transcription API's read-back: not-found. A purge that cannot be confirmed
// keeps the entry as "deleting" and the sweeper retries with backoff; nothing is dropped silently.
// Mock ptx API and in-memory index only; no real recording is touched.

import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { join, resolve } from "node:path";
import express from "express";
import { load as loadYaml } from "js-yaml";

import { createTranscriberRouter } from "../routes/transcriber.js";
import { BackendStorageLane } from "../services/backend-storage-lane.js";
import { JsonTranscriberIndexStore, KvPreconditionFailedError, MemoryTranscriberIndexStore, type JsonKv } from "../services/transcriber-index.js";
import { LOGGED_CODES, LOGGED_REASONS, PurgeSweeper, purgeBackoffMs, purgeMeeting } from "../services/transcriber-purge.js";
import { createTranscriptionApiClient, TranscriptionApiError, type TranscriptionApiClient, type TranscriptionMeeting } from "../services/transcription-api.js";

const OWNER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

type DeleteMode = "ok" | "retain" | "fail";

function fakePtx() {
  const store = new Map<string, TranscriptionMeeting>();
  const modes = new Map<string, DeleteMode>();
  const calls: string[] = [];
  let failuresLeft = 0;
  const add = (id: string, owner: string | undefined = OWNER, mode: DeleteMode = "ok") => {
    store.set(id, {
      id, object: "meeting", status: "completed", platform: "jitsi", meeting_url: "https://meet.jit.si/x",
      created_at: "2026-11-17T10:00:00.000Z", metadata: owner ? { tinychat_address: owner } : {},
    } as TranscriptionMeeting);
    modes.set(id, mode);
  };
  const api = {
    async getMeeting(id: string) {
      calls.push(`get:${id}`);
      const m = store.get(id);
      if (!m) throw new TranscriptionApiError(404, "meeting_not_found", "no such meeting");
      return m;
    },
    async deleteMeeting(id: string) {
      calls.push(`delete:${id}`);
      if (!store.has(id)) throw new TranscriptionApiError(404, "meeting_not_found", "no such meeting");
      if (failuresLeft > 0) { failuresLeft--; throw new TranscriptionApiError(503, "provider_unavailable", "x"); }
      const mode = modes.get(id);
      if (mode === "fail") throw new TranscriptionApiError(503, "provider_unavailable", "x");
      if (mode === "ok") store.delete(id);
    },
    async lookupMeetingByIdempotencyKey() { return null; },
  } as unknown as TranscriptionApiClient;
  return { api, store, modes, calls, add, failNext: (n: number) => { failuresLeft = n; } };
}

async function setup(owned: Array<[string, DeleteMode?]> = []) {
  const ptx = fakePtx();
  const index = new MemoryTranscriberIndexStore();
  for (const [id, mode] of owned) { ptx.add(id, OWNER, mode); await index.add(OWNER, id); }
  const sweeper = new PurgeSweeper(ptx.api, index, { now: () => clock.now });
  const clock = { now: 1_000_000 };
  const app = express();
  app.use((req, _res, next) => { req.user = { address: OWNER }; next(); });
  app.use("/api/transcriber/meetings", createTranscriberRouter({ api: ptx.api, index, purger: sweeper, purgeDelaysMs: [0, 0, 0] }));
  return { ptx, index, sweeper, clock, app };
}

async function withServer<T>(app: express.Express, fn: (base: string) => Promise<T>): Promise<T> {
  const server = await new Promise<Server>((r) => { const s = app.listen(0, () => r(s)); });
  try {
    return await fn(`http://localhost:${(server.address() as { port: number }).port}`);
  } finally {
    await new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r())));
  }
}

const call = async (base: string, path: string, method = "GET") => {
  const response = await fetch(`${base}${path}`, { method });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};

const BASE = "/api/transcriber/meetings";

describe("Remove purges upstream and reads it back", () => {
  test("delete then read-back not-found: 204 and the entry is gone", async () => {
    const h = await setup([["mtg_1"]]);
    await withServer(h.app, async (base) => {
      expect((await call(base, `${BASE}/mtg_1`, "DELETE")).status).toBe(204);
    });
    expect(h.ptx.calls).toEqual(["get:mtg_1", "delete:mtg_1", "get:mtg_1"]);
    expect(await h.index.list(OWNER)).toEqual([]);
  });

  test("an already-purged meeting (upstream 404) is a clean 204: idempotent", async () => {
    const h = await setup([["mtg_1"]]);
    h.ptx.store.delete("mtg_1");
    await withServer(h.app, async (base) => {
      expect((await call(base, `${BASE}/mtg_1`, "DELETE")).status).toBe(204);
      expect((await call(base, `${BASE}/mtg_1`, "DELETE")).status).toBe(404); // already off the list
    });
    expect(h.ptx.calls.filter((c) => c.startsWith("delete:"))).toEqual([]);
    expect(await h.index.list(OWNER)).toEqual([]);
  });

  test("a transient upstream failure is retried inside the request", async () => {
    const h = await setup([["mtg_1"]]);
    h.ptx.failNext(1);
    await withServer(h.app, async (base) => {
      expect((await call(base, `${BASE}/mtg_1`, "DELETE")).status).toBe(204);
    });
    expect(h.ptx.calls.filter((c) => c === "delete:mtg_1")).toHaveLength(2);
    expect(await h.index.list(OWNER)).toEqual([]);
  });

  test("a delete upstream that answers 2xx but still reads back is NOT gone: 202 deleting, entry kept, then the sweeper converges", async () => {
    const h = await setup([["mtg_1", "retain"]]);
    await withServer(h.app, async (base) => {
      const r = await call(base, `${BASE}/mtg_1`, "DELETE");
      expect(r).toEqual({ status: 202, body: { id: "mtg_1", status: "deleting" } });
      expect(h.ptx.calls.filter((c) => c === "delete:mtg_1")).toHaveLength(3);
      // Still listed, as deleting, never silently dropped; the owner cannot mistake it for gone.
      expect(await h.index.list(OWNER)).toEqual(["mtg_1"]);
      const listed = await call(base, BASE);
      expect(listed.body.meetings).toEqual([{ id: "mtg_1", unavailable: true, deleting: true }]);

      // Backoff: not due yet right after the in-request tries? The first sweep is due (nextAt 0), fails, and backs off.
      h.ptx.calls.length = 0;
      expect(await h.sweeper.sweep()).toEqual({ attempted: 1, gone: 0 });
      const attemptsAfterFirst = (await h.index.entries(OWNER)).purging?.mtg_1;
      expect(attemptsAfterFirst).toMatchObject({ attempts: 1, nextAt: h.clock.now + purgeBackoffMs(1) });
      h.ptx.calls.length = 0;
      expect(await h.sweeper.sweep()).toEqual({ attempted: 0, gone: 0 });
      expect(h.ptx.calls).toEqual([]); // not due: no upstream traffic

      // The provider recovers; once due, the sweeper deletes, reads back not-found, and drops the entry.
      h.ptx.modes.set("mtg_1", "ok");
      h.clock.now += purgeBackoffMs(1);
      expect(await h.sweeper.sweep()).toEqual({ attempted: 1, gone: 1 });
    });
    expect(await h.index.list(OWNER)).toEqual([]);
    expect(h.ptx.store.has("mtg_1")).toBe(false);
  });

  test("an own entry the provider attributes to someone else is dropped from the list, nothing is deleted upstream, and the caller is told (200 not_deleted)", async () => {
    const h = await setup();
    h.ptx.add("mtg_theirs", OTHER);
    await h.index.add(OWNER, "mtg_theirs");
    await withServer(h.app, async (base) => {
      expect(await call(base, `${BASE}/mtg_theirs`, "DELETE")).toEqual({ status: 200, body: { id: "mtg_theirs", status: "not_deleted" } });
    });
    expect(h.ptx.calls.filter((c) => c.startsWith("delete:"))).toEqual([]);
    expect(h.ptx.store.has("mtg_theirs")).toBe(true);
    expect(await h.index.list(OWNER)).toEqual([]);
  });

  test("an own entry with no attribution at all is also reported as not_deleted, never as a clean 204", async () => {
    const h = await setup();
    h.ptx.add("mtg_bare", "");
    await h.index.add(OWNER, "mtg_bare");
    await withServer(h.app, async (base) => {
      expect(await call(base, `${BASE}/mtg_bare`, "DELETE")).toEqual({ status: 200, body: { id: "mtg_bare", status: "not_deleted" } });
    });
    expect(h.ptx.store.has("mtg_bare")).toBe(true);
  });

  test("backoff grows and is capped; a restarted sweeper picks up stuck purges from the index", async () => {
    expect([1, 2, 3, 4].map(purgeBackoffMs)).toEqual([30_000, 60_000, 120_000, 240_000]);
    expect(purgeBackoffMs(50)).toBe(3_600_000);
    const h = await setup([["mtg_1", "retain"]]);
    await withServer(h.app, async (base) => { await call(base, `${BASE}/mtg_1`, "DELETE"); });
    const restarted = new PurgeSweeper(h.ptx.api, h.index, { now: () => h.clock.now });
    await restarted.seed();
    h.ptx.modes.set("mtg_1", "ok");
    expect(await restarted.sweep()).toEqual({ attempted: 1, gone: 1 });
    expect(await h.index.list(OWNER)).toEqual([]);
  });
});

describe("DELETE / (the step before account deletion)", () => {
  test("purges every own recording, drops shared ones from the list only, and reports what is still deleting", async () => {
    const h = await setup([["mtg_1"], ["mtg_2"], ["mtg_3", "retain"]]);
    h.ptx.add("mtg_shared", OTHER);
    await h.index.addShared(OWNER, "mtg_shared", { ownerAddress: OTHER, title: "t", scheduledStart: "" } as never);
    await withServer(h.app, async (base) => {
      const r = await call(base, BASE, "DELETE");
      expect(r).toEqual({ status: 202, body: { removed: 3, deleting: 1, listOnly: 1, notDeleted: 0, privateCloudDeleted: null } }); // listOnly: the shared one
    });
    expect(h.ptx.store.has("mtg_shared")).toBe(true); // the owner's copy is theirs
    expect([...h.ptx.store.keys()].sort()).toEqual(["mtg_3", "mtg_shared"]);
    expect(await h.index.list(OWNER)).toEqual(["mtg_3"]);
    expect(Object.keys((await h.index.entries(OWNER)).purging ?? {})).toEqual(["mtg_3"]);

    h.ptx.modes.set("mtg_3", "ok");
    await withServer(h.app, async (base) => {
      // Idempotent: asking again finishes the stuck one and reports a clean 200.
      expect(await call(base, BASE, "DELETE")).toEqual({ status: 200, body: { removed: 1, deleting: 0, listOnly: 0, notDeleted: 0, privateCloudDeleted: null } });
    });
    expect(h.ptx.store.has("mtg_3")).toBe(false);
    expect(await h.index.list(OWNER)).toEqual([]);
  });

  test("an own entry the provider does not attribute to this address is counted as notDeleted, not as shared or deleted", async () => {
    const h = await setup([["mtg_1"]]);
    h.ptx.add("mtg_foreign", OTHER); // listed as ours, but the provider says another address created it
    await h.index.add(OWNER, "mtg_foreign");
    h.ptx.add("mtg_bare", ""); // no attribution at all (empty metadata)
    await h.index.add(OWNER, "mtg_bare");
    await withServer(h.app, async (base) => {
      expect(await call(base, BASE, "DELETE")).toEqual({ status: 200, body: { removed: 3, deleting: 0, listOnly: 0, notDeleted: 2, privateCloudDeleted: null } });
    });
    expect([...h.ptx.store.keys()].sort()).toEqual(["mtg_bare", "mtg_foreign"]); // only the confirmed own one was deleted
    expect(await h.index.list(OWNER)).toEqual([]);
  });
});

// The attribution the purge relies on must hold end to end: the stamp this router sends on create is the one
// it reads back on Remove. Real transcription client against a wire-level fake that, like ptx, stores the
// request's metadata and returns it on every read; nothing here is injected as a pre-stamped meeting.
describe("the stamp written on create is the stamp Remove reads back", () => {
  test("a recording created through the router is attributed to its creator, deleted at the provider, and read back gone", async () => {
    const wire = new Map<string, Record<string, unknown>>();
    const seen: string[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const { pathname } = new URL(String(url));
      const method = init?.method ?? "GET";
      seen.push(`${method} ${pathname}`);
      const notFound = () => Response.json({ error: { code: "meeting_not_found", message: "no such meeting" } }, { status: 404 });
      if (method === "POST" && pathname === "/v1/meetings") {
        const body = JSON.parse(String(init?.body)) as { meeting_url: string; metadata?: Record<string, unknown> };
        const meeting = { id: "mtg_wire", object: "meeting", status: "queued", platform: "jitsi", meeting_url: body.meeting_url,
          created_at: "2026-11-17T10:00:00.000Z", metadata: body.metadata ?? {} };
        wire.set(meeting.id, meeting);
        return Response.json(meeting, { status: 201 });
      }
      const id = pathname.split("/")[3] ?? "";
      if (method === "GET") return wire.has(id) ? Response.json(wire.get(id)) : notFound();
      if (method === "DELETE") {
        if (!wire.delete(id)) return notFound();
        return new Response(null, { status: 204 });
      }
      return Response.json({ error: { code: "unexpected", message: `${method} ${pathname}` } }, { status: 500 });
    }) as typeof fetch;
    const api = createTranscriptionApiClient({ baseUrl: "https://ptx.example", apiKey: "k", fetchImpl, sleep: async () => {} });
    const index = new MemoryTranscriberIndexStore();
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { address: OWNER }; next(); });
    app.use("/api/transcriber/meetings", createTranscriberRouter({ api, index, purgeDelaysMs: [0, 0, 0] }));
    await withServer(app, async (base) => {
      const created = await fetch(`${base}${BASE}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ meeting_url: "https://meet.jit.si/WireRoom" }),
      });
      expect(created.status).toBe(201);
      expect((wire.get("mtg_wire")?.metadata as { tinychat_address?: string }).tinychat_address).toBe(OWNER);
      const removed = await fetch(`${base}${BASE}/mtg_wire`, { method: "DELETE" });
      expect(removed.status).toBe(204); // not 200 not_deleted: the creator is recognised
    });
    expect(wire.has("mtg_wire")).toBe(false);
    expect(seen.filter((s) => s.startsWith("DELETE"))).toEqual(["DELETE /v1/meetings/mtg_wire"]);
    expect(seen.at(-1)).toBe("GET /v1/meetings/mtg_wire"); // read back after the delete, which found it gone
    expect(await index.list(OWNER)).toEqual([]);
  });
});

describe("a failed removal logs one line that says why", () => {
  const unconfirmed = (reason: string) => `Could not confirm the capture provider deleted the recording (${reason})`;
  const refused = (message: string, code: string | null = "provider_unavailable", status = 503) => new TranscriptionApiError(status, code, message);

  /** Runs `fn` and returns everything it wrote to stderr through the console. */
  async function stderrLines(fn: () => Promise<unknown>): Promise<string[]> {
    const lines: string[] = [];
    const spies = [spyOn(console, "warn"), spyOn(console, "error")].map((spy) => spy.mockImplementation((...args: unknown[]) => { lines.push(args.join(" ")); }));
    try {
      await fn();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    return lines;
  }

  const failingApi = (error: unknown) => {
    const ptx = fakePtx();
    ptx.add("mtg_1");
    ptx.api.deleteMeeting = async () => { throw error; };
    return ptx.api;
  };
  const linesFor = (error: unknown) => stderrLines(async () => {
    expect(await purgeMeeting(failingApi(error), OWNER, "mtg_1", { delaysMs: [0, 0, 0] })).toBe("failed");
  });

  test.each([
    "row_not_purged", "recordings_remain", "transcript_remains", "objects_remain", "object_store_unavailable",
    "provider_row_unlinked", "provider_row_mismatch", "provider_row_not_ours", "provider_row_unproven",
    "attributed_audio_remains", "not_found_unproven",
  ])("the service's reason %s is logged as is", async (reason) => {
    expect(await linesFor(refused(unconfirmed(reason)))).toEqual([
      `[transcriber] purge_unconfirmed code=provider_unavailable reason=${reason} upstream_status=503`,
    ]);
  });

  test("every code and reason token is short enough for the log shipper to keep", () => {
    // log-shipper/vector.yaml replaces any run of 32 or more of these characters, `=` included, before it reads the fields.
    const tokens = [...LOGGED_CODES.map((code) => `code=${code}`), ...LOGGED_REASONS.map((reason) => `reason=${reason}`)];
    expect(tokens).toContain("reason=object_store_unavailable");
    expect(tokens.filter((token) => token.length >= 32)).toEqual([]);
  });

  test.skipIf(!process.env.VECTOR_BIN)("the log shipper keeps every reason whole", async () => {
    const scratch = mkdtempSync("/var/tmp/transcriber-purge-vector-");
    try {
      const { transforms } = loadYaml(await Bun.file(resolve(import.meta.dir, "../../../log-shipper/vector.yaml")).text()) as {
        transforms: Record<string, Record<string, unknown>>;
      };
      const path = join(scratch, "vector.json");
      // The shipped redact and allowlist steps, read before the per-minute caps, which would drop some of these lines.
      writeFileSync(path, JSON.stringify({
        sources: { stdin: { type: "stdin", decoding: { codec: "json" } } },
        transforms: { redact: { ...transforms.redact, inputs: ["stdin"] }, allowlist: transforms.allowlist },
        sinks: { out: { type: "console", inputs: ["allowlist"], encoding: { codec: "json" } } },
      }));
      const input = LOGGED_REASONS.map((reason) => `${JSON.stringify({
        "_tc.logship": "tinychat-backend", level: 3,
        message: `[transcriber] purge_unconfirmed code=provider_unavailable reason=${reason} upstream_status=503 attempts=6 pending_since_ms=21600000`,
      })}\n`).join("");
      const proc = Bun.spawn([process.env.VECTOR_BIN!, "--quiet", "--config", path], {
        env: { PATH: process.env.PATH ?? "", HOME: scratch, VECTOR_LOG: "error" },
        stdin: new Blob([input]), stdout: "pipe", stderr: "pipe", timeout: 60_000,
      });
      const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      expect(await proc.exited, err).toBe(0);
      const rows = out.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(rows.map(({ ts: _ts, ...row }) => row)).toEqual(LOGGED_REASONS.map((reason) => ({
        svc: "backend", event: "backend_log_error", level: "error", component: "transcriber",
        code: "provider_unavailable", reason, upstream_status: 503,
      })));
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 120_000);

  test.each([
    [refused(unconfirmed("object_store_unconfigured")), "code=provider_unavailable reason=object_store_unset upstream_status=503"],
    [refused("Could not delete the meeting from the capture provider"), "code=provider_unavailable reason=provider_delete_failed upstream_status=503"],
    [refused("Another request for the same meeting code is in progress; try again"), "code=provider_unavailable reason=meeting_code_busy upstream_status=503"],
    [refused(unconfirmed("something_new")), "code=provider_unavailable reason=other upstream_status=503"],
    [refused("upstream 502", null, 502), "code=other reason=other upstream_status=502"],
    [refused("Invalid API key", "unauthorized", 401), "code=unauthorized reason=other upstream_status=401"],
    [new Error("unexpected"), "code=other reason=other"],
  ])("%s", async (error, fields) => {
    expect(await linesFor(error)).toEqual([`[transcriber] purge_unconfirmed ${fields}`]);
  });

  test("a recording that still reads back after the delete", async () => {
    const ptx = fakePtx();
    ptx.add("mtg_1", OWNER, "retain");
    expect(await stderrLines(() => purgeMeeting(ptx.api, OWNER, "mtg_1", { delaysMs: [0, 0, 0] })))
      .toEqual(["[transcriber] purge_unconfirmed code=other reason=still_readable"]);
  });

  test("a timeout and a refused connection, through the real client", async () => {
    const client = (baseUrl: string, options: { fetchImpl?: typeof fetch; requestTimeoutMs?: number } = {}) =>
      createTranscriptionApiClient({ baseUrl, apiKey: "k", sleep: async () => {}, ...options });
    const hangs = (() => new Promise<Response>(() => {})) as unknown as typeof fetch;
    const purge = (api: TranscriptionApiClient) => stderrLines(() => purgeMeeting(api, OWNER, "mtg_1", { delaysMs: [0] }));
    expect(await purge(client("https://ptx.example", { fetchImpl: hangs, requestTimeoutMs: 20 }))).toEqual(["[transcriber] purge_unconfirmed code=other reason=timeout"]);
    const closed = Bun.serve({ port: 0, fetch: () => new Response() });
    const url = `http://127.0.0.1:${closed.port}`;
    await closed.stop(true);
    expect(await purge(client(url))).toEqual(["[transcriber] purge_unconfirmed code=other reason=connection_failed"]);
  });

  test("nothing from the service's text or code reaches the line", async () => {
    const texts = [
      `${unconfirmed("x) reason=foo upstream_status=200")} mtg_1 ${OWNER}`,
      `${unconfirmed("provider_row_unlinked")}\n[transcriber] code=forged reason=forged`,
      unconfirmed(`provider_row_unlinked) token=tc_live_secret https://meet.example/x (`),
      unconfirmed("mtg_1"),
    ];
    for (const text of texts) {
      for (const code of [text, "mtg_1", `ok code=forged ${OWNER}`, "provider_unavailable\n", "Provider_Unavailable"]) {
        expect(await linesFor(refused(text, code))).toEqual(["[transcriber] purge_unconfirmed code=other reason=other upstream_status=503"]);
      }
    }
  });

  test("Remove logs one line for its in-request tries, and each sweeper retry logs one line with its count and wait", async () => {
    const h = await setup([["mtg_1"]]);
    h.ptx.api.deleteMeeting = async () => { throw refused(unconfirmed("provider_row_unlinked")); };
    const reason = "[transcriber] purge_unconfirmed code=provider_unavailable reason=provider_row_unlinked upstream_status=503";
    await withServer(h.app, async (base) => {
      expect(await stderrLines(() => call(base, `${BASE}/mtg_1`, "DELETE"))).toEqual([reason]);
    });
    const { since } = (await h.index.entries(OWNER)).purging!.mtg_1!;
    for (let attempts = 1; attempts <= 6; attempts++) {
      h.clock.now = since + attempts * 3_600_000;
      expect(await stderrLines(() => h.sweeper.sweep())).toEqual([`${reason} attempts=${attempts} pending_since_ms=${attempts * 3_600_000}`]);
    }
  });

  test("a removal's retries are logged with console.warn, and with console.error from the 5th attempt", async () => {
    const h = await setup([["mtg_1", "retain"]]);
    await h.index.markPurging(OWNER, "mtg_1");
    h.sweeper.track(OWNER);
    const levels: string[] = [];
    const warn = spyOn(console, "warn").mockImplementation(() => { levels.push("warn"); });
    const error = spyOn(console, "error").mockImplementation(() => { levels.push("error"); });
    try {
      for (let attempt = 1; attempt <= 6; attempt++) {
        await h.sweeper.sweep();
        h.clock.now += 3_600_000;
      }
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
    expect(levels).toEqual(["warn", "warn", "warn", "warn", "error", "error"]);
  });

  test("a failed index write has its own line", async () => {
    const h = await setup([["mtg_1", "retain"]]);
    await h.index.markPurging(OWNER, "mtg_1");
    h.sweeper.track(OWNER);
    h.index.notePurgeAttempt = async () => { throw new Error(`write failed for ${OWNER}`); };
    const lines = await stderrLines(() => h.sweeper.sweep());
    expect(lines).toHaveLength(2);
    expect(lines[0]).toStartWith("[transcriber] purge_unconfirmed code=other reason=still_readable attempts=1 ");
    expect(lines[1]).toBe("[transcriber] purge_index_write_failed reason=index_write_failed");
  });
});

describe("the sweeper's retry times with the stored index", () => {
  afterEach(() => { setSystemTime(); });

  /** The backend KV as the index uses it: versioned reads, conditional writes and, when `feed` is on, a change feed. */
  function versionedKv(feed: boolean) {
    const rows = new Map<string, { value: unknown; etag: string }>();
    const log: string[] = [];
    let conflicts = 0;
    const put = (key: string, value: unknown) => {
      const etag = `"v${log.push(key)}"`;
      rows.set(key, { value: structuredClone(value), etag });
      return etag;
    };
    const kv: JsonKv = {
      async get<T>(key: string) { return structuredClone(rows.get(key)?.value ?? null) as T | null; },
      async put(key, value) { put(key, value); },
      async remove(key) { rows.delete(key); log.push(key); },
      async keys(prefix) { return [...rows.keys()].filter((key) => key.startsWith(prefix)); },
      async getWithEtag<T>(key: string) {
        const row = rows.get(key);
        return row ? { value: structuredClone(row.value) as T, etag: row.etag } : { value: null };
      },
      async putConditional(key, value, condition) {
        const etag = rows.get(key)?.etag;
        if (condition.ifNoneMatch ? etag !== undefined : etag !== condition.ifMatch) {
          conflicts++;
          throw new KvPreconditionFailedError();
        }
        return put(key, value);
      },
      async changes(_prefix, cursor) {
        if (!feed) return null;
        return { changes: log.slice(Number(cursor ?? 0)).map((key) => ({ key, deleted: !rows.has(key) })), cursor: String(log.length), more: false };
      },
    };
    return { kv, conflicts: () => conflicts };
  }

  test.each([["with", true], ["without", false]])("%s the change feed, each retry waits for its stored time across cache refreshes, another writer and a restart", async (_name, feed) => {
    const start = Date.now();
    let now = start;
    setSystemTime(now);
    const { kv, conflicts } = versionedKv(feed);
    const ptx = fakePtx();
    ptx.add("mtg_1", OWNER, "retain");
    const boot = async () => {
      const index = new JsonTranscriberIndexStore(kv, new BackendStorageLane());
      const sweeper = new PurgeSweeper(ptx.api, index, { now: () => now });
      await sweeper.seed();
      return sweeper;
    };
    const other = new JsonTranscriberIndexStore(kv, new BackendStorageLane());
    await other.add(OWNER, "mtg_1");
    await other.markPurging(OWNER, "mtg_1");

    let sweeper = await boot();
    const triedAt: number[] = [];
    for (let minute = 0; minute <= 300; minute++) {
      now = start + minute * 60_000;
      setSystemTime(now);
      if (minute === 20 || minute === 100) sweeper = await boot();
      if (minute % 7 === 0) await other.add(OWNER, `mtg_other_${minute}`); // makes this process's cached copy stale
      if ((await sweeper.sweep()).attempted === 1) {
        triedAt.push(minute);
        const stored = await new JsonTranscriberIndexStore(kv, new BackendStorageLane()).entries(OWNER);
        expect(stored.purging?.mtg_1).toEqual({ since: start, attempts: triedAt.length, nextAt: now + purgeBackoffMs(triedAt.length) });
      }
    }
    // Sweeps run once a minute; the waits are 30 s, 1, 2, 4, 8, 16 and 32 minutes, then an hour.
    expect(triedAt).toEqual([0, 1, 2, 4, 8, 16, 32, 64, 124, 184, 244]);
    expect(conflicts()).toBeGreaterThan(0);
    expect(await new JsonTranscriberIndexStore(kv, new BackendStorageLane()).list(OWNER)).toHaveLength(44); // no write was lost
  });
});
