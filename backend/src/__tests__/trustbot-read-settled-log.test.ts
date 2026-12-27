import { afterEach, expect, test } from "bun:test";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { TinyCloudNode } from "@tinycloud/node-sdk";
import express from "express";
import { load as loadYaml } from "js-yaml";
import { createApiBodyParser } from "../body-parsing.js";
import { createBotsServiceGuardRouter } from "../bots-service-routes.js";
import { signedCallHeader } from "../bots-signed-call.js";
import { configureRequestLogAccountHash, requestLogAccountHash } from "../request-context.js";
import { createTrustBotReadsInternalRouter, TRUSTBOT_READS_INTERNAL_PREFIX } from "../routes/trustbot-reads.js";
import type { BotsConfig } from "../routes/bots.js";
import { createReadAudit, emitReadSettled, readSettledEvent, type ReadAuditAttempt, type TrustBotReadSettledEvent } from "../trustbot-reads/audit.js";
import { ReadGrantRefused, type TrustBotReadGrants } from "../trustbot-reads/grants.js";

// TC-4423: every settled owner-read attempt ships one closed `trustbot_read_settled` line; a refused read is visible too.
const root = resolve(import.meta.dir, "../../..");
const owner = `did:pkh:eip155:1:0x${"ab".repeat(20)}`;
const other = `did:pkh:eip155:1:0x${"cd".repeat(20)}`;
const secret = "t".repeat(64);
const tool = "tinycloud_find_meetings";
const at = "2026-11-23T12:00:00.000Z";
const attempt: ReadAuditAttempt = { owner, area: "meetings", tool, at };
const lines: TrustBotReadSettledEvent[] = [];
afterEach(() => { lines.length = 0; configureRequestLogAccountHash(undefined); });

function storage() {
  const values = new Map<string, { data: string; headers: { etag: string } }>();
  const events: string[] = [];
  let reject: "all" | "settlement" | undefined;
  let revision = 0;
  const missing = (key: string) => ({ ok: false, error: { code: "KV_NOT_FOUND", service: "kv", message: `Key not found: ${key}` } });
  const get = (key: string) => values.has(key) ? { ok: true, data: values.get(key) } : missing(key);
  const node = {
    kv: {
      async get(key: string) { return get(key); },
      async put(key: string, data: string, condition: { ifMatch?: string; ifNoneMatch?: string }) {
        if (reject === "all" || (reject === "settlement" && condition.ifMatch) ||
          (condition.ifNoneMatch && values.has(key)) ||
          (condition.ifMatch && values.get(key)?.headers.etag !== condition.ifMatch)) {
          return { ok: false, error: { code: "KV_WRITE_FAILED", message: "private error text" } };
        }
        values.set(key, { data, headers: { etag: `"${++revision}"` } });
        events.push((JSON.parse(data) as { outcome: string }).outcome);
        return { ok: true };
      },
      async list({ prefix, cursor }: { prefix: string; cursor?: string }) {
        const matching = [...values.keys()].sort().filter(key => key.startsWith(prefix) && (!cursor || key > cursor));
        const keys = matching.slice(0, 2);
        const truncated = matching.length > keys.length;
        return { ok: true, data: { keys, truncated, nextCursor: truncated ? keys.at(-1) : undefined } };
      },
      async batchGet(keys: string[]) {
        return { ok: true, data: { results: keys.map(key => ({ key, result: get(key) })) } };
      },
      async delete(key: string) { values.delete(key); return { ok: true }; },
    },
  } as unknown as TinyCloudNode;
  return {
    node, values, events,
    rejectWrites: (mode: typeof reject = "all") => { reject = mode; },
  };
}

async function withRoute(run: (fixture: ReturnType<typeof storage> & {
  post(path: string, body: unknown, signature?: { owner?: string; secret?: string }): Promise<Response>;
}) => Promise<void>, refusal?: ConstructorParameters<typeof ReadGrantRefused>[0], auditEnabled = true) {
  const fixture = storage();
  const grants = {
    async assertAreaSelected() { if (refusal) throw new ReadGrantRefused(refusal); },
    async access() {
      fixture.events.push("access");
      if (refusal) throw new ReadGrantRefused(refusal);
      return {
        sql: { db: () => ({ query: async () => { fixture.events.push("query"); return { ok: true, data: { rows: [] } }; } }) },
      };
    },
  } as unknown as TrustBotReadGrants;
  const config = { accountAllowed: (address: string) => owner.endsWith(address) } as BotsConfig;
  const app = express();
  app.use(createBotsServiceGuardRouter());
  app.use(createApiBodyParser());
  app.use(TRUSTBOT_READS_INTERNAL_PREFIX, createTrustBotReadsInternalRouter({
    grants, config, callSecret: secret, audit: auditEnabled ? createReadAudit(fixture.node, Date.now, (attempt, outcome) => lines.push(readSettledEvent(attempt, outcome))) : undefined,
  }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const port = (server.address() as AddressInfo).port;
    await run({
      ...fixture,
      post(name, input, signature = {}) {
        const path = `${TRUSTBOT_READS_INTERNAL_PREFIX}/${name}`;
        const body = JSON.stringify(input);
        const authorization = signedCallHeader(signature.secret ?? secret, {
          direction: "to-backend", environment: "private", owner: signature.owner ?? owner, bot: "main", method: "POST", path, body,
        });
        return fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { authorization, "content-type": "application/json" }, body });
      },
    });
  } finally {
    server.closeAllConnections();
    server.close();
  }
}


test("an approved read ships exactly one line, with its closed area, tool and outcome and the account pseudonym", async () => {
  configureRequestLogAccountHash("k".repeat(64));
  await withRoute(async ({ post }) => {
    expect(await (await post(tool, { args: { limit: 3 } })).json()).toMatchObject({ ok: true });
  });
  const expectedHash = requestLogAccountHash(`0x${"ab".repeat(20)}`)!.slice(0, 12);
  expect(lines).toEqual([{ event: "trustbot_read_settled", read_area: "meetings", read_tool: tool, read_outcome: "ok", tenant_hash: expectedHash }]);
  expect(expectedHash).toMatch(/^[0-9a-f]{12}$/);
});

test("a refused read ships exactly one line with the refusal as its outcome", async () => {
  await withRoute(async ({ post }) => {
    expect(await (await post(tool, { args: {} })).json()).toEqual({ ok: false, error: "off" });
  }, "none");
  expect(lines).toEqual([{ event: "trustbot_read_settled", read_area: "meetings", read_tool: tool, read_outcome: "no_grant" }]);
});

test("a read whose first audit write fails is refused and ships one unavailable line", async () => {
  await withRoute(async ({ post, rejectWrites }) => {
    rejectWrites();
    expect(await (await post(tool, { args: {} })).json()).toEqual({ ok: false, error: "unavailable" });
  });
  expect(lines).toEqual([{ event: "trustbot_read_settled", read_area: "meetings", read_tool: tool, read_outcome: "unavailable" }]);
});

test("a refusal report from the bots service ships one line; a settlement that does not write ships none", async () => {
  await withRoute(async ({ post, rejectWrites }) => {
    expect((await post("audit/refusal", { owner, area: "feed_chats", tool: "read_chat", outcome: "budget" })).status).toBe(204);
    expect(lines).toEqual([{ event: "trustbot_read_settled", read_area: "feed_chats", read_tool: "read_chat", read_outcome: "budget" }]);
    lines.length = 0;
    rejectWrites("settlement");
    expect((await post("audit/refusal", { owner, area: "meetings", tool, outcome: "busy" })).status).toBe(503);
    expect(lines).toEqual([]);
  });
});

test("settling the same attempt twice ships once, and the line holds no owner id, argument or content", async () => {
  const { node } = storage();
  const audit = createReadAudit(node, () => Date.parse(at), (attempt, outcome) => lines.push(readSettledEvent(attempt, outcome)));
  const id = await audit.begin(attempt);
  await audit.settle(id, "ok");
  await audit.settle(id, "ok");
  expect(lines).toHaveLength(1);
  const text = JSON.stringify(lines);
  expect(text).not.toContain("abab");
  expect(text).not.toContain("did:pkh");
  expect(Object.keys(lines[0]!).sort()).toEqual(["event", "read_area", "read_outcome", "read_tool"]);
});

test("a value outside a closed list is shipped as other", () => {
  expect(readSettledEvent({ owner, area: "telegram", tool: "private_token" }, "PRIVATE_TEXT")).toEqual({
    event: "trustbot_read_settled", read_area: "other", read_tool: "other", read_outcome: "other",
  });
});

test("the real emitter writes one JSON line to stdout and a failing write never reaches the read", () => {
  const written: string[] = [];
  const original = process.stdout.write;
  try {
    process.stdout.write = ((chunk: string | Uint8Array) => { written.push(String(chunk)); return true; }) as typeof process.stdout.write;
    emitReadSettled({ owner: owner as ReadAuditAttempt["owner"], area: "meetings", tool }, "ok");
    process.stdout.write = (() => { throw new Error("PRIVATE_WRITE_ERROR"); }) as typeof process.stdout.write;
    expect(() => emitReadSettled({ owner: owner as ReadAuditAttempt["owner"], area: "meetings", tool }, "ok")).not.toThrow();
  } finally { process.stdout.write = original; }
  expect(written).toHaveLength(1);
  expect(JSON.parse(written[0]!)).toEqual({ event: "trustbot_read_settled", read_area: "meetings", read_tool: tool, read_outcome: "ok" });
});

test.skipIf(!process.env.VECTOR_BIN)("the real Vector ships the closed line and drops off-list values and hostile extra fields", async () => {
  const scratch = mkdtempSync("/var/tmp/tc4423-vector-");
  try {
    const shipped = loadYaml(await Bun.file(join(root, "log-shipper/vector.yaml")).text()) as {
      transforms: Record<string, { inputs: string[] }>;
      sinks: { betterstack: { inputs: string[] } };
    };
    shipped.transforms.redact.inputs = ["stdin"];
    const config = { sources: { stdin: { type: "stdin", decoding: { codec: "json" } } }, transforms: shipped.transforms,
      sinks: { out: { type: "console", inputs: shipped.sinks.betterstack.inputs, encoding: { codec: "json" } } } };
    const path = join(scratch, "vector.json");
    writeFileSync(path, JSON.stringify(config));
    const good = { event: "trustbot_read_settled", read_area: "meetings", read_tool: tool, read_outcome: "ok", tenant_hash: "aabbccddeeff" };
    const events = [
      good,
      { ...good, read_area: "feed_chats", read_tool: "read_chat", read_outcome: "budget", tenant_hash: "not-a-hash" },
      { ...good, read_area: "telegram" },
      { ...good, read_tool: "PRIVATE_TOOL_CANARY" },
      { ...good, read_outcome: "alice@example.com" },
      { ...good, read_outcome: 5 },
    ];
    const input = events.map(event => JSON.stringify({ "_tc.logship": "tinychat-backend", level: 6,
      message: JSON.stringify({ ...event, owner, args: { query: "PRIVATE_QUERY_CANARY" }, text: "PRIVATE_TEXT_CANARY", duration_ms: 12 }) })).join("\n") + "\n";
    const proc = Bun.spawn([process.env.VECTOR_BIN!, "--quiet", "--config", path], {
      env: { PATH: process.env.PATH ?? "", HOME: scratch, TC_HOME: scratch, VECTOR_LOG: "error" },
      stdin: new Blob([input]), stdout: "pipe", stderr: "pipe", timeout: 60_000,
    });
    const out = await new Response(proc.stdout).text();
    const err = await new Response(proc.stderr).text();
    expect(await proc.exited, err).toBe(0);
    const rows = out.split("\n").filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
      .filter(row => row.event === "trustbot_read_settled");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ svc: "backend", level: "info", read_area: "meetings", read_tool: tool, read_outcome: "ok", tenant_hash: "aabbccddeeff" });
    expect(rows[1]).toMatchObject({ read_area: "feed_chats", read_tool: "read_chat", read_outcome: "budget" });
    expect(rows[1]).not.toHaveProperty("tenant_hash");
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual(expect.arrayContaining(["event", "level", "read_area", "read_outcome", "read_tool", "svc", "ts"]));
      for (const key of ["owner", "args", "text", "duration_ms"]) expect(row).not.toHaveProperty(key);
    }
    expect(out).not.toContain("CANARY");
    expect(out).not.toContain("alice@example.com");
    expect(out).not.toContain("0xabab");
    expect(out).not.toContain("did:pkh");
    // The line is its own lane: it never counts toward the summary's other_count.
    expect(out).not.toContain("\"other_count\":1");
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}, 120_000);
