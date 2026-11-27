import { describe, expect, test } from "bun:test";
import type { TinyCloudNode } from "@tinycloud/node-sdk";
import type { StoredDelegation } from "@tinyboilerplate/core";
import { BackendStorageLane } from "../services/backend-storage-lane.js";
import { MemoryTranscriberIndexStore, type JsonKv } from "../services/transcriber-index.js";
import { KvTranscriptDeliveryStore, TranscriptDeliveryWorker, type WriteGovernor } from "../services/transcript-delivery.js";
import type { TranscriptionApiClient, TranscriptionMeeting } from "../services/transcription-api.js";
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

/**
 * A worker over a meeting that has FAILED upstream: delivering it stages a watch marker, which is state to write and no write to
 * the owner's space.
 */
async function setup() {
  const grant = await makeSignedTranscriptGrant();
  const address = grant.address.toLowerCase();
  const backend = new MemoryJson();
  const index = new MemoryTranscriberIndexStore();
  await index.add(address, "m1");
  const meeting: TranscriptionMeeting = {
    id: "m1", status: "failed", platform: "jitsi", meeting_url: "https://meet.example/room", created_at: new Date().toISOString(),
    metadata: { tinychat_address: address },
  };
  const upstream = { reads: 0 };
  const api = {
    async getMeeting() { upstream.reads++; return meeting; },
    async lookupMeetingByIdempotencyKey() { return null; },
  } as unknown as TranscriptionApiClient;
  const records = new Map<string, StoredDelegation>([[address, {
    serialized: grant.envelope, expiresAt: grant.expiresAt.toISOString(), grantedAt: new Date().toISOString(), actions: [], path: "connectors",
  }]]);
  const lane = new BackendStorageLane();
  const gate = { take: async () => {} };
  const worker = new TranscriptDeliveryWorker({
    api, index, node: { computeDelegationCid: grant.computeDelegationCid } as unknown as TinyCloudNode,
    backendDid: grant.backendDid, configuredHost: grant.configuredHost, eligibility: () => true, storageLane: lane, sweepMs: 60_000,
    delegationStore: { async load(owner) { return records.get(owner) ?? null; }, async remove(owner) { records.delete(owner); } },
    deliveryStore: new KvTranscriptDeliveryStore(backend, lane),
    governor: gate as unknown as WriteGovernor,
  });
  return { address, backend, worker, gate, records, upstream, index };
}

const rowKey = (address: string) => `transcriber/delivery/${address}`;

describe("the delivery worker and an account erase", () => {
  test("staged state waiting for its flush is not written back once the worker has forgotten the address", async () => {
    const f = await setup();
    const taking = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    f.gate.take = async () => { taking.resolve(); await release.promise; };
    const delivering = f.worker.deliver(f.address, "m1");
    await taking.promise; // the state is staged and the flush is waiting for its write token
    await f.worker.forget(f.address);
    release.resolve();
    await delivering;
    expect(f.backend.values.has(rowKey(f.address))).toBe(false);
  });

  test("without a forget the same staged state is written, so the test above is about the forget", async () => {
    const f = await setup();
    await f.worker.deliver(f.address, "m1");
    expect(f.backend.values.has(rowKey(f.address))).toBe(true);
  });

  test("a grant the worker has cached is dropped with the address, so a later delivery finds none and calls nothing upstream", async () => {
    const f = await setup();
    await f.worker.deliver(f.address, "m1");
    expect(f.upstream.reads).toBe(1);
    // What the erase's grant removal does: the stored grant goes, the worker's warm copy is the only one left.
    f.records.delete(f.address);
    await f.worker.forget(f.address);
    await f.worker.deliver(f.address, "m1");
    expect(f.upstream.reads).toBe(1);
  });

  test("work queued for the address is dropped, and another address's work in flight is not disturbed", async () => {
    const grantA = await makeSignedTranscriptGrant();
    const grantB = await makeSignedTranscriptGrant({ wallet: "B" });
    const a = grantA.address.toLowerCase();
    const b = grantB.address.toLowerCase();
    const backend = new MemoryJson();
    const index = new MemoryTranscriberIndexStore();
    await index.add(a, "ma");
    await index.add(b, "mb");
    const entriesFor: string[] = [];
    const entries = index.entries.bind(index);
    index.entries = async (address) => { entriesFor.push(address); return entries(address); };
    const inFlight = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const api = {
      async getMeeting(id: string) {
        if (id === "mb") { inFlight.resolve(); await release.promise; }
        return { id, status: "failed", platform: "jitsi", meeting_url: "https://meet.example/room", created_at: new Date().toISOString(), metadata: { tinychat_address: id === "mb" ? b : a } };
      },
      async lookupMeetingByIdempotencyKey() { return null; },
    } as unknown as TranscriptionApiClient;
    const stored = (grant: typeof grantA): StoredDelegation => ({
      serialized: grant.envelope, expiresAt: grant.expiresAt.toISOString(), grantedAt: new Date().toISOString(), actions: [], path: "connectors",
    });
    const records = new Map<string, StoredDelegation>([[a, stored(grantA)], [b, stored(grantB)]]);
    const lane = new BackendStorageLane();
    const worker = new TranscriptDeliveryWorker({
      api, index, node: { computeDelegationCid: grantA.computeDelegationCid } as unknown as TinyCloudNode,
      backendDid: grantA.backendDid, configuredHost: grantA.configuredHost, eligibility: () => true, storageLane: lane, sweepMs: 60_000,
      delegationStore: { async load(owner) { return records.get(owner) ?? null; }, async remove(owner) { records.delete(owner); } },
      deliveryStore: new KvTranscriptDeliveryStore(backend, lane),
      governor: { take: async () => {} } as unknown as WriteGovernor,
    });
    // B's delivery is in flight, so A's wake waits in the queue behind it.
    expect(await worker.wake(b, "mb", "completed")).toBe("queued");
    await inFlight.promise;
    expect(await worker.wake(a, "ma", "completed")).toBe("queued");
    const admissionReads = entriesFor.filter((address) => address === a).length;
    // The erase: the worker forgets the address and the index loses it, so a sweep cannot pick it up either.
    await worker.forget(a);
    await index.forget(a);
    release.resolve();
    await worker.sweep();
    expect(entriesFor.filter((address) => address === a).length).toBe(admissionReads);
    expect(backend.values.has(rowKey(a))).toBe(false);
    expect(backend.values.has(rowKey(b))).toBe(true);
  });
});
