// Disconnect agent on the sessions a user really has: a page reload restores the session with a wallet that cannot sign
// (readOnlyAccountProvider), and the SDK's own revoke asks that wallet for the owner's signature. The SDK here is the real
// web SDK (its WASM, SIWE and session storage); only the node and the backend are answered by fetch.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { privateKeyToAccount } from "viem/accounts";
import { createTinyCloudWeb, restoreTinyCloudWebSession, type EIP1193Provider } from "@tinyboilerplate/client";
import { SiweMessage, type TinyCloudWeb } from "@tinycloud/web-sdk";
import { installDom } from "@/test/dom";
import { atOrigin } from "@/test/productOrigin";
import { webSignInManifest } from "@/lib/homeFeatures";
import { WEB_APP_MANIFEST } from "@/lib/webSignInPrefetch";
import { markReadOnlySession, readOnlyAccountProvider, withOwnerSignature } from "@/lib/replication/readOnlyAccountProvider";
import { revokeMcpGrants } from "@/lib/agentDelegation";
import { createAgentAccessController } from "./useAgentEnablement";

// Anvil's second default key: a well-known test key, never a real account.
const account = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const ADDRESS = account.address;
const NODE = "http://127.0.0.1:9";
const BACKEND = "https://api.test";
const SERVICE_DID = "did:key:z6MkMcpService";
const OLDER = "bafkr4ihow4ag72ttq3roq3titizi2zqqamlsyjirhpjky4vlwhzjv5iq2e";
const NEWER = "bafkr4iakuny2b2mw4orkb2wkvrikyqjtn4oecwiwlkkxo6kz7oz2o4azdi";
const UNCONFIRMED = "Couldn't confirm the disconnect. Try again.";
const config = { autoCreateSpace: false, includeAccountRegistryPermissions: false as const, tinycloudHosts: [NODE], tinycloudRegistryUrl: NODE, newUserHost: NODE };
const manifest = webSignInManifest(WEB_APP_MANIFEST, [], ADDRESS);
/** What a tinycloud node 1.26.32 answers at /.well-known/tinycloud/node-keys: the public identity of a throwaway node. */
const NODE_PUBLIC = {
  nodeDid: "did:key:z6Mkqp82xwbjGgzPawM83qsggTZc5zbjPkrvju6p87jLRoCg",
  shareInvitationPublicKey: "qP4AV4oGtIsG5RLJkjgtjNmpHPtlmA5IUE1sTft8g4E",
  renewerDid: "did:key:z6MkohkRgPsrN9ueGi1hxogfx2iUSxT3hBqR4DTJgj4PCTs4",
  renewerPublicKey: "iW9na3N2NQBK5d0jbaMYeLEKduD7UEp2dmXIWKudHfc",
  renewerEpoch: 1,
};
const NODE_FEATURES = ["kv", "delegation", "sharing", "sql", "hooks", "hooks-effective-end-v1", "signed-urls", "encryption", "kv-sync-v1", "kv-sync-root", "delegation-issued-query-v1"];

/** What the backend lists for the owner, what the node has revoked, and what it has been told to refuse. */
const world = { listed: [] as string[], revoked: new Set<string>(), revokeRefused: new Set<string>(), forgetStatus: 204 };
/** Every request the page made, as `METHOD path`. */
let requests: string[] = [];
let revokeCid: string | undefined;

let restoreDom: () => void;
const realFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : undefined;
    const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
    const method = init?.method ?? request?.method ?? "GET";
    requests.push(`${method} ${url.origin === BACKEND ? "backend" : "node"} ${url.pathname}`);
    if (url.origin === BACKEND) {
      if (url.pathname === "/api/agent/session/revoked") {
        const { grantCids } = JSON.parse(String(init?.body)) as { grantCids: string[] };
        if (world.forgetStatus === 204) world.listed = world.listed.filter(cid => !grantCids.includes(cid));
        return new Response(null, { status: world.forgetStatus });
      }
      // The MCP reads the grants as live while a listed grant is unrevoked on the node.
      const active = world.listed.some(cid => !world.revoked.has(cid));
      return Response.json({
        status: active ? "active" : "none", transcriptStatus: active ? "active" : "none", revision: "mcp",
        mcp: { serviceDid: SERVICE_DID, ...(world.listed.length ? { grantCids: world.listed } : {}) },
      });
    }
    if (url.pathname.includes("/locations/")) return Response.json({ error: "location record not found" }, { status: 404 });
    if (url.pathname === "/revoke") {
      const headers = new Headers(init?.headers ?? request?.headers);
      // The node takes a revocation only with the owner's signature.
      if (!headers.get("authorization")) return new Response("Unauthorized Revoker", { status: 403 });
      if (revokeCid && world.revokeRefused.has(revokeCid)) return new Response("refused", { status: 403 });
      if (revokeCid) world.revoked.add(revokeCid);
      return Response.json({ revoked: true, cid: revokeCid });
    }
    if (url.pathname.endsWith("/info")) return Response.json({ protocol: 1, version: "1.26.32", features: NODE_FEATURES, nodeId: NODE_PUBLIC.nodeDid, inTEE: false });
    if (url.pathname.endsWith("/node-keys")) return Response.json(NODE_PUBLIC);
    return Response.json({});
  }) as typeof fetch;
});
afterAll(() => { globalThis.fetch = realFetch; });
beforeEach(() => {
  restoreDom = installDom();
  atOrigin();
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, String(value)); },
    removeItem: (key: string) => { data.delete(key); },
    key: (index: number) => [...data.keys()][index] ?? null,
    get length() { return data.size; },
    clear: () => data.clear(),
  };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: storage });
  Object.defineProperty(window, "localStorage", { configurable: true, value: storage });
  requests = [];
  revokeCid = undefined;
  world.listed = [];
  world.revokeRefused = new Set();
  world.forgetStatus = 204;
  world.revoked = new Set();
});
afterEach(() => { restoreDom(); Reflect.deleteProperty(globalThis, "localStorage"); });

/** The wallet of a sign-in: it signs the SIWE it is shown (OpenKey does, in its own approval screen). */
const wallet = {
  request: async ({ method, params }: { method: string; params?: unknown[] }) => {
    if (method === "eth_accounts" || method === "eth_requestAccounts") return [ADDRESS];
    if (method === "eth_chainId") return "0x1";
    if (method === "personal_sign") {
      const message = String(params![0]);
      return account.signMessage({ message: message.startsWith("0x") ? { raw: message as `0x${string}` } : message });
    }
    throw new Error(`unsupported ${method}`);
  },
  on: () => undefined,
  removeListener: () => undefined,
} as EIP1193Provider;

/** The session a page reload leaves: the saved sign-in, restored with a wallet that cannot sign, as App.tsx restores it. */
async function restoredSession(): Promise<TinyCloudWeb> {
  await createTinyCloudWeb(wallet, { ...config, manifest }).signIn();
  const restored = await restoreTinyCloudWebSession(ADDRESS, { ...config, manifest, provider: readOnlyAccountProvider(ADDRESS) });
  expect(restored.status).toBe("restored");
  markReadOnlySession(restored.tcw!);
  return restored.tcw!;
}

/** OpenKey as the page sees it: every connect and every approval screen is counted; the owner's key signs. */
function openkey() {
  const seen = { connects: 0, approvals: [] as string[] };
  const connect = async () => {
    seen.connects++;
    return { address: ADDRESS, openkey: { signMessage: async ({ message }: { message: string }) => { seen.approvals.push(message); return { signature: await account.signMessage({ message }) }; } } };
  };
  return { seen, connect };
}

function controllerFor(tcw: TinyCloudWeb, connect: ReturnType<typeof openkey>["connect"]) {
  // Records which grant each revoke call is for, so the node can answer for that grant.
  const revoke = tcw.revokeDelegation.bind(tcw);
  tcw.revokeDelegation = (cid: string) => { revokeCid = cid; return revoke(cid); };
  const query = tcw.delegations.query.bind(tcw.delegations);
  tcw.delegations.query = ((...args: Parameters<typeof query>) => { requests.push("LIST delegations"); return query(...args); }) as typeof query;
  return createAgentAccessController({
    backendUrl: BACKEND, tcw, sessionStore: { getToken: () => "token" } as never, appName: "test", openkeyHost: "https://openkey.test",
    _ownerConnect: connect as never,
  });
}
const revokes = () => requests.filter(line => line.endsWith(" /revoke")).length;

describe("Disconnect agent after a page reload (a restored session whose wallet cannot sign)", () => {
  test("revokes the stored grant with one OpenKey approval, forgets it, and shows Disconnected", async () => {
    const tcw = await restoredSession();
    world.listed = [OLDER];
    const { seen, connect } = openkey();
    const controller = controllerFor(tcw, connect);
    await controller.refresh();
    expect(controller.getSnapshot().capability).toBe("enabled");
    await controller.onDisconnect();
    expect(revokes()).toBe(1);
    expect(requests).not.toContain("LIST delegations");
    expect(seen.connects).toBe(1);
    expect(seen.approvals).toHaveLength(1);
    expect(seen.approvals[0]).toContain(`URI: ucan:${OLDER}`);
    expect(requests).toContain("POST backend /api/agent/session/revoked");
    expect(world.listed).toEqual([]);
    expect(controller.getSnapshot()).toMatchObject({ capability: "available", status: "none", enableError: null });
    controller.dispose();
  });

  test("revokes every stored grant, newest first, with one connect and one approval each", async () => {
    const tcw = await restoredSession();
    world.listed = [OLDER, NEWER];
    const { seen, connect } = openkey();
    const controller = controllerFor(tcw, connect);
    await controller.refresh();
    await controller.onDisconnect();
    expect(revokes()).toBe(2);
    expect(seen.connects).toBe(1);
    expect(seen.approvals.map(message => message.match(/URI: ucan:(\S+)/)?.[1])).toEqual([NEWER, OLDER]);
    expect(world.listed).toEqual([]);
    expect(controller.getSnapshot()).toMatchObject({ status: "none", enableError: null });
    controller.dispose();
  });

  test("a second Disconnect after the grants are gone asks for no approval and sends no revoke", async () => {
    const tcw = await restoredSession();
    world.listed = [OLDER];
    const { seen, connect } = openkey();
    const controller = controllerFor(tcw, connect);
    await controller.refresh();
    await controller.onDisconnect();
    const approvals = seen.approvals.length;
    const sent = revokes();
    await controller.onDisconnect();
    expect(seen.connects).toBe(1);
    expect(seen.approvals).toHaveLength(approvals);
    expect(revokes()).toBe(sent);
    controller.dispose();
  });

  test("a refused revoke keeps its id listed, forgets the one that succeeded, and shows the unchanged text", async () => {
    const tcw = await restoredSession();
    world.listed = [OLDER, NEWER];
    world.revokeRefused = new Set([NEWER]);
    const { connect } = openkey();
    const controller = controllerFor(tcw, connect);
    await controller.refresh();
    await controller.onDisconnect();
    expect(revokes()).toBe(2);
    expect(world.listed).toEqual([NEWER]);
    expect(controller.getSnapshot()).toMatchObject({ status: null, enableError: UNCONFIRMED });
    controller.dispose();
  });

  test("a declined OpenKey approval revokes nothing, asks no more than once per grant, and shows the unchanged text", async () => {
    const tcw = await restoredSession();
    world.listed = [OLDER];
    const approvals: string[] = [];
    const declined = async () => ({ address: ADDRESS, openkey: { signMessage: async ({ message }: { message: string }) => { approvals.push(message); throw { code: "USER_CANCELLED" }; } } });
    const controller = controllerFor(tcw, declined as never);
    await controller.refresh();
    await controller.onDisconnect();
    expect(approvals).toHaveLength(1);
    expect(revokes()).toBe(0);
    expect(world.listed).toEqual([OLDER]);
    expect(controller.getSnapshot()).toMatchObject({ status: null, enableError: UNCONFIRMED });
    controller.dispose();
  });

  test("still shows Disconnected when the backend cannot drop the id; the id stays listed for the next Disconnect", async () => {
    const tcw = await restoredSession();
    world.listed = [OLDER];
    world.forgetStatus = 503;
    const { connect } = openkey();
    const controller = controllerFor(tcw, connect);
    await controller.refresh();
    await controller.onDisconnect();
    expect(world.revoked.has(OLDER)).toBe(true);
    expect(world.listed).toEqual([OLDER]);
    expect(controller.getSnapshot()).toMatchObject({ status: "none", enableError: null });
    controller.dispose();
  });
});

describe("Disconnect agent in the session a sign-in made", () => {
  test("revokes with its own wallet and asks OpenKey for nothing", async () => {
    const tcw = createTinyCloudWeb(wallet, { ...config, manifest });
    await tcw.signIn();
    world.listed = [OLDER];
    const { seen, connect } = openkey();
    const controller = controllerFor(tcw, connect);
    await controller.refresh();
    await controller.onDisconnect();
    expect(controller.getSnapshot().enableError).toBeNull();
    expect(revokes()).toBe(1);
    expect(seen.connects).toBe(0);
    expect(seen.approvals).toEqual([]);
    expect(world.listed).toEqual([]);
    expect(controller.getSnapshot()).toMatchObject({ status: "none", enableError: null });
    controller.dispose();
  });
});

describe("the restored wallet's owner signature", () => {
  const hex = (text: string) => `0x${Buffer.from(text).toString("hex")}`;
  const OTHER_ACCOUNT = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a").address;
  /** The message the SDK signs to revoke a grant (signOwnerRevocation), or a variation of it. */
  const revocation = (cid: string, fields: Partial<ConstructorParameters<typeof SiweMessage>[0]> = {}) => new SiweMessage({
    domain: "tinycloud.chat", address: ADDRESS, uri: `ucan:${cid}`, version: "1", chainId: 1, nonce: "abcdefgh12",
    issuedAt: "2026-12-07T06:00:00.000Z", expirationTime: "2026-12-07T06:10:00.000Z", ...fields,
  }).prepareMessage();
  const refused = (provider: EIP1193Provider, method: string, params: unknown[]) => expect(provider.request({ method, params })).rejects.toMatchObject({ code: 4200 });

  /** A client whose revoke asks the wallet for each of `asks` (as a SDK or a page script might), and records what was signed. */
  function clientAsking(asks: (cid: string) => string[], outcome: { ok: boolean } = { ok: true }) {
    const provider = readOnlyAccountProvider(ADDRESS);
    const result = { signed: [] as string[], answers: [] as string[] };
    const tcw = {
      provider,
      session: () => ({ address: ADDRESS, chainId: 1 }),
      revokeDelegation: async (cid: string) => {
        for (const message of asks(cid)) {
          try { result.answers.push(String(await provider.request({ method: "personal_sign", params: [hex(message), ADDRESS] }))); }
          catch (error) { result.answers.push(`refused ${(error as { code?: number }).code}`); }
        }
        return outcome;
      },
    } as unknown as TinyCloudWeb;
    const ownerSign = async (message: string) => { result.signed.push(message); return "0xowner"; };
    return { provider, tcw, ownerSign, result };
  }

  test("during a revoke the wallet signs that grant's revocation message and no other message asked of it", async () => {
    const { tcw, ownerSign, result } = clientAsking(cid => [
      revocation(cid),
      revocation(NEWER),
      // A login for another resource that lists this grant under Resources.
      revocation(cid, { uri: "https://tinycloud.one", resources: [`ucan:${cid}`] }),
      // A statement that quotes this grant's URI line while the real URI is another: what OpenKey would show as the owner's consent.
      revocation(cid, { uri: "did:key:z6MkOther", statement: `URI: ucan:${cid}`, resources: ["tinycloud:pkh:eip155:1:0x1:applications/kv/#/*"] }),
      // The right URI with anything the revocation never carries.
      revocation(cid, { statement: "Approve" }),
      revocation(cid, { resources: ["tinycloud:pkh:eip155:1:0x1:applications/kv/#/*"] }),
      revocation(cid, { requestId: "r" }),
      revocation(cid, { notBefore: "2026-12-07T06:00:00.000Z" }),
      // Another account, another chain, the id with more after it.
      revocation(cid, { address: OTHER_ACCOUNT }),
      revocation(cid, { chainId: 137 }),
      revocation(`${cid}extra`),
      // Not a SIWE, and a SIWE with text around it.
      `I authorise the transfer.\nURI: ucan:${cid}`,
      `${revocation(cid)}\n`,
      `note\n${revocation(cid)}`,
    ]);
    await revokeMcpGrants(tcw, SERVICE_DID, [OLDER], { ownerSign });
    expect(result.answers).toEqual(["0xowner", ...Array.from({ length: 13 }, () => "refused 4200")]);
    expect(result.signed).toEqual([revocation(OLDER)]);
  });

  test("a revocation message for the session's own account is signed whatever the case of its address", async () => {
    const { tcw, ownerSign, result } = clientAsking(cid => [revocation(cid)]);
    (tcw as unknown as { session: () => { address: string; chainId: number } }).session = () => ({ address: ADDRESS.toLowerCase(), chainId: 1 });
    await revokeMcpGrants(tcw, SERVICE_DID, [OLDER], { ownerSign });
    expect(result.answers).toEqual(["0xowner"]);
  });

  test("with no session to name the owner nothing is signed", async () => {
    const { tcw, ownerSign, result } = clientAsking(cid => [revocation(cid)]);
    (tcw as unknown as { session: () => undefined }).session = () => undefined;
    await revokeMcpGrants(tcw, SERVICE_DID, [OLDER], { ownerSign });
    expect(result.answers).toEqual(["refused 4200"]);
    expect(result.signed).toEqual([]);
  });

  test("during a revoke the wallet refuses every other method", async () => {
    const { provider, tcw, ownerSign } = clientAsking(() => []);
    const spy = tcw.revokeDelegation;
    tcw.revokeDelegation = async cid => {
      await refused(provider, "eth_signTypedData_v4", [ADDRESS, "{}"]);
      await refused(provider, "eth_sendTransaction", [{ from: ADDRESS, to: ADDRESS, value: "0x1" }]);
      await refused(provider, "eth_sign", [ADDRESS, hex(revocation(cid))]);
      await refused(provider, "wallet_switchEthereumChain", [{ chainId: "0x89" }]);
      return spy(cid);
    };
    await revokeMcpGrants(tcw, SERVICE_DID, [OLDER], { ownerSign });
  });

  test("the window is closed once the revoke returns, however it ended, and again after each grant", async () => {
    for (const outcome of [{ ok: true }, { ok: false }]) {
      const { provider, tcw, ownerSign, result } = clientAsking(cid => [revocation(cid)], outcome);
      const finished = revokeMcpGrants(tcw, SERVICE_DID, [OLDER, NEWER], { ownerSign });
      if (outcome.ok) await finished; else await expect(finished).rejects.toThrow(UNCONFIRMED);
      expect(result.signed).toHaveLength(2);
      await refused(provider, "personal_sign", [hex(revocation(OLDER)), ADDRESS]);
      await refused(provider, "personal_sign", [hex(revocation(NEWER)), ADDRESS]);
      await refused(provider, "eth_requestAccounts", []);
    }
  });

  test("the window closes when the revoke throws", async () => {
    const provider = readOnlyAccountProvider(ADDRESS);
    const signature = { accepts: () => true, sign: async () => "0xowner" };
    await expect(withOwnerSignature({ provider }, signature, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    await refused(provider, "personal_sign", [hex("anything"), ADDRESS]);
  });

  test("a second window is refused while one is open, leaves the first as it was, and none is open once both return", async () => {
    const provider = readOnlyAccountProvider(ADDRESS);
    const client = { provider };
    const signed: string[] = [];
    const windowFor = (id: string) => ({ accepts: (message: string) => message === id, sign: async (message: string) => { signed.push(message); return `0xsigned-${id}`; } });
    let finishA!: () => void;
    const holdA = new Promise<void>(resolve => { finishA = resolve; });
    const a = withOwnerSignature(client, windowFor("a"), async () => { await holdA; return "a done"; });
    await expect(withOwnerSignature(client, windowFor("b"), async () => "b ran")).rejects.toThrow("An owner signature is already open for this session");
    // A's window still answers A's message and not B's.
    expect(await provider.request({ method: "personal_sign", params: [hex("a"), ADDRESS] })).toBe("0xsigned-a");
    await refused(provider, "personal_sign", [hex("b"), ADDRESS]);
    finishA();
    expect(await a).toBe("a done");
    expect(signed).toEqual(["a"]);
    await refused(provider, "personal_sign", [hex("a"), ADDRESS]);
    await refused(provider, "personal_sign", [hex("b"), ADDRESS]);
    await refused(provider, "eth_requestAccounts", []);
    // A window can be opened again afterwards.
    expect(await withOwnerSignature(client, windowFor("c"), async () => provider.request({ method: "personal_sign", params: [hex("c"), ADDRESS] }))).toBe("0xsigned-c");
  });

  test("two revokes overlapping on one session: the second is refused, the first completes, and no window is left open", async () => {
    const { provider, tcw, ownerSign, result } = clientAsking(cid => [revocation(cid)]);
    const first = revokeMcpGrants(tcw, SERVICE_DID, [OLDER], { ownerSign });
    const second = revokeMcpGrants(tcw, SERVICE_DID, [NEWER], { ownerSign });
    await expect(second).rejects.toThrow("already open");
    expect(await first).toBe(1);
    expect(result.signed).toEqual([revocation(OLDER)]);
    await refused(provider, "personal_sign", [hex(revocation(OLDER)), ADDRESS]);
    await refused(provider, "eth_requestAccounts", []);
  });

  test("a client whose wallet is not a restore's read-only one is left as it is", async () => {
    let ran = false;
    await withOwnerSignature({ provider: wallet }, { accepts: () => true, sign: async () => "0xowner" }, async () => { ran = true; });
    expect(ran).toBe(true);
  });
});
