// The gateway's route for TrustBot's vault file tools: answers, and the one diagnostic line an unavailable read leaves.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import express from "express";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createApiBodyParser } from "../body-parsing.js";
import { createBotsServiceGuardRouter } from "../bots-service-routes.js";
import { signedCallHeader } from "../bots-signed-call.js";
import { DelegationActivationError } from "../portable-delegation.js";
import { createTrustBotReadsInternalRouter, TRUSTBOT_READS_INTERNAL_PREFIX } from "../routes/trustbot-reads.js";
import type { BotsConfig } from "../routes/bots.js";
import { VAULT_FILES_INDEX_KEY } from "../trustbot-reads/files.js";
import { ReadGrantRefused, type TrustBotReadGrants } from "../trustbot-reads/grants.js";

const secret = "c".repeat(64);
const address = `0x${"cd".repeat(20)}`;
const owner = `did:pkh:eip155:1:${address}`;

let mode: "ok" | "activation_failed" | "node_failed" = "ok";
let forgotten = 0;
const grants = {
  async assertAreaSelected() {},
  async access() {
    if (mode === "activation_failed") {
      throw new ReadGrantRefused("unavailable", undefined, { cause: new DelegationActivationError(502, { cause: new Error("bad gateway") }) });
    }
    return {
      kv: {
        get: async (key: string) => mode === "node_failed"
          ? { ok: false, error: { code: "NETWORK_ERROR", service: "kv", message: "failed", meta: { status: 500 } } }
          : key === VAULT_FILES_INDEX_KEY
            ? { ok: true, data: { data: JSON.stringify({ version: 1, files: [] }) } }
            : { ok: false, error: { code: "KV_NOT_FOUND", service: "kv", message: `Key not found: ${key}` } },
      },
    };
  },
  forgetActivation() { forgotten++; },
} as unknown as TrustBotReadGrants;
const config = { serviceUrl: "http://bots.test", serviceSecret: "s", postTimeoutMs: 1000, accountAllowed: (who: string) => who === address } as BotsConfig;

let server: Server;
let base: string;
beforeAll(async () => {
  const app = express();
  app.use(createBotsServiceGuardRouter());
  app.use(createApiBodyParser());
  app.use(TRUSTBOT_READS_INTERNAL_PREFIX, createTrustBotReadsInternalRouter({ grants, config, callSecret: secret }));
  server = app.listen(0);
  await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

let warnings: string[] = [];
let warnSpy: { mockRestore(): void };
beforeEach(() => {
  warnings = [];
  forgotten = 0;
  warnSpy = spyOn(console, "warn").mockImplementation((line: unknown) => { warnings.push(String(line)); });
});
afterEach(() => warnSpy.mockRestore());

async function post(tool: string, args: unknown) {
  const path = `${TRUSTBOT_READS_INTERNAL_PREFIX}/${tool}`;
  const body = JSON.stringify({ args });
  const authorization = signedCallHeader(secret, {
    direction: "to-backend", environment: "private", owner, bot: "main", method: "POST", path, body,
  });
  const response = await fetch(`${base}${path}`, { method: "POST", headers: { authorization, "content-type": "application/json" }, body });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

describe("TrustBot's vault file route", () => {
  test("lists the owner's files and leaves no diagnostic line", async () => {
    mode = "ok";
    expect(await post("list_vault_files", {})).toEqual({ status: 200, body: { ok: true, text: JSON.stringify({ files: [] }) } });
    expect(warnings).toEqual([]);
  });

  test("answers a file name passed as an id as invalid, not unavailable", async () => {
    mode = "ok";
    expect(await post("read_vault_file", { file: "notes.txt" })).toEqual({ status: 200, body: { ok: false, error: "invalid", code: "invalid" } });
    expect(warnings).toEqual([]);
  });

  test("a failed activation logs the grant step and the node status", async () => {
    mode = "activation_failed";
    expect(await post("list_vault_files", {})).toEqual({ status: 200, body: { ok: false, error: "unavailable" } });
    expect(warnings.map(line => JSON.parse(line))).toEqual([{
      event: "trustbot_reads_unavailable", route: "read", tool: "list_vault_files", step: "grant",
      error: "ReadGrantRefused", code: "trustbot_read_unavailable", cause: { error: "DelegationActivationError", status: 502 },
    }]);
    expect(warnings.join("\n")).not.toContain(address.slice(2));
  });

  test("a failed node read logs the read step with the SDK code and status", async () => {
    mode = "node_failed";
    expect(await post("list_vault_files", {})).toEqual({ status: 200, body: { ok: false, error: "unavailable" } });
    expect(warnings.map(line => JSON.parse(line))).toEqual([{
      event: "trustbot_reads_unavailable", route: "read", tool: "list_vault_files", step: "read",
      error: "VaultFileStoreError", code: "NETWORK_ERROR", status: 500,
    }]);
    expect(forgotten).toBe(0);
  });
});
