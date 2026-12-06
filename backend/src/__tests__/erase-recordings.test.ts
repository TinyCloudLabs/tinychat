import { describe, expect, test } from "bun:test";
import { createRecordingsEraser, purgePrivateCloud } from "../services/recordings-erase.js";
import { PrivateCloudPurgeError } from "../services/private-cloud-purge.js";
import { MemoryTranscriberIndexStore } from "../services/transcriber-index.js";
import { TranscriptionApiError, type TranscriptionApiClient } from "../services/transcription-api.js";

const A = "0x7d033300000000000000000000000000000073f2";
const B = "0xb1b1b10000000000000000000000000000001111";

function fixture(options: { deleteFails?: boolean } = {}) {
  const meetings = new Map<string, string>([["own_1", A], ["own_2", A], ["foreign", B]]);
  const deleted: string[] = [];
  const api = {
    async getMeeting(id: string) {
      const owner = meetings.get(id);
      if (owner === undefined) throw new TranscriptionApiError(404, "meeting_not_found", "no such meeting");
      return { id, metadata: { tinychat_address: owner } };
    },
    async deleteMeeting(id: string) {
      if (options.deleteFails) throw new TranscriptionApiError(503, "unavailable", "down");
      deleted.push(id);
      meetings.delete(id);
    },
    async lookupMeetingByIdempotencyKey() { return null; },
  } as unknown as TranscriptionApiClient;
  const index = new MemoryTranscriberIndexStore();
  const tracked: string[] = [];
  const eraser = (privateCloud?: Parameters<typeof createRecordingsEraser>[0]["privateCloud"]) => createRecordingsEraser({
    api, index, purger: { track: (address) => { tracked.push(address); } }, purgeDelaysMs: [0], purgeSleep: async () => {}, privateCloud,
  });
  return { api, index, deleted, tracked, eraser, meetings };
}

describe("removeAll", () => {
  test("removes each recording upstream and from the index, and drops shared ones from the list only", async () => {
    const f = fixture();
    await f.index.add(A, "own_1");
    await f.index.add(A, "own_2");
    await f.index.addShared(A, "foreign", { ownerTenant: B, ownerOccurrenceId: "o", recipientOccurrenceId: "r", checkedAt: 1, title: "t", scheduledStart: "2026-01-01T00:00:00Z" } as never);
    const result = await f.eraser().removeAll(A);
    expect(result).toEqual({ removed: 3, deleting: 0, listOnly: 1, notDeleted: 0, failed: 0, privateCloud: { deleted: null, failed: false } });
    expect(f.deleted.sort()).toEqual(["own_1", "own_2"]);
    expect(f.meetings.has("foreign")).toBe(true);
    expect((await f.index.entries(A)).ids).toEqual([]);
  });

  test("a purge that cannot be confirmed keeps the entry for the sweeper and counts it as deleting", async () => {
    const f = fixture({ deleteFails: true });
    await f.index.add(A, "own_1");
    const result = await f.eraser().removeAll(A);
    expect(result.deleting).toBe(1);
    expect(result.removed).toBe(0);
    expect(f.tracked).toEqual([A]);
    expect((await f.index.entries(A)).ids).toEqual(["own_1"]);
  });

  test("a meeting the provider attributes to another address is dropped from the list, not deleted", async () => {
    const f = fixture();
    await f.index.add(A, "foreign");
    const result = await f.eraser().removeAll(A);
    expect(result).toMatchObject({ removed: 1, notDeleted: 1 });
    expect(f.deleted).toEqual([]);
    expect(f.meetings.has("foreign")).toBe(true);
  });

  test("an index that cannot be read throws, so the caller does not read it as clean", async () => {
    const f = fixture();
    f.index.entries = async () => { throw new Error("storage down"); };
    await expect(f.eraser().removeAll(A)).rejects.toThrow("storage down");
  });

  test("the private cloud jobs go in the same call, and a failure there is reported, not thrown", async () => {
    const f = fixture();
    const ok = await f.eraser({ purge: async () => 3 }).removeAll(A);
    expect(ok.privateCloud).toEqual({ deleted: 3, failed: false });
    const failed = await f.eraser({ purge: async () => { throw new PrivateCloudPurgeError("unavailable" as never); } }).removeAll(A);
    expect(failed.privateCloud).toEqual({ deleted: null, failed: true });
  });
});

describe("purgePrivateCloud", () => {
  test("is null, never 0, when the service is not used", async () => {
    expect(await purgePrivateCloud(undefined, A)).toEqual({ deleted: null, failed: false });
  });
});

describe("the index forgets an address", () => {
  test("drops the row and the cached copy, so the document cannot be read back", async () => {
    const index = new MemoryTranscriberIndexStore();
    await index.add(A, "own_1");
    expect((await index.entries(A)).ids).toEqual(["own_1"]);
    await index.forget(A);
    expect((await index.entries(A)).ids).toEqual([]);
    expect(await index.listAddresses()).toEqual([]);
  });
});
