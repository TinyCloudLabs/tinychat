import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { installDom } from "@/test/dom";
import { createDefaultFeedPolicy } from "../adaptive/parse";
import type { StoredFeedPolicy } from "../adaptive/store";
import type { HomeFeedSnapshot, HomeFeedSource } from "../feedStoreTypes";
import { learn } from "./learn";
import { readCachedLearnSetting, readCachedLearnedOrder, writeCachedLearnSetting, writeCachedLearnedOrder } from "./learnedCache";
import type { LearnedOrder } from "./refresh";
import { firstLookKey, saveFirstLooks } from "./store";
import { sqliteFeedDatabase } from "@/test/sqliteFeedDatabase.fixture";
import { useLearnedOrder } from "./useLearnedOrder";

const values = new Map<string, string>();
const storage = {
  get length() { return values.size; },
  key: (index: number) => [...values.keys()][index] ?? null,
  getItem: (key: string) => values.get(key) ?? null,
  setItem: (key: string, value: string) => { values.set(key, value); },
  removeItem: (key: string) => { values.delete(key); },
  clear: () => values.clear(),
} as Storage;

const did = "did:pkh:eip155:1:0xabc";
const policy = { policy: createDefaultFeedPolicy(), promptText: "" } as StoredFeedPolicy;
const sessionStore = { getToken: () => "token", isExpired: () => false, clear: () => {} } as never;
const learned = (passes: boolean): LearnedOrder => {
  const state = learn([], 1);
  return { state: { ...state, verdict: { ...state.verdict, passes } }, firstLooks: new Map() };
};

function fixture(snapshot: Partial<HomeFeedSnapshot> = {}, { saved = 1, db }: { saved?: number; db?: ReturnType<typeof sqliteFeedDatabase> } = {}) {
  const queries: string[] = [];
  const listeners = new Set<() => void>();
  const ok = async (sql: string) => { queries.push(sql); return { ok: true, data: { rows: sql.includes("learn_order") ? [[saved]] : [] } }; };
  const spaceId = `space-${Math.random()}`;
  const tcw = { did, spaceId, sql: { db: () => db ?? ({ query: ok, execute: ok, batch: async () => ok("batch") }) } } as unknown as TinyCloudWeb;
  const source = {
    subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    currentSnapshot: () => ({ entries: [], ...snapshot }) as unknown as HomeFeedSnapshot,
  } as unknown as HomeFeedSource;
  return { tcw, source, queries, notify: () => listeners.forEach((listener) => listener()) };
}

describe("useLearnedOrder", () => {
  let restore: (() => void) | undefined;
  let root: Root | undefined;
  afterEach(async () => {
    await act(async () => root?.unmount());
    restore?.();
    root = restore = undefined;
  });
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });

  async function render(at: ReturnType<typeof fixture>, on: boolean) {
    const seen: (LearnedOrder | null)[] = [];
    function Probe() {
      seen.push(useLearnedOrder({ tcw: at.tcw, source: at.source, policy, backendUrl: "http://backend.test", sessionStore, on }));
      return null;
    }
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<Probe />));
    await settle();
    return seen;
  }
  const open = () => { values.clear(); restore = installDom({ localStorage: storage }); };

  test("off: reads nothing, writes nothing, changes nothing", async () => {
    open();
    const at = fixture();
    writeCachedLearnedOrder(at.tcw, learned(true));
    expect((await render(at, false)).at(-1)).toBeNull();
    at.notify();
    await settle();
    expect(at.queries).toEqual([]);
  });

  test("orders the Feed only once the owner's own visits show it is better", async () => {
    open();
    const at = fixture();
    writeCachedLearnedOrder(at.tcw, learned(false));
    expect((await render(at, true)).at(-1)).toBeNull();
    await act(async () => root?.unmount());
    const passing = fixture();
    writeCachedLearnedOrder(passing.tcw, learned(true));
    expect((await render(passing, true)).at(-1)?.state?.verdict.passes).toBe(true);
  });

  test("works once in the background, and keeps the order it opened with", async () => {
    open();
    const at = fixture();
    writeCachedLearnedOrder(at.tcw, learned(true));
    const seen = await render(at, true);
    const reads = at.queries.length;
    expect(reads).toBeGreaterThan(0);
    at.notify();
    await settle();
    expect(at.queries).toHaveLength(reads);
    expect(new Set(seen).size).toBe(1);
  });

  test("stops before it reads a card when the owner turned it off on another device", async () => {
    open();
    const at = fixture({}, { saved: 0 });
    await render(at, true);
    expect(at.queries).toEqual(["SELECT learn_order FROM feed_ml_settings WHERE id = 1"]);
  });

  test("turned off on another device, the copy on this device goes in the same visit", async () => {
    open();
    const at = fixture({}, { saved: 0 });
    writeCachedLearnSetting(at.tcw, true);
    writeCachedLearnedOrder(at.tcw, learned(true));
    await render(at, true);
    expect(at.queries).toEqual(["SELECT learn_order FROM feed_ml_settings WHERE id = 1"]);
    expect(readCachedLearnSetting(at.tcw)).toBe(false);
    expect(readCachedLearnedOrder(at.tcw)).toBeNull();
  });

  test("still on in the owner's space, the copy on this device stays", async () => {
    open();
    const at = fixture();
    writeCachedLearnSetting(at.tcw, true);
    await render(at, true);
    expect(readCachedLearnSetting(at.tcw)).toBe(true);
  });

  test("waits for the whole history", async () => {
    open();
    const at = fixture({ historyPending: true });
    await render(at, true);
    expect(at.queries).toEqual([]);
  });

  test("adds the line a first look wrote, from the owner's space, and keeps the scores it opened with", async () => {
    open();
    const db = sqliteFeedDatabase();
    const look = (score: number, why: string) => ({ score, topic: "decision" as const, why, scoredAtMs: 1 });
    await saveFirstLooks(db, [
      { cardKey: "a", contentHash: "1", look: look(90, "Your seat is still open") },
      { cardKey: "b", contentHash: "1", look: look(80, "Seen only after the Feed opened") },
    ]);
    const at = fixture({ historyPending: true }, { db });
    const key = firstLookKey("a", "1");
    // The device copy has its own score for the card, so a score read from the space would show.
    writeCachedLearnedOrder(at.tcw, { ...learned(true), firstLooks: new Map([[key, look(40, "Left out of the device copy")]]) });
    const seen = await render(at, true);
    expect(seen[0]?.firstLooks.get(key)).toEqual({ score: 40, topic: "decision", scoredAtMs: 1 });
    expect([...seen.at(-1)!.firstLooks]).toEqual([[key, { score: 40, topic: "decision", why: "Your seat is still open", scoredAtMs: 1 }]]);
    expect(seen.at(-1)!.state).toBe(seen[0]!.state);
  });
});
