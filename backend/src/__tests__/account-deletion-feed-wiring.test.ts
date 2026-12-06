import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { TinyCloudNode } from "@tinycloud/node-sdk";
import { FEED_ENV, feedConfigFromEnv } from "../services/account-deletion-feed-config.js";
import { createAccountDeletionFeedReader } from "../services/account-deletion-feed-wiring.js";
import { BackendStorageLane } from "../services/backend-storage-lane.js";
import { createAccountEraseService } from "../services/erase-wiring.js";
import { EraseStore, addressHash } from "../services/erase-store.js";
import { MemoryTranscriberIndexStore } from "../services/transcriber-index.js";
import { addr, captureLogs, DAY, ENVIRONMENT, event, feedServer, fixedFetch, ORIGIN, READ_TOKEN } from "./account-deletion-feed-helpers.js";
import { MemoryEraseKv } from "./erase-memory-kv.js";

const A = addr(1);

const READY_ENV = {
  [FEED_ENV.enabled]: "true",
  [FEED_ENV.origin]: ORIGIN,
  [FEED_ENV.token]: READ_TOKEN,
  [FEED_ENV.environment]: ENVIRONMENT,
};

let logs: ReturnType<typeof captureLogs>;
const realSetInterval = globalThis.setInterval;
let timers = 0;
beforeEach(() => {
  logs = captureLogs();
  timers = 0;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    timers++;
    return realSetInterval(...args);
  }) as typeof setInterval;
});
afterEach(() => {
  logs.restore();
  globalThis.setInterval = realSetInterval;
});

function deps(env: Record<string, string | undefined>, fetchStub: typeof fetch) {
  const kv = new MemoryEraseKv();
  const store = new EraseStore(kv);
  const handed: string[] = [];
  return { kv, store, handed, deps: { env, kv, store, fetch: fetchStub, erase: { eraseAddress: async (address: string) => void handed.push(address) } } };
}

describe("without configuration the reader does not exist", () => {
  for (const [name, env] of [
    ["no settings", {}],
    ["every setting but the enable value", { ...READY_ENV, [FEED_ENV.enabled]: undefined }],
    ["the enable value false", { ...READY_ENV, [FEED_ENV.enabled]: "false" }],
    ["the enable value something other than true", { ...READY_ENV, [FEED_ENV.enabled]: "1" }],
  ] as [string, Record<string, string | undefined>][]) {
    test(name, () => {
      const server = fixedFetch(() => new Response("", { status: 500 }));
      const d = deps(env, server.fetch);
      expect(createAccountDeletionFeedReader(d.deps)).toBeNull();
      expect(timers).toBe(0);
      expect(server.calls).toEqual([]);
      expect(logs.lines).toEqual(["[account-deletion-feed] disabled"]);
      expect([...d.kv.rows.keys()]).toEqual([]);
    });
  }

  test("enabled with a missing or invalid setting builds nothing, and names the settings but shows no value", () => {
    const badToken = "short-secret-value";
    const server = fixedFetch(() => new Response("", { status: 500 }));
    const d = deps(
      { ...READY_ENV, [FEED_ENV.origin]: "http://api.feed.test/path?x=1", [FEED_ENV.token]: badToken, [FEED_ENV.environment]: undefined },
      server.fetch,
    );
    expect(createAccountDeletionFeedReader(d.deps)).toBeNull();
    expect(timers).toBe(0);
    expect(server.calls).toEqual([]);
    const text = logs.lines.join("\n");
    expect(text).toContain(`${FEED_ENV.origin}:invalid`);
    expect(text).toContain(`${FEED_ENV.token}:invalid`);
    expect(text).toContain(`${FEED_ENV.environment}:missing`);
    expect(text).not.toContain(badToken);
    expect(text).not.toContain("api.feed.test");
  });
});

describe("settings", () => {
  test("a complete setting is a dry run at five minutes and fifty events", () => {
    expect(feedConfigFromEnv(READY_ENV)).toEqual({
      state: "ready", origin: ORIGIN, token: READ_TOKEN, environment: ENVIRONMENT, pollIntervalMs: 300_000, execute: false, maxEvents: 50,
    });
  });

  test("the real erase is its own switch", () => {
    expect(feedConfigFromEnv({ ...READY_ENV, [FEED_ENV.execute]: "true" })).toMatchObject({ state: "ready", execute: true });
    expect(feedConfigFromEnv({ ...READY_ENV, [FEED_ENV.execute]: "yes" })).toMatchObject({ state: "invalid" });
  });

  for (const origin of [
    "http://api.feed.test",
    "https://api.feed.test/",
    "https://api.feed.test/api/internal/account-deletions",
    "https://api.feed.test?after=5",
    "https://api.feed.test#x",
    "https://user:pass@api.feed.test",
    " https://api.feed.test",
    "api.feed.test",
    "https://api.feed.test:443",
  ]) {
    test(`the origin ${JSON.stringify(origin)} is refused`, () => {
      expect(feedConfigFromEnv({ ...READY_ENV, [FEED_ENV.origin]: origin })).toMatchObject({ state: "invalid", problems: [`${FEED_ENV.origin}:invalid`] });
    });
  }

  test("an origin with a port is accepted exactly as written", () => {
    expect(feedConfigFromEnv({ ...READY_ENV, [FEED_ENV.origin]: "https://api.feed.test:8443" })).toMatchObject({ state: "ready", origin: "https://api.feed.test:8443" });
  });

  test("the interval and the breaker limit are bounded", () => {
    for (const [name, value] of [[FEED_ENV.pollIntervalMs, "1000"], [FEED_ENV.pollIntervalMs, "abc"], [FEED_ENV.maxEvents, "0"], [FEED_ENV.maxEvents, "100000"]]) {
      expect(feedConfigFromEnv({ ...READY_ENV, [name!]: value })).toMatchObject({ state: "invalid", problems: [`${name}:invalid`] });
    }
    expect(feedConfigFromEnv({ ...READY_ENV, [FEED_ENV.pollIntervalMs]: "120000", [FEED_ENV.maxEvents]: "5" })).toMatchObject({ pollIntervalMs: 120_000, maxEvents: 5 });
  });
});

describe("the built reader", () => {
  test("is a dry run unless the real erase is switched on: it fetches, records and hands nothing to the erase", async () => {
    const server = feedServer([event(1, [A], Date.now() - 2 * DAY)]);
    const d = deps(READY_ENV, server.fetch);
    const reader = createAccountDeletionFeedReader(d.deps)!;
    expect(reader).not.toBeNull();
    await reader.tick();
    await reader.tick();
    expect(server.calls.length).toBeGreaterThan(0);
    expect(d.handed).toEqual([]);
    expect(logs.lines.join("\n")).toContain("enabled mode=dry_run");
    expect(logs.lines.join("\n")).not.toContain(READ_TOKEN);
  });

  test("with the real erase on, hands the address over, and the receipt of a skipped address is content-free", async () => {
    const server = feedServer([event(1, [A], Date.now() - 2 * DAY), event(2, [addr(2)], Date.now() - 2 * DAY)]);
    const d = deps({ ...READY_ENV, [FEED_ENV.execute]: "true" }, server.fetch);
    await d.store.writeTombstone(addr(2), Date.now());
    const reader = createAccountDeletionFeedReader(d.deps)!;
    await reader.tick();
    expect(d.handed).toEqual([A]);
    const receiptKeys = d.kv.keysWith("erasure/receipts/");
    expect(receiptKeys).toHaveLength(1);
    expect(receiptKeys[0]).toContain(addressHash(addr(2)));
    const receipt = JSON.parse(d.kv.rows.get(receiptKeys[0]!)!);
    expect(receipt).toMatchObject({ eventId: "2", steps: [{ step: "feed", status: "skipped", code: "already_erased" }] });
    expect(JSON.stringify(receipt)).not.toContain(addr(2));
  });

  test("the real erase needs the account erase switched on: without it nothing is built", () => {
    const server = fixedFetch(() => new Response("", { status: 500 }));
    const d = deps({ ...READY_ENV, [FEED_ENV.execute]: "true" }, server.fetch);
    expect(createAccountDeletionFeedReader({ ...d.deps, erase: null })).toBeNull();
    expect(timers).toBe(0);
    expect(server.calls).toEqual([]);
    expect(logs.lines.join("\n")).toContain("reason=erase_switch_off");
  });

  test("a dry run does not need the erase", async () => {
    const server = feedServer([event(1, [A], Date.now() - 2 * DAY)]);
    const d = deps(READY_ENV, server.fetch);
    const reader = createAccountDeletionFeedReader({ ...d.deps, erase: null })!;
    await reader.tick();
    expect(server.calls.length).toBeGreaterThan(0);
    expect(logs.lines.join("\n")).toContain("would_erase_events=1");
  });

  test("an erased address's earlier session is refused afterwards, and a fresh one is not", async () => {
    const kv = new MemoryEraseKv();
    const store = new EraseStore(kv);
    const node = { kv: { get: async () => ({ ok: true, data: null }), put: async () => ({ ok: true }), delete: async () => ({ ok: true }), list: async () => ({ ok: true, data: { keys: [] } }) } } as unknown as TinyCloudNode;
    const service = createAccountEraseService({
      node, lane: new BackendStorageLane(), state: { kv, store }, transcriberIndex: new MemoryTranscriberIndexStore(), abortDrain: () => {}, removeGrants: [],
    });
    const server = feedServer([event(5, [A], Date.now() - 2 * DAY)]);
    const reader = createAccountDeletionFeedReader({ env: { ...READY_ENV, [FEED_ENV.execute]: "true" }, kv, store, erase: service, fetch: server.fetch })!;
    const issuedBefore = Math.floor(Date.now() / 1000) - 60;
    expect(store.sessionRefused(A, issuedBefore)).toBe(false);
    await reader.tick();
    expect(store.sessionRefused(A, issuedBefore)).toBe(true);
    expect(store.sessionRefused(A, Math.floor(Date.now() / 1000) + 60)).toBe(false);
    const receipts = kv.keysWith("erasure/receipts/").map((key) => JSON.parse(kv.rows.get(key)!));
    expect(receipts.map((receipt) => receipt.eventId)).toEqual(["5"]);
  });
});
