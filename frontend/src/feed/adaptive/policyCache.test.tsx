import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { installDom } from "@/test/dom";
import { compileFeedPromptLocal, STARTER_FEED_PROMPTS } from "./index";
import { readCachedFeedPolicy, sameFeedPolicy, writeCachedFeedPolicy } from "./policyCache";
import { feedPolicyVersion, type StoredFeedPolicy } from "./store";
import { useFeedPolicy, type UseFeedPolicyResult } from "./useFeedPolicy";

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    key: (index) => [...values.keys()][index] ?? null,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, String(value)); },
    removeItem: (key) => { values.delete(key); },
    clear: () => values.clear(),
  };
}

let restore: (() => void) | undefined;
afterEach(() => { restore?.(); restore = undefined; });
const dom = () => installDom({ localStorage: memoryStorage() });

function record(): StoredFeedPolicy {
  const policy = compileFeedPromptLocal(STARTER_FEED_PROMPTS[0]!.prompt);
  const policyJson = JSON.stringify(policy);
  return { policy, policyJson, promptText: "daily rhythm", version: feedPolicyVersion(policyJson), updatedAt: "2026-12-06T00:00:00.000Z" };
}

describe("feed_policy device copy", () => {
  const sam = { did: "did:pkh:eip155:1:0xABC", spaceId: "space-a" };

  test("round-trips per account and space, never across them", () => {
    restore = dom();
    writeCachedFeedPolicy(sam, record());
    const read = readCachedFeedPolicy(sam);
    expect(read?.policyJson).toBe(record().policyJson);
    expect(read?.policy.windows.find((window) => window.id === "night")?.mode).toBe("quiet");
    expect(readCachedFeedPolicy({ did: sam.did, spaceId: "space-b" })).toBeNull();
    expect(readCachedFeedPolicy({ did: "did:pkh:eip155:1:0xdef", spaceId: "space-a" })).toBeNull();
    writeCachedFeedPolicy(sam, null);
    expect(readCachedFeedPolicy(sam)).toBeNull();
  });

  test("a damaged or invalid copy reads as none", () => {
    restore = dom();
    const key = `tinychat:feed-policy:${sam.did.toLowerCase()}\u0000${sam.spaceId}`;
    localStorage.setItem(key, "{not json");
    expect(readCachedFeedPolicy(sam)).toBeNull();
    localStorage.setItem(key, JSON.stringify({ ...record(), policy: undefined, policyJson: JSON.stringify({ version: 99 }) }));
    expect(readCachedFeedPolicy(sam)).toBeNull();
  });

  test("sameFeedPolicy compares what renders, not object identity", () => {
    expect(sameFeedPolicy(record(), record())).toBe(true);
    expect(sameFeedPolicy(record(), { ...record(), promptText: "other" })).toBe(false);
    expect(sameFeedPolicy(null, record())).toBe(false);
  });
});

describe("useFeedPolicy warm boot", () => {
  function fakeTcw(row: () => unknown[] | null, delayMs = 20) {
    const db = {
      async query(sql: string) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        const current = row();
        return /FROM feed_policy/.test(sql) && current ? { ok: true, data: { rows: [current] } } : { ok: true, data: { rows: [] } };
      },
      async execute() { return { ok: true, data: {} }; },
      async batch() { return { ok: true, data: [] }; },
    };
    return { did: "did:pkh:eip155:1:0xabc", spaceId: "space-a", sql: { db: () => db } } as unknown as TinyCloudWeb;
  }

  async function render(tcw: TinyCloudWeb, renders: UseFeedPolicyResult[]) {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    function Probe() { renders.push(useFeedPolicy(tcw, true)); return null; }
    await act(async () => root.render(<Probe />));
    return root;
  }

  test("the first render has the device's copy; an unchanged network read keeps the same object", async () => {
    restore = dom();
    const saved = record();
    const tcw = fakeTcw(() => [saved.policyJson, saved.promptText, saved.version, saved.updatedAt]);
    writeCachedFeedPolicy(tcw, saved);
    const renders: UseFeedPolicyResult[] = [];
    const root = await render(tcw, renders);
    expect(renders[0]!.stored?.version).toBe(saved.version);
    const first = renders[0]!.stored;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
    expect(renders.at(-1)!.stored).toBe(first);
    await act(async () => root.unmount());
  });

  test("a network read with no policy clears the device's copy", async () => {
    restore = dom();
    const tcw = fakeTcw(() => null);
    writeCachedFeedPolicy(tcw, record());
    const renders: UseFeedPolicyResult[] = [];
    const root = await render(tcw, renders);
    expect(renders[0]!.stored).not.toBeNull();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
    expect(renders.at(-1)!.stored).toBeNull();
    expect(readCachedFeedPolicy(tcw)).toBeNull();
    await act(async () => root.unmount());
  });

  test("a cold device starts without a policy and records the network's", async () => {
    restore = dom();
    const saved = record();
    const tcw = fakeTcw(() => [saved.policyJson, saved.promptText, saved.version, saved.updatedAt]);
    const renders: UseFeedPolicyResult[] = [];
    const root = await render(tcw, renders);
    expect(renders[0]!.stored).toBeNull();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
    expect(renders.at(-1)!.stored?.version).toBe(saved.version);
    expect(readCachedFeedPolicy(tcw)?.version).toBe(saved.version);
    await act(async () => root.unmount());
  });
});
