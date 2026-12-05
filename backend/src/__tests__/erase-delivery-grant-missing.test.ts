import { describe, expect, test } from "bun:test";
import type { TinyCloudNode } from "@tinycloud/node-sdk";
import type { StoredDelegation } from "@tinyboilerplate/core";
import { BackendStorageLane } from "../services/backend-storage-lane.js";
import { EraseStore } from "../services/erase-store.js";
import { MemoryTranscriberIndexStore, type JsonKv } from "../services/transcriber-index.js";
import { KvTranscriptDeliveryStore, TranscriptDeliveryWorker, type WriteGovernor } from "../services/transcript-delivery.js";
import type { TranscriptionApiClient } from "../services/transcription-api.js";
import { MemoryEraseKv } from "./erase-memory-kv.js";
import { makeSignedTranscriptGrant } from "./helpers/transcript-grant.js";

class MemoryJson implements JsonKv {
  readonly values = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | null> { return (this.values.get(key) as T | undefined) ?? null; }
  async put(key: string, value: unknown): Promise<void> { this.values.set(key, structuredClone(value)); }
  async putIfAbsent(key: string, value: unknown): Promise<boolean> {
    if (this.values.has(key)) return false;
    this.values.set(key, structuredClone(value));
    return true;
  }
  async remove(key: string): Promise<void> { this.values.delete(key); }
  async keys(prefix: string): Promise<string[]> { return [...this.values.keys()].filter((key) => key.startsWith(prefix)); }
}

const rowKey = (address: string) => `transcriber/delivery/${address}`;

/**
 * An address in the middle of an erase: the stored transcript grant is already gone (step 4) and the recording index still lists a
 * meeting (step 10 has not run), which is when a delivery would find "no grant" and record `grant_missing`.
 */
async function setup(options: { erasing: boolean }) {
  const grant = await makeSignedTranscriptGrant();
  const address = grant.address.toLowerCase();
  const backend = new MemoryJson();
  const index = new MemoryTranscriberIndexStore();
  await index.add(address, "m1");
  const eraseStore = new EraseStore(new MemoryEraseKv());
  if (options.erasing) {
    await eraseStore.writePending(address, { v: 1, receiptId: "r", eventId: null, startedAt: Date.now(), attempts: 1, nextAt: 0, settleAt: null, steps: [] });
  }
  const upstream = { reads: 0 };
  const api = {
    async getMeeting() {
      upstream.reads++;
      return { id: "m1", status: "failed", platform: "jitsi", meeting_url: "https://meet.example/room", created_at: new Date().toISOString(), metadata: { tinychat_address: address } };
    },
    async lookupMeetingByIdempotencyKey() { return null; },
  } as unknown as TranscriptionApiClient;
  const records = new Map<string, StoredDelegation>();
  const lane = new BackendStorageLane();
  const worker = new TranscriptDeliveryWorker({
    api, index, node: { computeDelegationCid: grant.computeDelegationCid } as unknown as TinyCloudNode,
    backendDid: grant.backendDid, configuredHost: grant.configuredHost, storageLane: lane, sweepMs: 60_000,
    // The worker's eligibility as index.ts wires it: an address with an unfinished erase is not eligible.
    eligibility: (candidate) => !eraseStore.isPending(candidate),
    delegationStore: { async load(owner) { return records.get(owner) ?? null; }, async remove(owner) { records.delete(owner); } },
    deliveryStore: new KvTranscriptDeliveryStore(backend, lane),
    governor: { take: async () => {} } as unknown as WriteGovernor,
  });
  return { address, backend, worker, upstream };
}

describe("the delivery worker while an address is being erased", () => {
  test("without an erase, a delivery that finds no grant records grant_missing for the meeting", async () => {
    const f = await setup({ erasing: false });
    await f.worker.deliver(f.address, "m1");
    expect(JSON.stringify(f.backend.values.get(rowKey(f.address)))).toContain("grant_missing");
    expect(f.upstream.reads).toBe(0);
  });

  test("an address whose erase is unfinished gets no grant_missing marker from a delivery, a wake or a sweep, and no upstream call", async () => {
    const f = await setup({ erasing: true });
    await f.worker.deliver(f.address, "m1");
    expect(await f.worker.wake(f.address, "m1", "completed")).toBe("ignored");
    await f.worker.sweep();
    expect(f.backend.values.has(rowKey(f.address))).toBe(false);
    expect(f.upstream.reads).toBe(0);
  });

  test("a cached grant is dropped by the worker's forget and its removal leaves nothing for lookupGrant to use", async () => {
    // The stored grant goes first and the worker's 60 s copy is dropped after it: a delivery then finds no grant.
    const grant = await makeSignedTranscriptGrant();
    const address = grant.address.toLowerCase();
    const backend = new MemoryJson();
    const index = new MemoryTranscriberIndexStore();
    await index.add(address, "m1");
    const records = new Map<string, StoredDelegation>([[address, {
      serialized: grant.envelope, expiresAt: grant.expiresAt.toISOString(), grantedAt: new Date().toISOString(), actions: [], path: "connectors",
    }]]);
    let reads = 0;
    const api = {
      async getMeeting() { reads++; return { id: "m1", status: "failed", platform: "jitsi", meeting_url: "https://meet.example/room", created_at: new Date().toISOString(), metadata: { tinychat_address: address } }; },
      async lookupMeetingByIdempotencyKey() { return null; },
    } as unknown as TranscriptionApiClient;
    const lane = new BackendStorageLane();
    const worker = new TranscriptDeliveryWorker({
      api, index, node: { computeDelegationCid: grant.computeDelegationCid } as unknown as TinyCloudNode,
      backendDid: grant.backendDid, configuredHost: grant.configuredHost, storageLane: lane, sweepMs: 60_000, eligibility: () => true,
      delegationStore: { async load(owner) { return records.get(owner) ?? null; }, async remove(owner) { records.delete(owner); } },
      deliveryStore: new KvTranscriptDeliveryStore(backend, lane),
      governor: { take: async () => {} } as unknown as WriteGovernor,
    });
    await worker.deliver(address, "m1");
    expect(reads).toBe(1);
    records.delete(address);
    await worker.forget(address);
    // Past the 60 s throttle of the first read, so only the missing grant can stop this delivery.
    const realNow = Date.now;
    Date.now = () => realNow() + 120_000;
    try { await worker.deliver(address, "m1"); } finally { Date.now = realNow; }
    expect(reads).toBe(1);
  });
});
