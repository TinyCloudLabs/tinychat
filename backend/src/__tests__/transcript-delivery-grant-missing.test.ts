// When the owner's transcript-writer grant has lapsed (none held, or it ended), delivery skips the meeting without
// contacting the upstream API and records why on it (`grant_missing`). The record holds nothing back: once a grant is
// back the next delivery writes the meeting and clears it. A grant that is not the owner's (foreign, invalid) is not a lapse.
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import type { TinyCloudNode } from "@tinycloud/node-sdk";
import { CONNECTOR_SCHEMA, type StoredDelegation } from "@tinyboilerplate/core";
import { BackendStorageLane } from "../services/backend-storage-lane.js";
import { MemoryTranscriberIndexStore, type JsonKv } from "../services/transcriber-index.js";
import { KvTranscriptDeliveryStore, TranscriptDeliveryWorker, WriteGovernor, type DeliveryState } from "../services/transcript-delivery.js";
import { TranscriptionApiError, type TranscriptionApiClient, type TranscriptionMeeting } from "../services/transcription-api.js";
import { makeSignedTranscriptGrant, type SignedTranscriptGrant } from "./helpers/transcript-grant.js";

const HOUR = 3_600_000;
const databases: Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

class MemoryJson implements JsonKv {
  readonly values = new Map<string, unknown>();
  puts = 0;
  async get<T>(key: string): Promise<T | null> { return (this.values.get(key) as T | undefined) ?? null; }
  async put(key: string, value: unknown): Promise<void> { this.puts++; this.values.set(key, structuredClone(value)); }
  async remove(key: string): Promise<void> { this.values.delete(key); }
  async keys(prefix: string): Promise<string[]> { return [...this.values.keys()].filter((key) => key.startsWith(prefix)); }
}

async function fixture(grant: SignedTranscriptGrant, held: SignedTranscriptGrant | null = null) {
  const backend = new MemoryJson();
  const index = new MemoryTranscriberIndexStore();
  const bodies = new Map<string, string>();
  const db = new Database(":memory:");
  databases.push(db);
  for (const table of CONNECTOR_SCHEMA) db.exec(table.sql);
  const counts = { meeting: 0, activation: 0 };
  const records = new Map<string, StoredDelegation>();
  const hold = (value: SignedTranscriptGrant) => records.set(grant.address.toLowerCase(), {
    serialized: value.envelope, expiresAt: value.expiresAt.toISOString(), grantedAt: new Date().toISOString(), actions: [], path: "connectors",
  });
  if (held) hold(held);
  const meetings = new Map<string, TranscriptionMeeting>();
  const meeting = (id: string): TranscriptionMeeting => ({
    id, status: "completed", platform: "jitsi", meeting_url: "https://meet.example/room", created_at: new Date().toISOString(),
    metadata: { tinychat_address: grant.address },
  });
  const api: TranscriptionApiClient = {
    async getMeeting(id) {
      counts.meeting++;
      const value = meetings.get(id);
      if (!value) throw new TranscriptionApiError(404, "meeting_not_found", "Not found");
      return value;
    },
    async getTranscript(id) {
      return { pending: false, transcript: {
        meeting_id: id, status: "completed", version: 1, segments: [{ id: "seg", speaker_id: "sp", speaker_name: "Alice", start: 1, end: 3, text: "hello" }],
      } };
    },
    async lookupMeetingByIdempotencyKey() { return null; },
    async createMeeting() { throw new Error("unused"); },
    async stopMeeting() { throw new Error("unused"); },
    async deleteMeeting() { throw new Error("unused"); },
  };
  const sql = { db: () => ({
    async query(text: string, params: unknown[]) {
      return { ok: true, data: { rows: db.query(text).all(...params as (string | number | null)[]).map((row) => Object.values(row as object)) } };
    },
    async execute(text: string, params: unknown[] = []) {
      db.query(text).run(...params as (string | number | null)[]);
      return { ok: true, data: {} };
    },
  }) };
  const kv = {
    async get(key: string) { return bodies.has(key) ? { ok: true, data: bodies.get(key) } : { ok: false, error: { code: "KV_NOT_FOUND", service: "kv", message: key } }; },
    async put(key: string, value: string) { bodies.set(key, value); return { ok: true, data: {} }; },
  };
  const node = {
    computeDelegationCid: grant.computeDelegationCid,
    async useDelegation() { counts.activation++; return { sql, kv }; },
  } as unknown as TinyCloudNode;
  const storageLane = new BackendStorageLane();
  const worker = new TranscriptDeliveryWorker({
    api, index, node, backendDid: grant.backendDid, configuredHost: grant.configuredHost,
    eligibility: () => true, storageLane, sweepMs: 60_000,
    delegationStore: {
      async load(address) { return records.get(address) ?? null; },
      async remove(address) { records.delete(address); },
    },
    deliveryStore: new KvTranscriptDeliveryStore(backend, storageLane),
    governor: { take: async () => {} } as WriteGovernor,
  });
  const admit = async (id: string) => { await index.add(grant.address, id); meetings.set(id, meeting(id)); };
  const state = () => backend.values.get(`transcriber/delivery/${grant.address.toLowerCase()}`) as DeliveryState | undefined;
  return { worker, backend, records, counts, admit, hold, state };
}

describe("transcript delivery without a usable grant", () => {
  it("records grant_missing on a woken meeting, never contacts upstream, and holds nothing back once a grant is back", async () => {
    const grant = await makeSignedTranscriptGrant();
    const f = await fixture(grant);
    await f.admit("m-1");
    await f.worker.wake(grant.address, "m-1", "completed");
    await f.worker.sweep();
    expect(f.state()?.retry["m-1"]).toEqual({ attempts: 0, code: "grant_missing", nextAt: 0 });
    expect(f.state()?.done["m-1"]).toBeUndefined();
    expect(f.counts).toEqual({ meeting: 0, activation: 0 });

    // The browser re-mints the grant (the route invalidates the worker's cached absence); the next sweep delivers without waiting out any backoff.
    f.hold(grant);
    f.worker.invalidateGrant(grant.address);
    await f.worker.sweep();
    expect(f.state()?.done["m-1"]?.how).toBe("written");
    expect(f.state()?.retry["m-1"]).toBeUndefined();
    await f.worker.stop();
  });

  it("marks every undelivered meeting of an address in one pass, and writes nothing more while the grant stays missing", async () => {
    const grant = await makeSignedTranscriptGrant();
    const f = await fixture(grant);
    await f.admit("a");
    await f.admit("b");
    await f.admit("c");
    // A meeting already waiting out a real retry keeps its own code.
    f.backend.values.set(`transcriber/delivery/${grant.address.toLowerCase()}`, {
      v: 1, done: { c: { at: 1, how: "written" } }, watch: {},
      retry: { b: { attempts: 2, nextAt: Date.now() + HOUR, code: "storage_error" } }, confirm: {},
    } satisfies DeliveryState);
    await f.worker.sweep();
    expect(f.state()?.retry.a).toEqual({ attempts: 0, code: "grant_missing", nextAt: 0 });
    expect(f.state()?.retry.b.code).toBe("storage_error");
    expect(f.state()?.retry.c).toBeUndefined();
    const writes = f.backend.puts;
    await f.worker.sweep();
    expect(f.backend.puts).toBe(writes);
    expect(f.counts).toEqual({ meeting: 0, activation: 0 });
    await f.worker.stop();
  });

  it("treats a grant that ended the same way, and leaves a grant that is not the owner's unmarked", async () => {
    const ended = await makeSignedTranscriptGrant({ now: Date.now() - 2 * HOUR, expiresAt: Math.floor((Date.now() - HOUR) / 1000) });
    const lapsed = await fixture(ended, ended);
    await lapsed.admit("m-1");
    await lapsed.worker.sweep();
    expect(lapsed.state()?.retry["m-1"]?.code).toBe("grant_missing");
    expect(lapsed.records.size).toBe(0);
    await lapsed.worker.stop();

    // Another owner's grant stored under this address: removed, and not the user's to renew.
    const mine = await makeSignedTranscriptGrant();
    const theirs = await makeSignedTranscriptGrant({ wallet: "B" });
    const foreign = await fixture(mine, theirs);
    await foreign.admit("m-1");
    await foreign.worker.sweep();
    expect(foreign.state()?.retry?.["m-1"]).toBeUndefined();
    expect(foreign.records.size).toBe(0);
    await foreign.worker.stop();
  });
});
