import { describe, expect, test } from "bun:test";
import type { TinyCloudNode } from "@tinycloud/node-sdk";
import { BackendStorageLane } from "../services/backend-storage-lane.js";
import { createAccountEraseService } from "../services/erase-wiring.js";
import { EraseStore } from "../services/erase-store.js";
import { MemoryTranscriberIndexStore } from "../services/transcriber-index.js";
import { MemoryEraseKv } from "./erase-memory-kv.js";

const A = "0x7d033300000000000000000000000000000073f2";

/** The real wiring over an in-memory store, with no capture-provider client and no private cloud. */
function wire(index: MemoryTranscriberIndexStore) {
  const kv = new MemoryEraseKv();
  const store = new EraseStore(kv);
  const node = { kv: { get: async () => ({ ok: true, data: null }), put: async () => ({ ok: true }), delete: async () => ({ ok: true }), list: async () => ({ ok: true, data: { keys: [] } }) } } as unknown as TinyCloudNode;
  const service = createAccountEraseService({
    node,
    lane: new BackendStorageLane(),
    state: { kv, store },
    transcriberIndex: index,
    abortDrain: () => {},
    removeGrants: [],
  });
  return service;
}

describe("the erase wiring without the recordings service", () => {
  test("recordings the index lists are not erased and the index row, the only map to them, is kept", async () => {
    const index = new MemoryTranscriberIndexStore();
    await index.add(A, "meeting-1");
    const outcome = await wire(index).eraseAddress(A);
    expect(outcome.status).toBe("pending");
    expect(outcome.steps.find((step) => step.step === "recordings")).toMatchObject({ status: "failed" });
    expect(await index.list(A)).toEqual(["meeting-1"]);
  });

  test("an address with no recordings in the index is erased", async () => {
    const outcome = await wire(new MemoryTranscriberIndexStore()).eraseAddress(A);
    expect(outcome.steps.find((step) => step.step === "recordings")).toMatchObject({ status: "ok" });
  });
});
