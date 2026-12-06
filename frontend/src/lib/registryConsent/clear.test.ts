// TC-4488: the clear step over the SDK's `clearOwnerRegistryRecord`, read back against a fake registry. Records are signed
// for real and read through the app's own verifying reader; no network, no production registry.
import { afterEach, describe, expect, test } from "bun:test";
import { privateKeyToAccount } from "viem/accounts";
import { registryOwnerKeyV2, signLocationRecordV2, type LocationRecordV2 } from "@tinycloud/sdk-core";
import { debugEvents, setDebugLogEnabledForTests } from "../debugLog";
import { readCurrentLocationRecord } from "../registryEditor/adapter";
import {
  clearOwnerRegistryRecord,
  isEmptyRegistryRecord,
  registryClearRetryable,
  type LegacyRecordState,
  type RegistryClearClient,
  type RegistryClearOutcome,
} from "./clear";

afterEach(() => setDebugLogEnabledForTests(false));

const ACCOUNT = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const DID = `did:pkh:eip155:1:${ACCOUNT.address}`;
const NODE = "did:key:z6MkjHi79SMX4doJyo2w7jDTM6Fa7iX6EVZWXNbJ6RzBm3Wi";
const SPACE = `tinycloud:pkh:eip155:1:${ACCOUNT.address.toLowerCase()}:default`;
const signer = { type: "did:pkh" as const, signMessage: (message: string) => ACCOUNT.signMessage({ message }) };

function sign(sequence: number, listed: boolean): Promise<LocationRecordV2> {
  return signLocationRecordV2(
    {
      version: 2,
      subject: DID,
      nodes: listed ? [{ did: NODE, url: "https://node.tinycloud.xyz" }] : [],
      spaces: listed ? [{ space: SPACE, nodes: [{ did: NODE, mode: "read-write" }] }] : [],
      encryptionNode: listed ? NODE : null,
      updated_at: "2026-12-05T10:00:00.000Z",
      sequence,
    },
    signer,
  );
}

/** An in-memory v2 registry. A PUT is accepted only at a higher sequence, as the real one does. */
interface Registry {
  fetchImpl: typeof fetch;
  puts: LocationRecordV2[];
  current(): LocationRecordV2 | null;
}

function fakeRegistry(initial: LocationRecordV2 | null): Registry {
  let record = initial;
  const puts: LocationRecordV2[] = [];
  const key = registryOwnerKeyV2(DID);
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(String(input)).toBe(`https://registry.tinycloud.xyz/v2/locations/${encodeURIComponent(key)}`);
    if (init?.method === "PUT") {
      const next = JSON.parse(String(init.body)) as LocationRecordV2;
      if (record && next.sequence <= record.sequence) return new Response(JSON.stringify({ error: "stale record sequence" }), { status: 409 });
      puts.push(next);
      record = next;
      return new Response(JSON.stringify({ record, status: "updated" }), { status: 200 });
    }
    return record ? new Response(JSON.stringify({ record }), { status: 200 }) : new Response(JSON.stringify({ error: "location record not found" }), { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, puts, current: () => record };
}

/** The SDK's clear, as specified: absent gives "absent", an empty record gives "already-empty", else it signs sequence + 1. */
function sdkOver(registry: Registry, override?: RegistryClearOutcome | Error): RegistryClearClient & { calls: number } {
  const client = {
    did: DID,
    calls: 0,
    async clearOwnerRegistryRecord(): Promise<RegistryClearOutcome> {
      client.calls += 1;
      if (override instanceof Error) throw override;
      if (override !== undefined) return override;
      const current = registry.current();
      if (current === null) return "absent";
      if (isEmptyRegistryRecord(current)) return "already-empty";
      const response = await registry.fetchImpl("https://registry.tinycloud.xyz/v2/locations/" + encodeURIComponent(registryOwnerKeyV2(DID)), {
        method: "PUT",
        body: JSON.stringify(await sign(current.sequence + 1, false)),
      });
      return response.status === 200 ? "cleared" : "unavailable";
    },
  };
  return client;
}

const readFrom = (registry: Registry) => (did: string) => readCurrentLocationRecord(did, { fetch: registry.fetchImpl });
const legacy = (state: LegacyRecordState) => async () => state;

describe("the registry clear step", () => {
  test("a published record is replaced by an empty one at the next sequence, and the read-back passes", async () => {
    const registry = fakeRegistry(await sign(7, true));
    const result = await clearOwnerRegistryRecord(sdkOver(registry), readFrom(registry), legacy("absent"));
    expect(result).toEqual({ status: "ok" });
    expect(registry.puts).toHaveLength(1);
    const written = registry.current()!;
    expect(written.sequence).toBe(8);
    expect(written.nodes).toEqual([]);
    expect(written.spaces).toEqual([]);
    expect(written.encryptionNode).toBeNull();
  });

  test("an owner with no record gets nothing written, and that is a pass", async () => {
    const registry = fakeRegistry(null);
    const sdk = sdkOver(registry);
    expect(await clearOwnerRegistryRecord(sdk, readFrom(registry), legacy("absent"))).toEqual({ status: "ok" });
    expect(sdk.calls).toBe(1);
    expect(registry.puts).toEqual([]);
  });

  test("a second call finds the empty record, writes nothing more and passes again", async () => {
    const registry = fakeRegistry(await sign(2, true));
    const sdk = sdkOver(registry);
    expect(await clearOwnerRegistryRecord(sdk, readFrom(registry), legacy("absent"))).toEqual({ status: "ok" });
    expect(await clearOwnerRegistryRecord(sdk, readFrom(registry), legacy("absent"))).toEqual({ status: "ok" });
    expect(registry.puts).toHaveLength(1);
    expect(registry.current()!.sequence).toBe(3);
  });

  test("a record that still lists a node after the SDK said cleared fails the read-back", async () => {
    const registry = fakeRegistry(await sign(4, true));
    const result = await clearOwnerRegistryRecord(sdkOver(registry, "cleared"), readFrom(registry), legacy("absent"));
    expect(result).toEqual({ status: "failed", reason: "not-empty" });
    expect(registryClearRetryable(result)).toBe(true);
  });

  test("a record that does not verify, or a registry that cannot be read, fails the read-back", async () => {
    const forged = { ...(await sign(5, false)), sequence: 6 };
    const bad = fakeRegistry(forged);
    expect(await clearOwnerRegistryRecord(sdkOver(bad, "cleared"), readFrom(bad), legacy("absent"))).toEqual({ status: "failed", reason: "unreadable" });
    const down = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
    const registry = fakeRegistry(null);
    const result = await clearOwnerRegistryRecord(sdkOver(registry, "absent"), (did) => readCurrentLocationRecord(did, { fetch: down }), legacy("absent"));
    expect(result).toEqual({ status: "failed", reason: "unreadable" });
    expect(registryClearRetryable(result)).toBe(true);
  });

  test("a v1 record means the record is not emptied, and another try cannot help", async () => {
    const registry = fakeRegistry(null);
    const result = await clearOwnerRegistryRecord(sdkOver(registry), readFrom(registry), legacy("listed"));
    expect(result).toEqual({ status: "failed", reason: "v1-record" });
    expect(registryClearRetryable(result)).toBe(false);
  });

  test("a v1 table that cannot be read is not a pass", async () => {
    const registry = fakeRegistry(await sign(1, false));
    const result = await clearOwnerRegistryRecord(sdkOver(registry), readFrom(registry), legacy("unreadable"));
    expect(result).toEqual({ status: "failed", reason: "unreadable" });
  });

  test("an SDK that cannot clear, or says so, is reported and nothing is read", async () => {
    const registry = fakeRegistry(await sign(3, true));
    let reads = 0;
    const counting = (did: string) => { reads += 1; return readFrom(registry)(did); };
    expect(await clearOwnerRegistryRecord({ did: DID }, counting, legacy("absent"))).toEqual({ status: "unsupported" });
    expect(await clearOwnerRegistryRecord(sdkOver(registry, "needs-one"), counting, legacy("absent"))).toEqual({ status: "failed", reason: "needs-one" });
    expect(registryClearRetryable({ status: "failed", reason: "needs-one" })).toBe(false);
    expect(await clearOwnerRegistryRecord(sdkOver(registry, "unavailable"), counting, legacy("absent"))).toEqual({ status: "failed", reason: "unavailable" });
    expect(await clearOwnerRegistryRecord(sdkOver(registry, new Error("boom")), counting, legacy("absent"))).toEqual({ status: "failed", reason: "unavailable" });
    expect(reads).toBe(0);
    expect(registry.puts).toEqual([]);
  });

  test("the method is called on the client, and every answer but ok reaches the session log", async () => {
    setDebugLogEnabledForTests(true);
    const before = debugEvents().length;
    const registry = fakeRegistry(await sign(3, true));
    // Called on the client, the answer is "needs-one"; called detached, it would be "unavailable".
    const client = { did: DID, clearOwnerRegistryRecord(this: unknown) { return Promise.resolve(this === client ? "needs-one" as const : "unavailable" as const); } };
    expect(await clearOwnerRegistryRecord(client, readFrom(registry), legacy("absent"))).toEqual({ status: "failed", reason: "needs-one" });
    expect(debugEvents().slice(before).map((event) => event.phase)).toContain("not_emptied_needs-one");
  });
});
