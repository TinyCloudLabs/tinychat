// The account counter advances whenever the voice-note saver mounts for a client, including for the same account.
// A saved note's load that spans such an advance re-runs once under the current counter; a real account change rejects.
import { afterEach, describe, expect, test } from "bun:test";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import { __resetStorageStatusForTests, beginStorageAccountSession } from "@/lib/storageStatus";
import { advanceAccountGeneration } from "@/lib/voiceNotes/accountContext";
import { spaceSavedNoteStore } from "./savedNoteStore";

afterEach(() => __resetStorageStatusForTests());

const notFound = { ok: false, error: { code: "NOT_FOUND", message: "not found" } };

/** A space whose every read runs `during` first, then answers "no note". */
function spaceWith(did: string, during: (read: number) => void, reads: string[]): TinyCloudWeb {
  return {
    did, spaceId: did,
    kv: { get: async (key: string) => { reads.push(key); during(reads.length); return notFound; } },
  } as unknown as TinyCloudWeb;
}

describe("spaceSavedNoteStore across an account counter advance", () => {
  test("a same-account advance during the space read re-runs the load once and it succeeds", async () => {
    const reads: string[] = [];
    const tcw = spaceWith("did:bump:A", (read) => { if (read === 1) advanceAccountGeneration(); }, reads);
    beginStorageAccountSession(tcw, "did:bump:A", "did:bump:A");
    const store = spaceSavedNoteStore(tcw);
    expect(await store.load("rec-bump")).toBeNull();
    expect(reads).toHaveLength(2);
  });

  test("the re-run is once: a counter that keeps advancing still ends in the account-changed error", async () => {
    const reads: string[] = [];
    const tcw = spaceWith("did:bump:A", () => { advanceAccountGeneration(); }, reads);
    beginStorageAccountSession(tcw, "did:bump:A", "did:bump:A");
    const store = spaceSavedNoteStore(tcw);
    await expect(store.load("rec-bump-twice")).rejects.toThrow("account changed");
    expect(reads).toHaveLength(2);
  });

  test("another account becoming active during the read rejects and reads nothing more", async () => {
    const reads: string[] = [];
    const tcw = spaceWith("did:bump:A", () => {
      beginStorageAccountSession({}, "did:bump:B", "did:bump:B");
      advanceAccountGeneration();
    }, reads);
    beginStorageAccountSession(tcw, "did:bump:A", "did:bump:A");
    const store = spaceSavedNoteStore(tcw);
    await expect(store.load("rec-switch")).rejects.toThrow("account changed");
    expect(reads).toHaveLength(1);
  });
});
