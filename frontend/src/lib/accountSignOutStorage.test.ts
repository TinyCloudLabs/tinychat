import { describe, expect, test } from "bun:test";
import { clearAccountSignOutStorage } from "./accountSignOutStorage";
import {
  _resetFeedSyncCheckForTests,
  FEED_POLICY_CLEAR_PENDING_PREFIX,
  FEED_SYNC_CHECK_PREFIX,
  feedSyncCheckAccount,
  feedSyncCheckKey,
  isFeedPolicyClearPending,
  markFeedPolicyClearPending,
  readFeedSyncCheckedAt,
  writeFeedSyncCheckedAt,
} from "./feedSyncCheck";

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    get length() { return values.size; },
    key(index: number) { return [...values.keys()][index] ?? null; },
    getItem(key: string) { return values.get(key) ?? null; },
    setItem(key: string, value: string) { values.set(key, value); },
    removeItem(key: string) { values.delete(key); },
    values,
  };
}

describe("clearAccountSignOutStorage", () => {
  test("removes only the signed-out account's index, manifest and Exo keys", () => {
    const address = "0xd9Fbf2af3d21311c179775f26B3557B4FDD787d4";
    const did = `did:pkh:eip155:1:${address}`;
    const otherDid = "did:pkh:eip155:1:0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const storage = memoryStorage({
      [`tinychat:index:${did}`]: "account index",
      [`tinychat:memory:${did}`]: "cached memory",
      [`xyz.tinycloud.tinychat:manifest-revision:${address.toLowerCase()}`]: "revision",
      [`exo-audio-receipt-pass:${did}:applications`]: "receipt",
      [`exo.voiceNotes.partialAudio.${encodeURIComponent(did)}.applications`]: "partial audio metadata",
      [`tinychat:index:${otherDid}`]: "other index",
      [`tinychat:feed-policy:${did.toLowerCase()}\u0000space-a`]: "feed policy copy",
      [`tinychat:feed-policy:${otherDid}\u0000space-b`]: "other feed policy copy",
      [`exo.voiceNotes.partialAudio.${encodeURIComponent(otherDid)}.applications`]: "other account metadata",
      "exo.capture.transitionGen": "7",
      "exo.voiceNotes.partialAudio.signed-out.local": "local recording",
    });

    clearAccountSignOutStorage(did, address, storage);

    expect(storage.values.has(`tinychat:index:${did}`)).toBe(false);
    expect(storage.values.has(`tinychat:memory:${did}`)).toBe(false);
    expect(storage.values.has(`xyz.tinycloud.tinychat:manifest-revision:${address.toLowerCase()}`)).toBe(false);
    expect(storage.values.has(`exo-audio-receipt-pass:${did}:applications`)).toBe(false);
    expect(storage.values.has(`exo.voiceNotes.partialAudio.${encodeURIComponent(did)}.applications`)).toBe(false);
    expect(storage.values.has(`tinychat:index:${otherDid}`)).toBe(true);
    expect(storage.values.has(`tinychat:feed-policy:${did.toLowerCase()}\u0000space-a`)).toBe(false);
    expect(storage.values.has(`tinychat:feed-policy:${otherDid}\u0000space-b`)).toBe(true);
    expect(storage.values.has(`exo.voiceNotes.partialAudio.${encodeURIComponent(otherDid)}.applications`)).toBe(true);
    expect(storage.values.get("exo.capture.transitionGen")).toBe("7");
    expect(storage.values.get("exo.voiceNotes.partialAudio.signed-out.local")).toBe("local recording");
  });

  test("sweeps feed-sync-check in-memory Map and sessionStorage even when did, address, or localStorage are missing", () => {
    _resetFeedSyncCheckForTests();
    const session = memoryStorage();
    const originalWindow = globalThis.window;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: { sessionStorage: session },
    });
    try {
      const key = feedSyncCheckKey(feedSyncCheckAccount("did:pkh:eip155:1:0xabc", "space-1"), "agenta");
      const now = 1_700_000_000_000;
      writeFeedSyncCheckedAt(key, now);
      session.setItem("unrelated-session-key", "keep");
      expect(readFeedSyncCheckedAt(key, now)).toBe(now);
      expect(session.values.has(`${FEED_SYNC_CHECK_PREFIX}${key}`)).toBe(true);

      // Missing did, address, and localStorage still clears both in-memory Map and sessionStorage.
      clearAccountSignOutStorage("", "", undefined);

      expect(readFeedSyncCheckedAt(key, now)).toBe(Number.NEGATIVE_INFINITY);
      expect(session.values.has(`${FEED_SYNC_CHECK_PREFIX}${key}`)).toBe(false);
      expect(session.values.get("unrelated-session-key")).toBe("keep");
    } finally {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        writable: true,
        value: originalWindow,
      });
      _resetFeedSyncCheckForTests();
    }
  });

  test("clears feed-policy clear-pending markers only for the signed-out DID", () => {
    _resetFeedSyncCheckForTests();
    const did = "did:pkh:eip155:1:0xd9Fbf2af3d21311c179775f26B3557B4FDD787d4";
    const otherDid = "did:pkh:eip155:1:0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const storage = memoryStorage({
      [`${FEED_POLICY_CLEAR_PENDING_PREFIX}${did.toLowerCase()}\u0000space-a`]: "1",
      [`${FEED_POLICY_CLEAR_PENDING_PREFIX}${otherDid}\u0000space-b`]: "1",
    });
    markFeedPolicyClearPending({ did, spaceId: "space-a" });
    markFeedPolicyClearPending({ did: otherDid, spaceId: "space-b" });

    clearAccountSignOutStorage(did, "0xd9Fbf2af3d21311c179775f26B3557B4FDD787d4", storage);

    expect(storage.values.has(`${FEED_POLICY_CLEAR_PENDING_PREFIX}${did.toLowerCase()}\u0000space-a`)).toBe(false);
    expect(storage.values.has(`${FEED_POLICY_CLEAR_PENDING_PREFIX}${otherDid}\u0000space-b`)).toBe(true);
    expect(isFeedPolicyClearPending({ did, spaceId: "space-a" })).toBe(false);
    expect(isFeedPolicyClearPending({ did: otherDid, spaceId: "space-b" })).toBe(true);
    _resetFeedSyncCheckForTests();
  });
});
