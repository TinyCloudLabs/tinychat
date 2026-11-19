// Saving waiting history for Main and for every other bot (TC-3325): each under its own grant, and a stored grant
// used only for a bot that is in its owner's record and still accepts one.
import { describe, expect, test } from "bun:test";
import { HistoryPermissionExpired, type StagedHistory } from "../bot-history";
import { BotsRegistry } from "../bots-registry.js";
import { botHistoryDrainPass, startBotHistoryDrain, type BotHistoryDrainDeps } from "../routes/bot-history.js";
import { botsFromEnv, type BotsConfig } from "../routes/bots.js";
import { fakeRegistryStore } from "./helpers/fake-registry-store.js";

const A = `0x${"a".repeat(40)}`;
const B = `0x${"b".repeat(40)}`;
const C = `0x${"c".repeat(40)}`;
const K1 = "1".repeat(32);
const K2 = "2".repeat(32);
const K3 = "3".repeat(32);
const K9 = "9".repeat(32);
const T0 = "2026-11-19T00:00:00.000Z";
const main = { key: "main", name: "Main", shape: "pebble", colour: "blue", environment: "private", state: "active", createdAt: T0 };
const bot = (key: string, state = "active", extra: Record<string, unknown> = {}) =>
  ({ ...main, key, name: `Bot ${key[0]}`, state, ...(state === "deleting" ? { deletingSince: T0 } : {}), ...extra });

/**
 * A stand-in for the stored grants and the saving itself, a recording stand-in for the bots service that holds
 * batches per bot until their receipt arrives, and the real record of bots over a stand-in store.
 */
function world(options: {
  owners?: string[];
  siblings?: Array<{ address: string; key: string }>;
  records?: Record<string, { bots: unknown[]; deleted?: unknown[] } | string>;
  waiting?: Record<string, unknown[]>;
  withRegistry?: boolean;
}) {
  const kv = fakeRegistryStore();
  for (const [address, record] of Object.entries(options.records ?? {})) {
    kv.rows.set(`bots/registry/${address}`, { version: 1, value: typeof record === "string" ? record : JSON.stringify({ v: 1, seq: 3, deleted: record.deleted ?? [], bots: record.bots }) });
  }
  const saved: string[] = [];
  const forgotten: string[] = [];
  const listed = { siblings: 0 };
  const failing = new Map<string, Error>();
  const history = {
    owners: async () => options.owners ?? [],
    siblingGrants: async () => { listed.siblings += 1; return options.siblings ?? []; },
    archive: async (address: string, batch: unknown, stage: (staged: StagedHistory) => Promise<void>, key?: string) => {
      const failure = failing.get(key ?? "main");
      if (failure) throw failure;
      await stage({ seq: 1, challenge: "c", batchHash: "h", envelope: {} });
      saved.push(`${address} ${key ?? "main"} ${JSON.stringify(batch)}`);
      return { body: { saved: key ?? "main" }, signature: "sig" };
    },
    forget: async (address: string, key: string) => { forgotten.push(`${address}/${key}`); },
  } as unknown as BotHistoryDrainDeps["history"];
  const waiting = new Map<string, unknown[]>(Object.entries(options.waiting ?? {}));
  const seen: string[] = [];
  const bodies: Array<{ call: string; body: unknown }> = [];
  const fetchImpl = (async (input, init) => {
    const { pathname } = new URL(String(input));
    const method = init?.method ?? "GET";
    seen.push(`${method} ${pathname}`);
    if (typeof init?.body === "string") bodies.push({ call: `${method} ${pathname}`, body: JSON.parse(init.body) });
    const match = /^\/v1\/bots\/([^/]+)\/history$/.exec(pathname);
    if (match && method === "GET") return Response.json({ batch: waiting.get(match[1]!)?.[0] ?? null });
    // A receipt: the batch it answers leaves the service's queue.
    if (match && method === "POST") waiting.get(match[1]!)?.shift();
    return Response.json({});
  }) as typeof fetch;
  const config: BotsConfig = { ...botsFromEnv({ BOTS_ENABLED: "true", BOTS_TEST_ACCOUNTS: "*", BOTS_SERVICE_URL: "http://bots.test/", BOTS_SERVICE_SECRET: "bots-test-secret-not-real" })!, fetchImpl };
  const deps: BotHistoryDrainDeps = { history, config, ...(options.withRegistry === false ? {} : { registry: new BotsRegistry(kv) }) };
  const retries = new Map<string, { failures: number; after: number }>();
  return { kv, deps, retries, saved, forgotten, failing, seen, bodies, listed, pass: () => botHistoryDrainPass(deps, retries) };
}

describe("saving waiting history", () => {
  test("Main's is saved as before, and each other bot's under that bot's own grant", async () => {
    const run = world({
      owners: [A], siblings: [{ address: A, key: K1 }],
      records: { [A]: { bots: [main, bot(K1)] } },
      waiting: { main: [{ n: "main-1" }, { n: "main-2" }], [K1]: [{ n: "k1-1" }] },
    });
    await run.pass();
    expect(run.saved).toEqual([`${A} main {"n":"main-1"}`, `${A} main {"n":"main-2"}`, `${A} ${K1} {"n":"k1-1"}`]);
    expect(run.seen).toEqual([
      "GET /v1/bots/main/history", "POST /v1/bots/main/history/stage", "POST /v1/bots/main/history",
      "GET /v1/bots/main/history", "POST /v1/bots/main/history/stage", "POST /v1/bots/main/history",
      "GET /v1/bots/main/history",
      `GET /v1/bots/${K1}/history`, `POST /v1/bots/${K1}/history/stage`, `POST /v1/bots/${K1}/history`,
      `GET /v1/bots/${K1}/history`,
    ]);
    // The receipt that goes back is the one made for that bot.
    expect(run.bodies.filter(entry => entry.call === `POST /v1/bots/${K1}/history`).map(entry => entry.body)).toEqual([{ body: { saved: K1 }, signature: "sig" }]);
    expect(run.forgotten).toEqual([]);
  });

  test("a bot being deleted has its last history saved while it still accepts a permission", async () => {
    const run = world({ siblings: [{ address: A, key: K1 }], records: { [A]: { bots: [main, bot(K1, "deleting")] } }, waiting: { [K1]: [{ n: "last" }] } });
    await run.pass();
    expect([run.saved, run.forgotten]).toEqual([[`${A} ${K1} {"n":"last"}`], []]);
  });

  test("a stored grant for a bot past that point, or for a deleted bot, is removed and nothing is saved under it", async () => {
    const run = world({
      siblings: [{ address: A, key: K1 }, { address: A, key: K2 }],
      records: { [A]: { bots: [main, bot(K1, "deleting", { grantClosed: true })], deleted: [{ key: K2, name: "Gone" }] } },
      waiting: { [K1]: [{ n: "never" }], [K2]: [{ n: "never" }] },
    });
    await run.pass();
    expect([run.saved, run.forgotten.sort(), run.seen]).toEqual([[], [`${A}/${K1}`, `${A}/${K2}`], []]);
  });

  test("a stored grant whose key is not in its owner's record, or whose owner has no record, is left alone and not used", async () => {
    const run = world({
      siblings: [{ address: A, key: K9 }, { address: B, key: K1 }],
      records: { [A]: { bots: [main, bot(K1)] } },
      waiting: { [K9]: [{ n: "never" }], [K1]: [{ n: "never" }] },
    });
    await run.pass();
    expect([run.saved, run.forgotten, run.seen]).toEqual([[], [], []]);
    // Looking did not create a record for the owner who had none.
    expect(run.kv.rows.has(`bots/registry/${B}`)).toBe(false);
  });

  test("an owner whose record cannot be read is skipped, and the others are still done", async () => {
    const run = world({
      siblings: [{ address: A, key: K1 }, { address: C, key: K3 }],
      records: { [A]: "not a record", [C]: { bots: [main, bot(K3)] } },
      waiting: { [K1]: [{ n: "never" }], [K3]: [{ n: "c-1" }] },
    });
    await run.pass();
    expect([run.saved, run.forgotten]).toEqual([[`${C} ${K3} {"n":"c-1"}`], []]);
  });

  test("an expired permission is reported to the service for that bot", async () => {
    const run = world({ siblings: [{ address: A, key: K1 }], records: { [A]: { bots: [main, bot(K1)] } }, waiting: { [K1]: [{ n: "k1-1" }] } });
    run.failing.set(K1, new HistoryPermissionExpired(1234));
    await run.pass();
    expect(run.bodies).toEqual([{ call: `PUT /v1/bots/${K1}/history/permission`, body: { expiresAt: 1234 } }]);
    expect(run.saved).toEqual([]);
  });

  test("one bot's failure does not delay another's, and the bot that failed waits for a later pass", async () => {
    const run = world({
      owners: [A], siblings: [{ address: A, key: K1 }, { address: A, key: K2 }],
      records: { [A]: { bots: [main, bot(K1), bot(K2)] } },
      waiting: { main: [{ n: "main-1" }], [K1]: [{ n: "k1-1" }], [K2]: [{ n: "k2-1" }] },
    });
    run.failing.set(K1, new Error("storage down"));
    await run.pass();
    expect(run.saved).toEqual([`${A} main {"n":"main-1"}`, `${A} ${K2} {"n":"k2-1"}`]);
    // On the next pass the bot that failed is not asked again so soon; the others are.
    run.failing.clear();
    run.seen.length = 0;
    await run.pass();
    expect(run.seen).toEqual(["GET /v1/bots/main/history", `GET /v1/bots/${K2}/history`]);
  });

  test("without the record of bots only Main's history is saved, and other bots' grants are not even listed", async () => {
    const run = world({ owners: [A], siblings: [{ address: A, key: K1 }], waiting: { main: [{ n: "main-1" }], [K1]: [{ n: "never" }] }, withRegistry: false });
    await run.pass();
    expect([run.saved, run.listed.siblings]).toEqual([[`${A} main {"n":"main-1"}`], 0]);
  });
});

describe("the drain as it is started", () => {
  test("given the record of bots it saves other bots' history too, one pass at a time, and stops when told", async () => {
    const run = world({ owners: [A], siblings: [{ address: A, key: K1 }], records: { [A]: { bots: [main, bot(K1)] } }, waiting: { main: [{ n: "main-1" }], [K1]: [{ n: "k1-1" }] } });
    // The first pass starts by itself. It is done when the last bot's queue has been asked and found empty.
    let lastAsked!: () => void;
    const finished = new Promise<void>(resolve => { lastAsked = resolve; });
    const inner = run.deps.config.fetchImpl!;
    let k1Reads = 0;
    run.deps.config.fetchImpl = (async (input, init) => {
      const response = await inner(input, init);
      if ((init?.method ?? "GET") === "GET" && String(input).endsWith(`/v1/bots/${K1}/history`) && (k1Reads += 1) === 2) lastAsked();
      return response;
    }) as typeof fetch;
    const drain = startBotHistoryDrain(run.deps.history as Parameters<typeof startBotHistoryDrain>[0], run.deps.config, run.deps.registry);
    try {
      // Asked while the first pass is under way, a second one is not started.
      await drain.drain();
      await finished;
      expect(run.saved).toEqual([`${A} main {"n":"main-1"}`, `${A} ${K1} {"n":"k1-1"}`]);
    } finally {
      drain.stop();
    }
    const before = run.seen.length;
    await drain.drain();
    expect(run.seen.length).toBe(before);
  });
});
