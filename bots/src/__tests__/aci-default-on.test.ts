// TC-1441: model calls to TinyCloud's hosted model are attested whether or not history is on.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { connectAci } from "@phala/aci-verifier/runtime";
import { BotAci, gatewayAci, MAX_RECEIPTS_PER_BOT } from "../aci";
import { type GatewayConfig, PINNED_UPSTREAM } from "../config";
import { PROVIDER_KINDS } from "../providers/index";
import { type BudgetSnapshot, type BudgetStore, Gateway } from "../gateway";

const BOT = "a".repeat(64);
const TOKEN = "1".repeat(64);
const MODEL = "z-ai/glm-5.2";

const cfg = (upstream = PINNED_UPSTREAM): GatewayConfig => ({
  egressRoot: "/egress", modelKey: "model-key", upstream, models: [MODEL], maxTokens: 100, botDailyTokens: 1000,
  globalDailyTokens: 1500, maxBodyBytes: 4096, maxResponseBytes: 1024 * 1024, connectTimeoutMs: 1000,
  totalTimeoutMs: 5000, bodyTimeoutMs: 30_000, budgetFile: "/unused",
});

function memoryStore(): BudgetStore {
  let saved: BudgetSnapshot | undefined;
  return { load: () => saved, save: snapshot => { saved = structuredClone(snapshot); } };
}

const chat = () => new Request("http://localhost/v1/chat/completions", {
  method: "POST",
  headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
  body: JSON.stringify({ model: MODEL, stream: true, messages: [{ role: "user", content: "hi" }] }),
});

function sse(): Response {
  return new Response('data: {"choices":[{"delta":{"content":"pong"}}]}\n\ndata: [DONE]\n\n', {
    headers: { "content-type": "text/event-stream", "x-receipt-id": "receipt" },
  });
}

function connection() {
  let connects = 0;
  const conn = {
    identity: { transcript: { verdict: { verified: true } } },
    fetch: async () => sse(),
    verifyReceipt: async () => ({ transcript: { verdict: { verified: true } } }),
  };
  const connect = (async () => { connects++; return conn; }) as unknown as typeof connectAci;
  return { connect, connects: () => connects };
}

let restore: (() => void) | undefined;
afterEach(() => { restore?.(); restore = undefined; });

describe("gatewayAci", () => {
  test("attests the pinned RedPill origin with history off", async () => {
    const { connect, connects } = connection();
    const aci = gatewayAci(PINNED_UPSTREAM, { history: false, connect });
    expect(aci).toBeInstanceOf(BotAci);
    const response = await aci!.fetch(BOT, `${PINNED_UPSTREAM}/v1/chat/completions`, {});
    expect(await response.text()).toContain("pong");
    expect(connects()).toBe(1);
  });

  test("attests the pinned RedPill origin with history on", () => {
    expect(gatewayAci(PINNED_UPSTREAM, { history: true })).toBeInstanceOf(BotAci);
  });

  test("skips attestation only for the loopback mock the local smoke uses", () => {
    expect(gatewayAci("http://127.0.0.1:9099", { history: false })).toBeUndefined();
    expect(gatewayAci("http://localhost:9099", { history: true })).toBeUndefined();
  });

  test("refuses any other origin instead of running unattested", () => {
    expect(() => gatewayAci("https://api.redpill.ai", { history: false })).toThrow("invalid_aci_origin");
    expect(() => gatewayAci("http://10.0.0.1:9099", { history: false })).toThrow("invalid_aci_origin");
    expect(() => gatewayAci("https://127.0.0.1", { history: false })).toThrow("invalid_aci_origin");
  });

  test("a local model or the owner's own provider has nothing to attest", () => {
    for (const kind of PROVIDER_KINDS) {
      const aci = gatewayAci(PINNED_UPSTREAM, { kind, history: true });
      if (kind === "tinycloud-hosted") expect(aci).toBeInstanceOf(BotAci);
      else expect(aci).toBeUndefined();
    }
  });

  test("with history off, receipts are audited but not kept, and many calls never hit a capacity error", async () => {
    const { connect } = connection();
    const aci = gatewayAci(PINNED_UPSTREAM, { history: false, connect })!;
    for (let i = 0; i < MAX_RECEIPTS_PER_BOT + 10; i++) {
      const response = await aci.fetch(BOT, `${PINNED_UPSTREAM}/v1/chat/completions`, {});
      expect(await response.text()).toContain("pong");
    }
    expect(aci.take(BOT)).toEqual([]);
  });

  test("with history on, an undrained bot keeps its newest receipts and its calls keep working", async () => {
    const { connect } = connection();
    const aci = gatewayAci(PINNED_UPSTREAM, { history: true, connect })!;
    for (let i = 0; i < MAX_RECEIPTS_PER_BOT + 10; i++) {
      const response = await aci.fetch(BOT, `${PINNED_UPSTREAM}/v1/chat/completions`, {});
      expect(await response.text()).toContain("pong");
    }
    const kept = aci.take(BOT);
    expect(kept).toHaveLength(MAX_RECEIPTS_PER_BOT);
    expect(kept.every(r => (r as { verified: boolean }).verified)).toBe(true);
  });
});

describe("gateway entry points", () => {
  // The entry points start servers at import, so their wiring is pinned by source.
  for (const file of ["../gateway-main.ts", "../../../bots-regular/src/gateway-main.ts"]) {
    test(`${file} builds attestation with gatewayAci, not behind BOTS_HISTORY_ENABLED`, () => {
      const source = readFileSync(join(import.meta.dir, file), "utf8");
      expect(source).toContain("const aci = gatewayAci(cfg.upstream, { kind: cfg.inference?.kind, history: process.env.BOTS_HISTORY_ENABLED === \"true\" });");
      expect(source).not.toMatch(/BOTS_HISTORY_ENABLED === "true" \? new BotAci/);
    });
  }
});

describe("gateway without attestation", () => {
  test("refuses a bot's chat call to the pinned TEE origin (502) and never calls plain fetch", async () => {
    const plain = spyOn(globalThis, "fetch").mockImplementation((async () => sse()) as unknown as typeof fetch);
    restore = () => plain.mockRestore();
    const gateway = new Gateway(cfg(), { store: memoryStore() });
    gateway.setToken(BOT, TOKEN);
    const res = await gateway.handle(BOT, chat());
    expect(res.status).toBe(502);
    expect(plain).not.toHaveBeenCalled();
  });

  test("still lists models over plain fetch (GET /v1/models carries no receipt)", async () => {
    const plain = spyOn(globalThis, "fetch").mockImplementation((async () => Response.json({ data: [{ id: MODEL }] })) as unknown as typeof fetch);
    restore = () => plain.mockRestore();
    const gateway = new Gateway(cfg(), { store: memoryStore() });
    gateway.setToken(BOT, TOKEN);
    const res = await gateway.handle(BOT, new Request("http://localhost/v1/models", { headers: { authorization: `Bearer ${TOKEN}` } }));
    expect(res.status).toBe(200);
    expect(plain).toHaveBeenCalledTimes(1);
    expect(String(plain.mock.calls[0]![0])).toBe(`${PINNED_UPSTREAM}/v1/models`);
  });

  test("uses the attested fetch for a bot's chat call when one is wired, history or not", async () => {
    const plain = spyOn(globalThis, "fetch").mockImplementation((async () => sse()) as unknown as typeof fetch);
    restore = () => plain.mockRestore();
    const attested: string[] = [];
    const gateway = new Gateway(cfg(), {
      store: memoryStore(),
      verifiedFetch: async (botId, url) => { attested.push(`${botId}:${url}`); return sse(); },
    });
    gateway.setToken(BOT, TOKEN);
    const res = await gateway.handle(BOT, chat());
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("pong");
    expect(attested).toEqual([`${BOT}:${PINNED_UPSTREAM}/v1/chat/completions`]);
    expect(plain).not.toHaveBeenCalled();
  });

  test("a local model answers without attestation, and never over the attested fetch", async () => {
    const plain = spyOn(globalThis, "fetch").mockImplementation((async () => sse()) as unknown as typeof fetch);
    restore = () => plain.mockRestore();
    for (const deps of [{}, { verifiedFetch: async () => { throw new Error("attested fetch used"); } }]) {
      plain.mockClear();
      const gateway = new Gateway(
        { ...cfg(), inference: { kind: "local-openai-compat", baseUrl: "http://127.0.0.1:8080" } },
        { store: memoryStore(), ...deps },
      );
      gateway.setToken(BOT, TOKEN);
      const res = await gateway.handle(BOT, chat());
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("pong");
      expect(String(plain.mock.calls[0]![0])).toStartWith("http://127.0.0.1:8080/");
    }
  });

  test("the loopback mock upstream may run unattested (local smoke only)", async () => {
    const plain = spyOn(globalThis, "fetch").mockImplementation((async () => sse()) as unknown as typeof fetch);
    restore = () => plain.mockRestore();
    const gateway = new Gateway(cfg("http://127.0.0.1:9099"), { store: memoryStore() });
    gateway.setToken(BOT, TOKEN);
    const res = await gateway.handle(BOT, chat());
    expect(res.status).toBe(200);
    expect(plain).toHaveBeenCalledTimes(1);
  });
});
