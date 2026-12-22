import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IDBFactory } from "fake-indexeddb";
import { makePkhSpaceId } from "@tinycloud/sdk-core";
import { BOT_HISTORY_KEY_PATH } from "@tinycloud/sdk-services";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { SessionStore, type connectWallet } from "@tinyboilerplate/client";

import { installDom } from "@/test/dom";
import { LAST_PROJECTION_PREFIX } from "@/lib/accountSignOutStorage";
import {
  accountCacheKey,
  prefetchLocalProjections,
  readLocal,
  resetLocalCacheForTests,
  wipeLocalCacheForAccount,
} from "@/lib/localFirst/localCache";
import { encryptionNetworkId } from "@/lib/connectors/encryptionGrant";
import { setNativeSessionActive } from "@/lib/openkeyNative";
import { SYNCING_CONVERSATIONS_COPY } from "@/components/SyncingConversationsIndicator";
import { MAIN_BOT } from "./BotAvatar";
import { BotView } from "./BotView";
import { historyAccessFor } from "./botHistoryAccess";
import {
  hasRecentBotHistoryKeyPublished,
  publishBotHistoryKeyDescriptor,
  resetBotHistoryKeyPublishedCacheForTests,
} from "./botHistoryKey";
import { botHistoryDirectory } from "./botHistoryPath";
import { BotsError, type BotMessage, type BotsApi } from "./botsApi";
import { conversationCopy } from "./conversationCopy";
import { authorizeBotHistory, clearHistoryDecline } from "./historyAuthorization";
import { bindBotHistoryContext } from "./historyContext";
import { readBotHistory } from "./historyRead";
import { createBotChats } from "./useBotChat";
import { useBotsAdmitted } from "./useBotsAdmitted";

const ADDRESS = "0x00000000000000000000000000000000000a11ce";
const OWNER = `did:pkh:eip155:1:${ADDRESS}`;
const SPACE = makePkhSpaceId(ADDRESS, 1, "applications");
const NETWORK = encryptionNetworkId(ADDRESS, 1);
const GEN = "01".repeat(16);
const CHALLENGE = "ab".repeat(32);

let restoreDom: (() => void) | undefined;
let root: Root | undefined;
let prevIdb: typeof globalThis.indexedDB | undefined;
let fetchSpy: ReturnType<typeof spyOn> | undefined;

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    key: (index: number) => [...map.keys()][index] ?? null,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
    removeItem: (key: string) => { map.delete(key); },
    clear: () => map.clear(),
  } as Storage;
}

beforeEach(() => {
  prevIdb = globalThis.indexedDB;
  globalThis.indexedDB = new IDBFactory();
  restoreDom = installDom({ localStorage: memoryStorage() });
  resetLocalCacheForTests();
  resetBotHistoryKeyPublishedCacheForTests();
  clearHistoryDecline();
  setNativeSessionActive(false);
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  fetchSpy?.mockRestore();
  fetchSpy = undefined;
  setNativeSessionActive(false);
  resetLocalCacheForTests();
  resetBotHistoryKeyPublishedCacheForTests();
  restoreDom?.();
  restoreDom = undefined;
  globalThis.indexedDB = prevIdb!;
});

const descriptor = {
  networkId: NETWORK,
  keyPath: BOT_HISTORY_KEY_PATH,
  alg: "x25519-aes256gcm/v1",
  keyVersion: 1,
  publicEncryptionKey: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=",
  kind: "deletable" as const,
  state: "active" as const,
};

async function waitUntil(check: () => unknown | Promise<unknown>) {
  for (let i = 0; i < 400; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("timed out waiting");
}

describe("bot-chat boot projection prefetch", () => {
  test("remembers main bot-chat projection key on write, forgets on empty write, and ignores sibling bots", async () => {
    const main = conversationCopy(OWNER, "main");
    const sibling = conversationCopy(OWNER, "abababababababababababababababab");
    const msg: BotMessage = { id: "m1", role: "bot", text: "Hello", at: "2026-12-22T00:00:00.000Z" };

    sibling.write({ messages: [msg], activity: [] });
    expect(localStorage.getItem(`${LAST_PROJECTION_PREFIX}bot-chat`)).toBeNull();

    main.write({ messages: [msg], activity: [] });
    const expectedKey = accountCacheKey(OWNER, "bot-chat", "main");
    expect(localStorage.getItem(`${LAST_PROJECTION_PREFIX}bot-chat`)).toBe(expectedKey);
    await waitUntil(async () => (await readLocal(expectedKey)) !== null);

    resetLocalCacheForTests();
    prefetchLocalProjections(["bot-chat"]);
    expect((await main.read())?.messages.map((m) => m.id)).toEqual(["m1"]);

    main.write({ messages: [], activity: [] });
    expect(localStorage.getItem(`${LAST_PROJECTION_PREFIX}bot-chat`)).toBeNull();
  });
});

describe("authorizeBotHistory warm fast path", () => {
  test("skips getEncryptionNetwork when key grant is held, short-circuits on persisted marker, and retries missing network", async () => {
    const siwe = `URI: did:key:z6MkFast\nExpiration Time: ${new Date(Date.now() + 30 * 86_400_000).toISOString()}`;
    const session = { address: ADDRESS, chainId: 1, sessionKey: "k1", siwe, signature: "sig" };
    new SessionStore("xyz.tinycloud.tinychat:session").setSession("tok", 3600, ADDRESS);
    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));

    let networkLookups = 0;
    let networkEnsures = 0;
    let ensureKeyCalls = 0;
    let networkReady = false;
    const tcw = {
      session: () => session,
      permissionsReady: async () => {},
      hasPermissions: (entries: Array<{ actions: string[] }>) =>
        entries.every((e) => !e.actions.includes("network.create") || networkReady),
      getEncryptionNetwork: async () => { networkLookups++; return networkReady ? {} : null; },
      ensureEncryptionNetwork: async () => { networkEnsures++; networkReady = true; },
      setRuntimePermissionSigner: () => {},
      requestPermissions: async () => { networkReady = true; return { approved: true }; },
      keys: {
        ensureKey: async () => {
          ensureKeyCalls++;
          if (!networkReady) throw new Error("network_not_found");
          return descriptor;
        },
      },
      signSessionBytes: async () => new Uint8Array(64),
    } as unknown as TinyCloudWeb;
    const connect = (async () => ({ address: ADDRESS, openkey: {} })) as unknown as typeof connectWallet;

    // Missing network on ensureKey triggers network.create + ensureEncryptionNetwork + retry.
    await authorizeBotHistory(tcw, connect, async () => ({ enabled: true }));
    expect(networkLookups).toBe(0);
    expect(networkEnsures).toBe(1);
    expect(ensureKeyCalls).toBe(2);
    expect(await hasRecentBotHistoryKeyPublished(ADDRESS, siwe)).toBe(true);

    // Persisted marker survives clearing in-memory cache and short-circuits with 0 key/network calls.
    resetBotHistoryKeyPublishedCacheForTests();
    ensureKeyCalls = 0;
    await authorizeBotHistory(tcw, connect, async () => ({ enabled: true }));
    expect(networkLookups).toBe(0);
    expect(ensureKeyCalls).toBe(0);

    // Calling publishBotHistoryKeyDescriptor with a real network POST also stores the marker.
    expect(localStorage.getItem("tinychat:bot-history-key-published:v1")).not.toBeNull();
    localStorage.removeItem("tinychat:bot-history-key-published:v1");
    expect(await hasRecentBotHistoryKeyPublished(ADDRESS, siwe)).toBe(false);
    await publishBotHistoryKeyDescriptor(tcw, descriptor);
    expect(await hasRecentBotHistoryKeyPublished(ADDRESS, siwe)).toBe(true);
  });
});

describe("historyRead sealed v2 record cache", () => {
  test("caches only verified v2 context-bound records, serves hits without get/decrypt, bypasses on report hooks, and shreds on sign-out", async () => {
    const prefix = await botHistoryDirectory(ADDRESS, "main");
    const v2Key = `${prefix}${GEN}/1-${CHALLENGE}`;
    const v2NewKey = `${prefix}${GEN}/2-${CHALLENGE}`;
    const legacyKey = `${prefix}${GEN}/3-${CHALLENGE}`;
    const unreadableKey = `${prefix}${GEN}/4-${CHALLENGE}`;
    const v1Key = `${prefix}${GEN}/5-${CHALLENGE}`;

    const mkEnvelope = (key: string, v: 1 | 2) => {
      const aad = btoa(JSON.stringify({ owner: OWNER, spaceId: SPACE, path: key }));
      return v === 2
        ? { v: 2, keyPath: BOT_HISTORY_KEY_PATH, networkId: NETWORK, keyVersion: 1, aad }
        : { v: 1, networkId: NETWORK, aad };
    };
    const mkBatchBytes = (key: string, seq: number, text: string, withCtx: boolean) => {
      const batch = { v: 1, generation: GEN, seq, challenge: CHALLENGE, record: { type: "user", text, at: `2026-12-22T00:00:0${seq}Z` } };
      return withCtx
        ? bindBotHistoryContext(batch, { owner: OWNER, spaceId: SPACE, path: key, bot: "main" })
        : new TextEncoder().encode(JSON.stringify(batch));
    };

    const records = new Map<string, { env: Record<string, unknown>; bytes: Uint8Array; unreadable?: boolean }>([
      [v2Key, { env: mkEnvelope(v2Key, 2), bytes: mkBatchBytes(v2Key, 1, "bound-1", true) }],
      [legacyKey, { env: mkEnvelope(legacyKey, 2), bytes: mkBatchBytes(legacyKey, 3, "legacy-3", false) }],
      [unreadableKey, { env: mkEnvelope(unreadableKey, 2), bytes: new Uint8Array(), unreadable: true }],
      [v1Key, { env: mkEnvelope(v1Key, 1), bytes: mkBatchBytes(v1Key, 5, "v1-5", false) }],
    ]);

    const gets: string[] = [];
    const decrypts: string[] = [];
    const tcw = {
      session: () => ({ address: ADDRESS, chainId: 1 }),
      hasPermissions: () => true,
      kvForSpace: () => ({
        list: async () => ({ ok: true, data: { keys: [...records.keys()], truncated: false } }),
        get: async (key: string) => {
          gets.push(key);
          return { ok: true, data: { data: records.get(key)!.env } };
        },
      }),
      encryption: {
        decryptEnvelope: async (env: { aad: string }) => {
          const path = JSON.parse(atob(env.aad)).path as string;
          decrypts.push(`v1:${path}`);
          return { ok: true, data: records.get(path)!.bytes };
        },
      },
      keys: {
        decrypt: async (env: { aad: string }) => {
          const path = JSON.parse(atob(env.aad)).path as string;
          decrypts.push(`v2:${path}`);
          const entry = records.get(path)!;
          if (entry.unreadable) throw Object.assign(new Error("gone"), { code: "KEY_UNAVAILABLE" });
          return entry.bytes;
        },
      },
    } as unknown as TinyCloudWeb;

    // First read populates cache with v2Key only.
    const first = await readBotHistory(tcw);
    expect(first.map((m) => m.text)).toContain("bound-1");
    const cacheKey = accountCacheKey(OWNER, "bot-history-records", "main");
    await waitUntil(async () => (await readLocal<Record<string, BotMessage>>(cacheKey)) !== null);
    const saved = (await readLocal<Record<string, BotMessage>>(cacheKey))!.value;
    expect(Object.keys(saved)).toEqual([v2Key]);

    // Add a new verified v2 record; second read skips get/decrypt for v2Key only.
    records.set(v2NewKey, { env: mkEnvelope(v2NewKey, 2), bytes: mkBatchBytes(v2NewKey, 2, "bound-2", true) });
    gets.length = 0;
    decrypts.length = 0;
    const second = await readBotHistory(tcw);
    expect(gets).not.toContain(v2Key);
    expect(decrypts).not.toContain(`v2:${v2Key}`);
    expect(gets).toContain(v2NewKey);
    expect(gets).toContain(legacyKey);
    expect(gets).toContain(unreadableKey);
    expect(gets).toContain(v1Key);
    expect(second.filter((m) => !m.unreadableHistory).map((m) => m.text)).toEqual(["bound-1", "bound-2", "legacy-3", "v1-5"]);

    // Report hooks bypass the cache.
    gets.length = 0;
    await readBotHistory(tcw, undefined, { onContextReport: () => {} });
    expect(gets).toContain(v2Key);

    // Sign-out shreds the cache.
    await wipeLocalCacheForAccount(OWNER);
    expect(await readLocal(cacheKey)).toBeNull();
  });
});

describe("mobile native TrustBot history access", () => {
  test("never calls web authorize or decrypt when native session lacks encryption permission, while still running grant", async () => {
    setNativeSessionActive(true);
    let authorizeCalls = 0;
    let listedCalled = false;
    const tcw = {
      session: () => ({ address: ADDRESS, chainId: 1, sessionKey: "native-k" }),
      hasPermissions: () => false,
    } as unknown as TinyCloudWeb;
    const access = historyAccessFor(tcw, async () => { authorizeCalls++; });
    expect(access.canDecrypt?.("main")).toBe(false);
    await access.authorize();
    expect(authorizeCalls).toBe(0);
    const messages = await access.read("main", undefined, () => { listedCalled = true; });
    expect(listedCalled).toBe(true);
    expect(messages).toEqual([]);
  });
});

describe("useBotsAdmitted transient failure handling", () => {
  function Probe({ api, onValue }: { api: BotsApi; onValue: (value: boolean | null) => void }) {
    onValue(useBotsAdmitted(api, OWNER));
    return null;
  }

  test("keeps previously admitted account open on transient error, flips false on 401/signed_out", async () => {
    localStorage.setItem(`tinychat:bots-admitted:v1:${OWNER}`, "1");
    const transientApi = {
      getBotsStatus: async () => { throw new TypeError("Failed to fetch"); },
      listMainMessages: async () => { throw new TypeError("Failed to fetch"); },
    } as unknown as BotsApi;
    const values: (boolean | null)[] = [];
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root!.render(<Probe api={transientApi} onValue={(v) => values.push(v)} />));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    expect(values.at(-1)).toBe(true);
    expect(localStorage.getItem(`tinychat:bots-admitted:v1:${OWNER}`)).toBe("1");

    const signedOutApi = {
      getBotsStatus: async () => { throw new BotsError("signed_out"); },
      listMainMessages: async () => [],
    } as unknown as BotsApi;
    await act(async () => root!.render(<Probe api={signedOutApi} onValue={(v) => values.push(v)} />));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    expect(values.at(-1)).toBe(false);
    expect(localStorage.getItem(`tinychat:bots-admitted:v1:${OWNER}`)).toBeNull();
  });
});

describe("active-syncing indicator in BotView and MainChat", () => {
  test("BotView shows the bottom pill only when refreshing existing messages (not waking or unlocking)", async () => {
    const pending = Promise.withResolvers<BotMessage[]>();
    const chats = createBotChats(() => ({
      list: () => pending.promise,
      send: async () => {},
      copy: {
        read: async () => ({ messages: [{ id: "m1", role: "bot", text: "Cached", at: "2026-12-22T00:00:00.000Z" }], activity: [] }),
        write: () => {},
      },
    }));
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root!.render(
      <BotView bot={{ key: "main", name: "TrustBot", private: true, face: MAIN_BOT }} chats={chats} acknowledgeNotice={async (n) => n} />,
    ));
    await waitUntil(() => host.querySelector('[data-testid="chat-syncing-indicator"]') !== null);
    expect(host.querySelector('[data-testid="chat-syncing-indicator"]')?.textContent).toBe(SYNCING_CONVERSATIONS_COPY);

    await act(async () => root!.render(
      <BotView bot={{ key: "main", name: "TrustBot", private: true, face: MAIN_BOT }} chats={chats} unlocking acknowledgeNotice={async (n) => n} />,
    ));
    expect(host.querySelector('[data-testid="chat-syncing-indicator"]')).toBeNull();

    await act(async () => {
      pending.resolve([{ id: "m1", role: "bot", text: "Fresh", at: "2026-12-22T00:00:00.000Z" }]);
      await chats.ensureHistory("main");
    });
    await act(async () => root!.render(
      <BotView bot={{ key: "main", name: "TrustBot", private: true, face: MAIN_BOT }} chats={chats} acknowledgeNotice={async (n) => n} />,
    ));
    expect(host.querySelector('[data-testid="chat-syncing-indicator"]')).toBeNull();
    chats.dispose();
  });
});
