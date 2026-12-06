import { describe, expect, spyOn, test } from "bun:test";
import { BOT_HISTORY_GRANT_KEY_PREFIX } from "../bot-history.js";
import { BOTS_REGISTRY_KEY_PREFIX } from "../bots-registry.js";
import { NonceGuard, verifyCall } from "../bots-signed-call.js";
import { botOwnerDid, botsFromEnv, eraseMainBotData, type BotsConfig } from "../routes/bots.js";
import { createEraseSteps } from "../services/erase-steps.js";
import { MemoryEraseKv } from "./erase-memory-kv.js";

const ADDRESS = "0xAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaa";
const SECRET = "bots-test-secret-not-real";
const ERASE_URL = "http://bots.test/v1/bots/main/erase";

interface Call { method: string; url: string; authorization: string | null; body: string | undefined; signal: AbortSignal | null | undefined }

/** A recording stand-in for the bots service. Nothing is sent anywhere. */
function service(answer: (call: Call) => Response | Promise<Response>, env: Record<string, string> = { BOTS_TEST_ACCOUNTS: "*" }) {
  const seen: Call[] = [];
  const fetchImpl = (async (input, init) => {
    const call = { method: init?.method ?? "GET", url: String(input), authorization: new Headers(init?.headers).get("authorization"), body: typeof init?.body === "string" ? init.body : undefined, signal: init?.signal };
    seen.push(call);
    return answer(call);
  }) as typeof fetch;
  const config: BotsConfig = { ...botsFromEnv({ BOTS_ENABLED: "true", BOTS_SERVICE_URL: "http://bots.test/", BOTS_SERVICE_SECRET: SECRET, ...env })!, fetchImpl };
  return { seen, config };
}

const signedFor = (call: Call) => {
  const claims = verifyCall(call.authorization, { method: call.method, path: new URL(call.url).pathname + new URL(call.url).search, body: call.body }, { secret: SECRET, direction: "to-service", environment: "private", nonces: new NonceGuard() });
  return claims ? { owner: claims.owner, bot: claims.bot } : undefined;
};

describe("asking the bots service to erase an owner", () => {
  test("is one signed POST with no body and no query, for the owner from the address and the bot main", async () => {
    const { seen, config } = service(() => Response.json({ outcome: "gone" }));
    expect(await eraseMainBotData(config, ADDRESS)).toBe("gone");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "POST", url: ERASE_URL, body: undefined });
    expect(signedFor(seen[0]!)).toEqual({ owner: botOwnerDid(ADDRESS), bot: "main" });
    expect(seen[0]!.signal).toBeInstanceOf(AbortSignal);
  });

  test("a repeat that answers gone again is gone", async () => {
    const { config } = service(() => Response.json({ outcome: "gone" }));
    expect(await eraseMainBotData(config, ADDRESS)).toBe("gone");
    expect(await eraseMainBotData(config, ADDRESS)).toBe("gone");
  });

  test("a 409 pending, whatever its cause, is pending", async () => {
    for (const cause of ["closing", "in_use", "gateway_cleanup_pending", "teardown_failed", "gateway_erase_failed"]) {
      const { config } = service(() => Response.json({ outcome: "pending", cause }, { status: 409 }));
      expect(await eraseMainBotData(config, ADDRESS)).toBe("pending");
    }
  });

  test("a 503 failed and a 400 invalid are failed", async () => {
    for (const cause of ["unsupported", "residue", "error"]) {
      const { config } = service(() => Response.json({ outcome: "failed", cause }, { status: 503 }));
      expect(await eraseMainBotData(config, ADDRESS)).toBe("failed");
    }
    const { config } = service(() => Response.json({ outcome: "failed", cause: "invalid" }, { status: 400 }));
    expect(await eraseMainBotData(config, ADDRESS)).toBe("failed");
  });

  test("a service without the route answers 404, which is not gone", async () => {
    const { config } = service(() => new Response(null, { status: 404 }));
    expect(await eraseMainBotData(config, ADDRESS)).toBe("failed");
  });

  test("a 200 that is not exactly the gone answer is failed", async () => {
    const answers: Array<() => Response> = [
      () => Response.json({ outcome: "pending" }),
      () => Response.json({ outcome: "failed" }),
      () => Response.json({ outcome: "waiting" }),
      () => Response.json({ outcome: "gone " }),
      () => Response.json({}),
      () => Response.json(null),
      () => Response.json("gone"),
      () => new Response("gone", { status: 200 }),
      () => new Response("", { status: 200 }),
    ];
    for (const answer of answers) expect(await eraseMainBotData(service(answer).config, ADDRESS)).toBe("failed");
  });

  test("a 409 that does not say pending, and every other status, is failed", async () => {
    expect(await eraseMainBotData(service(() => Response.json({ outcome: "gone" }, { status: 409 })).config, ADDRESS)).toBe("failed");
    expect(await eraseMainBotData(service(() => new Response("busy", { status: 409 })).config, ADDRESS)).toBe("failed");
    for (const status of [201, 202, 204, 301, 401, 403, 429, 500, 502]) {
      expect(await eraseMainBotData(service(() => Response.json({ outcome: "gone" }, { status })).config, ADDRESS)).toBe("failed");
    }
  });

  test("a network error and a timeout are failed, to be retried", async () => {
    expect(await eraseMainBotData(service(() => Promise.reject(new TypeError("fetch failed"))).config, ADDRESS)).toBe("failed");
    expect(await eraseMainBotData(service(() => Promise.reject(new DOMException("timed out", "TimeoutError"))).config, ADDRESS)).toBe("failed");
  });

  test("is sent for an account that is not on the account list", async () => {
    const { seen, config } = service(() => Response.json({ outcome: "gone" }), { BOTS_TEST_ACCOUNTS: "0x1111111111111111111111111111111111111111" });
    expect(config.accountAllowed(ADDRESS)).toBe(false);
    expect(await eraseMainBotData(config, ADDRESS)).toBe("gone");
    expect(seen).toHaveLength(1);
  });

  test("writes no log line", async () => {
    const spies = (["log", "info", "warn", "error"] as const).map((method) => spyOn(console, method).mockImplementation(() => {}));
    try {
      for (const answer of [() => Response.json({ outcome: "gone" }), () => Response.json({ outcome: "failed", cause: "residue" }, { status: 503 }), () => Promise.reject(new Error(ADDRESS))]) {
        await eraseMainBotData(service(answer).config, ADDRESS);
      }
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe("the bots step with the real call", () => {
  // The erase works on the lowercased address.
  const owner = ADDRESS.toLowerCase();
  const registryKey = `${BOTS_REGISTRY_KEY_PREFIX}${owner}`;
  const grantKey = `${BOT_HISTORY_GRANT_KEY_PREFIX}${owner}`;

  function botsStep(config: BotsConfig, kv: MemoryEraseKv) {
    const steps = createEraseSteps({
      kv,
      sources: [],
      deleteCredential: async () => {},
      removeGrants: [],
      bots: {
        // No registry row at all: the account never had a Main row on this backend.
        registry: { read: async () => ({ bots: [], deleted: [] }) as never, beginDelete: async () => ({ ok: false, error: "not_found" }) as never },
        deletions: { run: async () => "not_deleting" },
        mainErase: { erase: (address) => eraseMainBotData(config, address) },
      },
    });
    return steps.find((step) => step.name === "bots")!;
  }

  test("an account that is off the backend's list and has no registry row still gets the call, and its handle rows go after gone", async () => {
    const { seen, config } = service(() => Response.json({ outcome: "gone" }), { BOTS_TEST_ACCOUNTS: "0x1111111111111111111111111111111111111111" });
    expect(config.accountAllowed(ADDRESS)).toBe(false);
    const kv = new MemoryEraseKv();
    await kv.put(grantKey, { handle: true });
    expect(await botsStep(config, kv).run(owner, { results: [] })).toBeUndefined();
    expect(seen.map((call) => [call.method, call.url])).toEqual([["POST", ERASE_URL]]);
    expect(kv.rows.has(grantKey)).toBe(false);
  });

  test("an older service that answers 404 keeps the step failed and the handle rows", async () => {
    const { config } = service(() => new Response(null, { status: 404 }));
    const kv = new MemoryEraseKv();
    await kv.put(registryKey, { handle: true });
    await kv.put(grantKey, { handle: true });
    expect(await botsStep(config, kv).run(owner, { results: [] })).toEqual({ status: "failed", code: "main_bot_erase_failed" });
    expect(kv.rows.has(registryKey)).toBe(true);
    expect(kv.rows.has(grantKey)).toBe(true);
  });

  test("a pending answer keeps the rows, and the next pass that answers gone removes them", async () => {
    let answers = 0;
    const { seen, config } = service(() => (answers++ === 0 ? Response.json({ outcome: "pending", cause: "in_use" }, { status: 409 }) : Response.json({ outcome: "gone" })));
    const kv = new MemoryEraseKv();
    await kv.put(registryKey, { handle: true });
    const step = botsStep(config, kv);
    expect(await step.run(owner, { results: [] })).toEqual({ status: "failed", code: "main_bot_erase_pending" });
    expect(kv.rows.has(registryKey)).toBe(true);
    expect(await step.run(owner, { results: [] })).toBeUndefined();
    expect(kv.rows.has(registryKey)).toBe(false);
    expect(seen).toHaveLength(2);
  });
});
