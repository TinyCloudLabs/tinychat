// The account counter advances whenever the voice-note saver mounts for a client, including for the same account.
// A saved note's load that spans such an advance re-runs once under the current counter; a real account change rejects.
import { afterEach, describe, expect, test } from "bun:test";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import { __resetStorageStatusForTests, beginStorageAccountSession } from "@/lib/storageStatus";
import { advanceAccountGeneration } from "@/lib/voiceNotes/accountContext";
import { loadNote } from "@/lib/voiceNotes/recordingNotes";
import { spaceSavedNoteStore } from "./savedNoteStore";

afterEach(() => __resetStorageStatusForTests());

const notFound = { ok: false, error: { code: "NOT_FOUND", message: "not found" } };

/** A space whose every read runs `during` first, then answers "no note". */
function spaceWith(did: string, during: (read: number) => void, reads: string[]): TinyCloudWeb {
  return {
    did, spaceId: did,
    sql: { db: () => { throw new Error("offline"); } },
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

  test("a same-account advance ahead of a save still saves, once", async () => {
    const reads: string[] = [];
    const tcw = spaceWith("did:bump:A", () => undefined, reads);
    beginStorageAccountSession(tcw, "did:bump:A", "did:bump:A");
    const store = spaceSavedNoteStore(tcw);
    advanceAccountGeneration();
    const saved = await store.save("rec-save-bump", "typed text");
    saved.synced.catch(() => undefined);
    expect(saved.record.md).toBe("typed text");
    expect((await loadNote("rec-save-bump", "did:bump:A"))?.md).toBe("typed text");
    expect((await loadNote("rec-save-bump", "did:bump:A"))?.savedEditAt).toBe(saved.record.savedEditAt);
    // One save is one revision: the guard is re-asked, the write is not repeated.
    (await store.save("rec-save-bump-two", "first")).synced.catch(() => undefined);
    advanceAccountGeneration();
    const second = await store.save("rec-save-bump-two", "second");
    second.synced.catch(() => undefined);
    expect((await loadNote("rec-save-bump-two", "did:bump:A"))?.revision).toBe(2);
  });

  test("a save from A's store after B becomes active rejects and writes nothing", async () => {
    const reads: string[] = [];
    const tcwA = spaceWith("did:bump:A", () => undefined, reads);
    beginStorageAccountSession(tcwA, "did:bump:A", "did:bump:A");
    const store = spaceSavedNoteStore(tcwA);
    beginStorageAccountSession({}, "did:bump:B", "did:bump:B");
    advanceAccountGeneration();
    await expect(store.save("rec-save-switch", "B typed")).rejects.toThrow("account changed");
    beginStorageAccountSession(tcwA, "did:bump:A", "did:bump:A");
    expect(await loadNote("rec-save-switch", "did:bump:A")).toBeNull();
  });
});
