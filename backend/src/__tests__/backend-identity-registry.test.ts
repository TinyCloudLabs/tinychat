import { afterEach, expect, spyOn, test } from "bun:test";
import { createBackendIdentity } from "@tinyboilerplate/server";
import { NodeWasmBindings, PrivateKeySigner } from "@tinycloud/node-sdk";
import { registryOwnerKeyV2, signLocationRecordV2, type LocationRecordV2 } from "@tinycloud/sdk-core";

const HOST = "https://backend-node.test";
const MOVED = "https://moved-node.test";
const NODE_DID = "did:key:z6MkjkxcrsuBXGxVYAZFC1hPUViiRXLC5Kup4G9aBkFoPimV";
const PREFIX = "registry-cache-test";
const backendKey = `0x${"11".repeat(32)}`;
const userKey = `0x${"22".repeat(32)}`;
const originalFetch = globalThis.fetch;

afterEach(() => { globalThis.fetch = originalFetch; });

function fixture() {
  const protocol = new NodeWasmBindings().protocolVersion();
  const registry: string[] = [];
  const activations: string[] = [];
  const invocations: string[] = [];
  let value = "initial";
  let failure: "unavailable" | "transport" | undefined;
  let published: LocationRecordV2 | undefined;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === "https://registry.tinycloud.xyz") {
      const path = decodeURIComponent(url.pathname).toLowerCase();
      if (!/^\/v[12]\/locations\//.test(path)) throw new Error("Unexpected registry request");
      registry.push(path);
      if (failure === "transport") throw new TypeError("Registry connection failed");
      if (failure === "unavailable") return new Response(null, { status: 503 });
      if (published && path === `/v2/locations/${registryOwnerKeyV2(published.subject).toLowerCase()}`) {
        return Response.json({ record: published });
      }
      return Response.json({ error: "location record not found" }, { status: 404 });
    }
    if (url.origin !== HOST && url.origin !== MOVED) throw new Error("Unexpected node origin");
    switch (url.pathname) {
      case "/info": return Response.json({ protocol, version: "1.0.0", nodeId: NODE_DID, features: [] });
      case "/.well-known/tinycloud/node-keys": return Response.json({ nodeDid: NODE_DID });
      case "/delegate":
        activations.push(url.origin);
        return Response.json({ activated: [], skipped: [] });
      case "/invoke": {
        invocations.push(url.origin);
        const token = new Headers(init?.headers).get("authorization")!;
        const { att } = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString());
        const action = Object.values(att).flatMap(entry => Object.keys(entry as object))[0];
        if (action === "tinycloud.kv/put") {
          value = String(init?.body);
          return new Response(null, { status: 200 });
        }
        if (action === "tinycloud.kv/get") return new Response(value);
        throw new Error(`Unexpected invocation: ${action}`);
      }
      default: throw new Error(`Unexpected node endpoint: ${url.pathname}`);
    }
  }) as typeof fetch;
  return {
    activations, invocations,
    requests(address: string) { return registry.filter(path => path.endsWith(address.toLowerCase())); },
    create: (privateKey = backendKey) => createBackendIdentity({ privateKey, host: HOST, prefix: PREFIX, autoCreateSpace: false }),
    failWith(next: typeof failure) { failure = next; },
    publish(record: typeof published) { published = record; },
  };
}

test("reuses the backend location across KV reads and writes", async () => {
  const local = fixture();
  const { node, did } = await local.create();
  const address = did.slice(did.lastIndexOf(":") + 1);
  expect((await node.kv.put("entry", "first")).ok).toBe(true);
  const warm = local.requests(address);
  expect(warm).toContain(`/v2/locations/${address.toLowerCase()}`);
  expect(warm).toContain(`/v1/locations/${did.toLowerCase()}`);
  expect(await node.kv.get("entry")).toMatchObject({ ok: true, data: { data: "first" } });
  expect((await node.kv.put("entry", "second")).ok).toBe(true);
  expect(await node.kv.get("entry")).toMatchObject({ ok: true, data: { data: "second" } });
  expect(local.requests(address)).toEqual(warm);
});

test.each(["unavailable", "transport"] as const)("looks up again after a %s registry result", async failure => {
  const local = fixture();
  let time = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => time);
  try {
    const { node } = await local.create();
    expect((await node.kv.get("entry")).ok).toBe(true);
    time += 60_000;
    local.failWith(failure);
    expect((await node.kv.get("entry")).ok).toBe(false);
    const before = local.requests(node.address!).length;
    local.failWith(undefined);
    expect((await node.kv.put("entry", "recovered")).ok).toBe(true);
    expect(local.requests(node.address!).length - before).toBe(2);
  } finally { clock.mockRestore(); }
});

test("refreshes the backend location at 60 seconds, not at re-sign-in", async () => {
  const local = fixture();
  let time = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => time);
  try {
    const { node } = await local.create();
    expect((await node.kv.get("entry")).ok).toBe(true);
    const warm = local.requests(node.address!);
    time = 59_999;
    await node.signIn();
    expect((await node.kv.get("entry")).ok).toBe(true);
    expect(local.requests(node.address!)).toEqual(warm);
    time = 60_000;
    expect((await node.kv.get("entry")).ok).toBe(true);
    expect(local.requests(node.address!).length - warm.length).toBe(2);
  } finally { clock.mockRestore(); }
});

test("a second backend identity looks up even the same address independently", async () => {
  const local = fixture();
  const first = await local.create();
  expect((await first.node.kv.get("entry")).ok).toBe(true);
  const warm = local.requests(first.node.address!).length;
  const second = await local.create();
  expect((await second.node.kv.get("entry")).ok).toBe(true);
  expect(local.requests(first.node.address!).length).toBeGreaterThan(warm);
});

test("routed activation and existing access see a user's published location", async () => {
  const local = fixture();
  const { node } = await local.create();
  const user = await local.create(userKey);
  const delegation = await user.node.createDelegation({
    delegateDID: node.did, path: "", actions: ["tinycloud.kv/get", "tinycloud.kv/put"],
  });
  const access = await node.useDelegation(delegation);
  expect(local.activations.at(-1)).toBe(HOST);
  const signer = new PrivateKeySigner(userKey);
  local.publish(await signLocationRecordV2({
    version: 2, subject: user.did, sequence: 1, updated_at: new Date().toISOString(),
    nodes: [{ did: NODE_DID, url: MOVED }], encryptionNode: null,
    spaces: [{ space: delegation.spaceId.toLowerCase(), nodes: [{ did: NODE_DID, mode: "read-write" }] }],
  }, { type: "did:pkh", signMessage: message => signer.signMessage(message) }));
  const before = local.requests(user.node.address!).length;
  await node.useDelegation(delegation);
  expect(local.requests(user.node.address!).length - before).toBe(1);
  expect(local.activations.at(-1)).toBe(MOVED);
  expect((await access.kv.get("entry")).ok).toBe(true);
  expect((await access.kv.put("entry", "updated")).ok).toBe(true);
  expect(local.invocations.slice(-2)).toEqual([MOVED, MOVED]);
  expect(local.requests(user.node.address!).length - before).toBe(3);
});
