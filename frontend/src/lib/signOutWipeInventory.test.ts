import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { installDom } from "@/test/dom";
import { heldAnswerKey, heldAnswers, type HeldAnswer } from "@/feed/answerOutbox";
import { postDraft, savePostDraft, type LabPage } from "@/feed/postAnswers";
import type { HomeFeedEntry } from "@/feed/feedStoreTypes";
import {
  clearAccountSignOutStorage,
  LAST_PROJECTION_PREFIX,
  SIGN_OUT_STORAGE_ALLOWLIST,
} from "./accountSignOutStorage";
import { clearNativeWebViewData, wipeNativeReplicaOnSignOut, type TinyCloudReplicaStorePlugin } from "./replication/nativeReplicaStore";
import {
  clearSignedOutAccountStorage,
  clearWebSignOutBackstop,
  handleAccountSignInAfterRevocation,
  readRevokedAccountMarker,
  REVOKED_ACCOUNT_MARKER_KEY,
} from "./signOutLocalData";
import { collectSignOutUnsentInventory } from "./signOutUnsentInventory";
import { formatUnsentSummary, sendableSignOutWorkCount } from "./signOutInventorySummary";
import { newIdbEnv } from "./voiceNotes/web/testing/idb";
import { memoryLocks, openWebStore, recordingFromSession } from "./voiceNotes/web/webStore";

let storeMap: Map<string, string>;
let restoreDom: () => void;

function makeStorage() {
  return {
    get length() { return storeMap.size; },
    key: (index: number) => [...storeMap.keys()][index] ?? null,
    getItem: (key: string) => storeMap.get(key) ?? null,
    setItem: (key: string, value: string) => { storeMap.set(key, value); },
    removeItem: (key: string) => { storeMap.delete(key); },
    clear: () => storeMap.clear(),
  } as Storage;
}

beforeEach(() => {
  storeMap = new Map();
  restoreDom = installDom({ localStorage: makeStorage() });
});

afterEach(() => {
  restoreDom();
});

describe("sign-out localStorage wipe inventory", () => {
  test("wipes newly audited account-scoped and device-wide account-adjacent keys even with null did/address", () => {
    const address = "0xd9Fbf2af3d21311c179775f26B3557B4FDD787d4";
    const did = `did:pkh:eip155:1:${address}`;
    storeMap.set(`${LAST_PROJECTION_PREFIX}home-feed`, `${did}\u0000home-feed\u0000`);
    storeMap.set("xyz.tinycloud.tinychat:native-activated", "host cid");
    storeMap.set("tinychat:adaptive-timer-logged:v1:card::block", "1");
    storeMap.set("tinychat:bots:secret-cards-closed", "[\"s1\"]");
    storeMap.set("tinychat:feed-failures:v1", "[{}]");
    storeMap.set(`tinychat:home-ask-agent:v1:${did.toLowerCase()}`, "officer-1");
    storeMap.set(`tinychat:last-bot:v1:${did.toLowerCase()}`, "main");
    storeMap.set(`tinychat:trustbot-config:v1:${address.toLowerCase()}`, "{}");
    storeMap.set("theme", "dark");

    // Device-wide account-adjacent keys wipe even when did/address are absent (pending sign-out recovery).
    clearAccountSignOutStorage("", "", makeStorage());
    expect(storeMap.has(`${LAST_PROJECTION_PREFIX}home-feed`)).toBe(false);
    expect(storeMap.has("xyz.tinycloud.tinychat:native-activated")).toBe(false);
    expect(storeMap.has("tinychat:adaptive-timer-logged:v1:card::block")).toBe(false);
    expect(storeMap.has("tinychat:bots:secret-cards-closed")).toBe(false);
    expect(storeMap.has("tinychat:feed-failures:v1")).toBe(false);
    expect(storeMap.get("theme")).toBe("dark");
    expect(SIGN_OUT_STORAGE_ALLOWLIST).toContain("theme");

    // DID/address-scoped keys wipe when the account is supplied.
    clearAccountSignOutStorage(did, address, makeStorage());
    expect(storeMap.has(`tinychat:home-ask-agent:v1:${did.toLowerCase()}`)).toBe(false);
    expect(storeMap.has(`tinychat:last-bot:v1:${did.toLowerCase()}`)).toBe(false);
    expect(storeMap.has(`tinychat:trustbot-config:v1:${address.toLowerCase()}`)).toBe(false);
  });

  test("handleAccountSignInAfterRevocation preserves work for same account and tombstones/wipes on different account", async () => {
    const env = newIdbEnv();
    const alice = "did:pkh:eip155:1:0xAaAa000000000000000000000000000000000001";
    const aliceAddr = "0xAaAa000000000000000000000000000000000001";
    const bob = "did:pkh:eip155:1:0xBbBb000000000000000000000000000000000002";
    const space = "space-alice";
    const page: LabPage = { image: "/p.png", imageAlt: "p", questions: [{ id: "q1", question: "Q1?", options: [{ label: "Yes" }] }] };
    const entry: HomeFeedEntry = {
      source: {
        sourceId: "officer",
        agentDid: "did:key:z",
        label: "Officer",
        output: { spaceId: space, database: "db" },
        responses: { spaceId: space, database: "db-r" },
      },
      view: { sourceId: "officer", cardId: "c1", revision: 1, issuanceId: "i1" },
      state: { card: { cardId: "c1", revision: 1, issuanceId: "i1", kind: "page", needsResponse: true, title: "T", body: "B", urgency: 1, createdAt: "2026-12-17T00:00:00Z", payload: { page } }, response: null, acknowledgement: null, outcome: null },
    };
    const answer: HeldAnswer = {
      sourceId: "officer",
      cardId: "c1",
      revision: 1,
      issuanceId: "i1",
      responseId: "r1",
      choiceId: "yes",
      at: new Date().toISOString(),
    };
    storeMap.set(heldAnswerKey(space, answer), JSON.stringify(answer));
    savePostDraft(entry, { q1: { choices: ["Yes"], note: "draft" } });
    storeMap.set(`exo.voiceNotes.partialAudio.${alice}.app`, "partial");

    const voiceStore = await openWebStore({ env, locks: memoryLocks(), decodeCheck: null });
    await voiceStore.setAccountState({ status: "signed_in", accountDid: alice, transitionGen: 1 });
    await voiceStore.beginSession({
      id: "alice-unsynced",
      startedAt: 1000,
      source: "in_app",
      owner: alice,
      transitionGen: 1,
      options: { transcriber: "on-device", identifySpeakers: false },
      mimeType: "audio/webm",
      input: null,
      maxDurationMs: 60_000,
    });
    await voiceStore.appendChunk("alice-unsynced", Uint8Array.of(1, 2, 3), { audioMs: 1000, firstAudioAt: 1000 });
    await voiceStore.commitSession("alice-unsynced", (s, size) =>
      recordingFromSession(s, size, { endedAt: 2000, durationMs: 1000, recovered: false, endedUnexpectedly: false, exitReason: null }),
    );
    voiceStore.close();

    // Revoke Alice: unsent work stays for Alice, revocation marker set.
    clearSignedOutAccountStorage("credentials", { space, did: alice, address: aliceAddr });
    expect(readRevokedAccountMarker(makeStorage())?.did).toBe(alice);

    // Same account returning keeps everything.
    expect(await handleAccountSignInAfterRevocation(alice, { env, storage: makeStorage(), voiceNotesPlugin: null })).toEqual({ purgedDid: null });
    expect(heldAnswers(space)).toHaveLength(1);
    expect(postDraft(entry, page)).toEqual({ q1: { choices: ["Yes"], note: "draft" } });

    // Revoke Alice again, then Bob signs in with native purge hook.
    clearSignedOutAccountStorage("credentials", { space, did: alice, address: aliceAddr });
    const nativePurges: string[] = [];
    const res = await handleAccountSignInAfterRevocation(bob, {
      env,
      storage: makeStorage(),
      voiceNotesPlugin: { async purgeAccount({ did }) { nativePurges.push(did); return { purged: 1 }; } },
    });
    expect(res).toEqual({ purgedDid: alice });
    expect(nativePurges).toEqual([alice]);
    expect(storeMap.has(REVOKED_ACCOUNT_MARKER_KEY)).toBe(false);
    expect(heldAnswers(space)).toEqual([]);
    expect(postDraft(entry, page)).toBeUndefined();
    expect(storeMap.has(`exo.voiceNotes.partialAudio.${alice}.app`)).toBe(false);

    const checkStore = await openWebStore({ env, locks: memoryLocks(), decodeCheck: null });
    expect(await checkStore.hasTombstone("alice-unsynced")).toBe(true);
    expect(await checkStore.audio.size("alice-unsynced")).toBe(0);
    checkStore.close();
  });

  test("clearNativeWebViewData and wipeNativeReplicaOnSignOut preserve webStorage fence while clearing WebView cache", async () => {
    const calls: { method: string; clearWebStorage?: boolean }[] = [];
    const plugin: TinyCloudReplicaStorePlugin = {
      async open() { return { schemaVersion: 1, created: false }; },
      async close() {},
      async get() { return { value: null }; },
      async getMany({ keys }) { return { values: keys.map(() => null) }; },
      async list() { return { entries: [] }; },
      async write() {},
      async estimate() { return { usedBytes: 0, freeBytes: null }; },
      async wipe({ account }) { calls.push({ method: `wipe:${account}` }); },
      async wipeAll() { calls.push({ method: "wipeAll" }); },
      async clearWebViewData(opts) {
        calls.push({ method: "clearWebViewData", clearWebStorage: opts?.clearWebStorage });
        return { cleared: true };
      },
    };
    await clearNativeWebViewData({ plugin });
    await wipeNativeReplicaOnSignOut("did:alice", plugin);
    expect(calls).toEqual([
      { method: "clearWebViewData", clearWebStorage: false },
      { method: "wipe:did:alice" },
      { method: "wipeAll" },
      { method: "clearWebViewData", clearWebStorage: false },
    ]);
  });

  test("clearWebSignOutBackstop invokes static clear endpoint and backend sign-out", async () => {
    const requests: { url: string; method: string; body?: string }[] = [];
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(input), method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    await clearWebSignOutBackstop({ backendUrl: "https://api.tinycloud.example", clearStorage: false, fetchImpl: fakeFetch });
    expect(requests).toEqual([
      { url: "/sign-out-clear.json", method: "GET", body: undefined },
      { url: "https://api.tinycloud.example/api/auth/sign-out", method: "POST", body: "{\"clearStorage\":false}" },
    ]);
  });

  test("collectSignOutUnsentInventory counts held answers, post drafts, voice recordings, and held transcripts cleanly", async () => {
    const space = "space-count";
    const answer: HeldAnswer = {
      sourceId: "s1", cardId: "c1", revision: 1, issuanceId: "i1", responseId: "r1", choiceId: "go", at: new Date().toISOString(),
    };
    storeMap.set(heldAnswerKey(space, answer), JSON.stringify(answer));
    storeMap.set(`tinychat.home.answer-unsent.v1:${space}:["s2","c2"]`, JSON.stringify({
      sourceId: "s2", cardId: "c2", revision: 1, issuanceId: "i2", outcome: "refused", at: new Date().toISOString(),
    }));
    const env = newIdbEnv();
    const bobStore = await openWebStore({ env, locks: memoryLocks(), decodeCheck: null });
    const bob = "did:pkh:eip155:1:0x2222222222222222222222222222222222222222";
    await bobStore.setAccountState({ status: "signed_in", accountDid: bob, transitionGen: 1 });
    await bobStore.beginSession({
      id: "bob-rec",
      startedAt: 1000,
      source: "in_app",
      owner: bob,
      transitionGen: 1,
      options: { transcriber: "on-device", identifySpeakers: false },
      mimeType: "audio/webm",
      input: null,
      maxDurationMs: 60_000,
    });
    await bobStore.appendChunk("bob-rec", Uint8Array.of(1, 2, 3), { audioMs: 1000, firstAudioAt: 1000 });
    await bobStore.commitSession("bob-rec", (s, size) =>
      recordingFromSession(s, size, { endedAt: 2000, durationMs: 1000, recovered: false, endedUnexpectedly: false, exitReason: null }),
    );
    bobStore.close();

    const inv = await collectSignOutUnsentInventory({ spaceId: space, did: "did:pkh:eip155:1:0x1", env, storage: makeStorage() });
    expect(inv.feedAnswers).toBe(2);
    expect(inv.sendableFeedAnswers).toBe(1);
    expect(sendableSignOutWorkCount(inv)).toBe(1);
    expect(inv.voiceRecordings).toBe(0);
    expect(inv.heldTranscripts).toBe(0);
    expect(inv.total).toBe(2);
    expect(inv.indeterminate).toBeUndefined();
    expect(formatUnsentSummary(inv)).toBe("2 unsent Feed answers");
    const recordingInventory = await collectSignOutUnsentInventory({ spaceId: space, did: bob, env, storage: makeStorage() });
    expect(recordingInventory.voiceRecordings).toBe(1);
    expect(recordingInventory).toHaveProperty("voiceRecordingIds", ["bob-rec"]);

    // Sets indeterminate when IDB inspection fails instead of misreporting 0.
    const failingEnv = {
      factory: {
        databases: () => Promise.reject(new Error("idb broken")),
        open: () => { throw new Error("idb broken"); },
      } as unknown as IDBFactory,
    };
    const partial = await collectSignOutUnsentInventory({ spaceId: space, did: "did:pkh:eip155:1:0x1", env: failingEnv, storage: makeStorage() });
    expect(partial.feedAnswers).toBe(2);
    expect(partial.sendableFeedAnswers).toBe(1);
    expect(partial.indeterminate).toBe(true);
  });

  test("excludes permanent stored.unsent notices from sendableSignOutWorkCount when held is 0", async () => {
    const space = "space-unsent-notices-only";
    const env = newIdbEnv();
    const nowIso = new Date().toISOString();
    storeMap.set(`tinychat.home.answer-unsent.v1:${space}:["s1","c1"]`, JSON.stringify({
      sourceId: "s1", cardId: "c1", revision: 1, issuanceId: "i1", outcome: "refused", at: nowIso,
    }));
    storeMap.set(`tinychat.home.answer-unsent.v1:${space}:["s2","c2"]`, JSON.stringify({
      sourceId: "s2", cardId: "c2", revision: 1, issuanceId: "i2", outcome: "closed", at: nowIso,
    }));
    storeMap.set(`tinychat.home.answer-unsent.v1:${space}:["s3","c3"]`, JSON.stringify({
      sourceId: "s3", cardId: "c3", revision: 1, issuanceId: "i3", outcome: "disconnected", at: nowIso,
    }));

    const inv = await collectSignOutUnsentInventory({ spaceId: space, did: "did:pkh:eip155:1:0x1", env, storage: makeStorage() });
    expect(inv.feedAnswers).toBe(3);
    expect(inv.sendableFeedAnswers).toBe(0);
    expect(inv.total).toBe(3);
    expect(formatUnsentSummary(inv)).toBe("3 unsent Feed answers");
    expect(sendableSignOutWorkCount(inv)).toBe(0);
  });

  test("handleAccountSignInAfterRevocation preserves revoked marker when wipe fails and clears on retry", async () => {
    const space = "space-retry";
    const aliceAddr = "0x3333333333333333333333333333333333333333";
    const alice = `did:pkh:eip155:1:${aliceAddr}`;
    const bob = "did:pkh:eip155:1:0x4444444444444444444444444444444444444444";
    const env = newIdbEnv();
    clearSignedOutAccountStorage("credentials", { space, did: alice, address: aliceAddr });
    expect(storeMap.has(REVOKED_ACCOUNT_MARKER_KEY)).toBe(true);

    const failed = await handleAccountSignInAfterRevocation(bob, {
      env,
      storage: makeStorage(),
      voiceNotesPlugin: { async purgeAccount() { throw new Error("native busy"); } },
    });
    expect(failed).toEqual({ purgedDid: null });
    expect(storeMap.has(REVOKED_ACCOUNT_MARKER_KEY)).toBe(true);

    const recovered = await handleAccountSignInAfterRevocation(bob, {
      env,
      storage: makeStorage(),
      voiceNotesPlugin: { async purgeAccount() { return { purged: 1 }; } },
    });
    expect(recovered).toEqual({ purgedDid: alice });
    expect(storeMap.has(REVOKED_ACCOUNT_MARKER_KEY)).toBe(false);
  });

  test("clearNativeWebViewData deletes non-precache Cache Storage entries while preserving precache and WASM caches", async () => {
    const cacheNames = new Set(["workbox-precache-v2-https://app", "exo-notes-renderer-wasm", "home-api-cache-v1"]);
    const prevCaches = (globalThis as { caches?: CacheStorage }).caches;
    Object.defineProperty(globalThis, "caches", {
      value: {
        keys: async () => [...cacheNames],
        delete: async (name: string) => cacheNames.delete(name),
      },
      configurable: true,
    });
    try {
      await clearNativeWebViewData({ plugin: null });
    } finally {
      Object.defineProperty(globalThis, "caches", { value: prevCaches, configurable: true });
    }
    expect([...cacheNames].sort()).toEqual(["exo-notes-renderer-wasm", "workbox-precache-v2-https://app"]);
  });
});
