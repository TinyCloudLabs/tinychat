import { describe, expect, test } from "bun:test";
import { clearAccountSignOutStorage, SIGN_OUT_STORAGE_ALLOWLIST } from "./accountSignOutStorage";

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
  test("enforces strict SIGN_OUT_STORAGE_ALLOWLIST across app-owned prefixes and keeps non-app keys", () => {
    const address = "0xd9Fbf2af3d21311c179775f26B3557B4FDD787d4";
    const did = `did:pkh:eip155:1:${address}`;
    const otherDid = "did:pkh:eip155:1:0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const allowlistedInitial: Record<string, string> = {};
    for (const entry of SIGN_OUT_STORAGE_ALLOWLIST) {
      const concreteKey = entry.endsWith(":") || entry.endsWith(".") ? `${entry}sample` : entry;
      allowlistedInitial[concreteKey] = `keep:${entry}`;
    }

    const storage = memoryStorage({
      ...allowlistedInitial,
      "tinychat:private-assistant-name:v1": "Naomi",
      "tinychat:card-md-threads:v1:thread-1": "[]",
      [`tinychat:feed-schema:v2:${did}`]: "1",
      [`tinychat:chat-view:v1:${did}`]: "thread-1",
      [`tinychat:web-search:v1:${did}`]: "1",
      [`tinychat:index:${did}`]: "account index",
      [`tinychat:index:${otherDid}`]: "other index",
      [`tinychat:memory:${did}`]: "cached memory",
      "tinychat:future-user-key:v1": "unlisted user data",
      [`xyz.tinycloud.tinychat:home-features:${did}`]: "features",
      [`xyz.tinycloud.tinychat:manifest-revision:${address.toLowerCase()}`]: "revision",
      [`exo-audio-receipt-pass:${did}:applications`]: "receipt",
      [`exo.voiceNotes.partialAudio.${encodeURIComponent(did)}.applications`]: "partial audio metadata",
      "tcw.tc3547.dismissed.app": "third-party-sdk-key",
      "unrelated:preference": "keep-me",
    });

    clearAccountSignOutStorage(did, address, storage);

    for (const key of Object.keys(allowlistedInitial)) {
      expect(storage.values.has(key)).toBe(true);
    }
    expect(storage.values.get("tcw.tc3547.dismissed.app")).toBe("third-party-sdk-key");
    expect(storage.values.get("unrelated:preference")).toBe("keep-me");

    expect(storage.values.has("tinychat:private-assistant-name:v1")).toBe(false);
    expect(storage.values.has("tinychat:card-md-threads:v1:thread-1")).toBe(false);
    expect(storage.values.has(`tinychat:feed-schema:v2:${did}`)).toBe(false);
    expect(storage.values.has(`tinychat:chat-view:v1:${did}`)).toBe(false);
    expect(storage.values.has(`tinychat:web-search:v1:${did}`)).toBe(false);
    expect(storage.values.has(`tinychat:index:${did}`)).toBe(false);
    expect(storage.values.has(`tinychat:index:${otherDid}`)).toBe(false);
    expect(storage.values.has(`tinychat:memory:${did}`)).toBe(false);
    expect(storage.values.has("tinychat:future-user-key:v1")).toBe(false);
    expect(storage.values.has(`xyz.tinycloud.tinychat:home-features:${did}`)).toBe(false);
    expect(storage.values.has(`xyz.tinycloud.tinychat:manifest-revision:${address.toLowerCase()}`)).toBe(false);
    expect(storage.values.has(`exo-audio-receipt-pass:${did}:applications`)).toBe(false);
    expect(storage.values.has(`exo.voiceNotes.partialAudio.${encodeURIComponent(did)}.applications`)).toBe(false);
  });

  test("keepUnsentWork retains outbox, post drafts, and exo upload/audio keys while wiping profile caches", () => {
    const address = "0xd9Fbf2af3d21311c179775f26B3557B4FDD787d4";
    const did = `did:pkh:eip155:1:${address}`;
    const storage = memoryStorage({
      "tinychat.home.answer-outbox.v1:space-a:1": "held",
      "tinychat.home.answer-unsent.v1:space-a:1": "unsent",
      "tinychat.home.post-draft.v1:space-a:1": "draft",
      [`exo-audio-receipt-pass:${did}:applications`]: "receipt",
      [`exo.voiceNotes.partialAudio.${encodeURIComponent(did)}.applications`]: "partial",
      "tinychat:private-assistant-name:v1": "Naomi",
      [`tinychat:chat-view:v1:${did}`]: "thread-1",
    });

    clearAccountSignOutStorage(did, address, storage, { keepUnsentWork: true });

    expect(storage.values.has("tinychat.home.answer-outbox.v1:space-a:1")).toBe(true);
    expect(storage.values.has("tinychat.home.answer-unsent.v1:space-a:1")).toBe(true);
    expect(storage.values.has("tinychat.home.post-draft.v1:space-a:1")).toBe(true);
    expect(storage.values.has(`exo-audio-receipt-pass:${did}:applications`)).toBe(true);
    expect(storage.values.has(`exo.voiceNotes.partialAudio.${encodeURIComponent(did)}.applications`)).toBe(true);
    expect(storage.values.has("tinychat:private-assistant-name:v1")).toBe(false);
    expect(storage.values.has(`tinychat:chat-view:v1:${did}`)).toBe(false);
  });

  test("targetAccountOnly keeps active new account session and keys while wiping revoked account keys", () => {
    const revokedAddr = "0xd9Fbf2af3d21311c179775f26B3557B4FDD787d4";
    const revokedDid = `did:pkh:eip155:1:${revokedAddr}`;
    const activeAddr = "0x1111111111111111111111111111111111111111";
    const activeDid = `did:pkh:eip155:1:${activeAddr}`;
    const storage = memoryStorage({
      "xyz.tinycloud.tinychat:session": "active-session-token",
      [`tinychat:feed-policy:${activeDid}\u0000space-b`]: "active policy",
      [`tinychat:feed-policy:${revokedDid.toLowerCase()}\u0000space-a`]: "revoked policy",
      [`xyz.tinycloud.tinychat:manifest-revision:${revokedAddr.toLowerCase()}`]: "revoked rev",
      [`exo.voiceNotes.partialAudio.${encodeURIComponent(revokedDid)}.app`]: "revoked partial",
    });

    clearAccountSignOutStorage(revokedDid, revokedAddr, storage, { keepUnsentWork: false, targetAccountOnly: true });

    expect(storage.values.get("xyz.tinycloud.tinychat:session")).toBe("active-session-token");
    expect(storage.values.get(`tinychat:feed-policy:${activeDid}\u0000space-b`)).toBe("active policy");
    expect(storage.values.has(`tinychat:feed-policy:${revokedDid.toLowerCase()}\u0000space-a`)).toBe(false);
    expect(storage.values.has(`xyz.tinycloud.tinychat:manifest-revision:${revokedAddr.toLowerCase()}`)).toBe(false);
    expect(storage.values.has(`exo.voiceNotes.partialAudio.${encodeURIComponent(revokedDid)}.app`)).toBe(false);
  });
});
