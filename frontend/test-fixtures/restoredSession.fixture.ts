// Fixture for tests of owner-signed calls on the sessions a user really has, against the real web SDK (its WASM, SIWE
// and session storage). Only the node, the location registry (at the node's address) and the backend are answered by fetch.
//
//  - `restoredSession()` is what a page reload leaves: the saved sign-in, restored with a wallet that cannot sign
//    (readOnlyAccountProvider) and marked as such, as App.tsx restores it.
//  - `signedInSession()` is the session a sign-in made: its wallet signs.
//  - `openkey()` is OpenKey as the page sees it: every connect and every approval screen is counted; the owner's key signs.
//
// Call `useRestoredWorld()` once at the top of a test file; it registers the hooks.
import { afterAll, afterEach, beforeAll, beforeEach, expect } from "bun:test";
import { privateKeyToAccount } from "viem/accounts";
import { createTinyCloudWeb, restoreTinyCloudWebSession, type EIP1193Provider } from "@tinyboilerplate/client";
import { SiweMessage, type TinyCloudWeb } from "@tinycloud/web-sdk";
import type { LocationRecordV2 } from "@tinycloud/sdk-core";
import { installDom } from "@/test/dom";
import { atOrigin } from "@/test/productOrigin";
import { webSignInManifest } from "@/lib/homeFeatures";
import { WEB_APP_MANIFEST } from "@/lib/webSignInPrefetch";
import { markReadOnlySession, readOnlyAccountProvider } from "@/lib/replication/readOnlyAccountProvider";

// Anvil's second default key: a well-known test key, never a real account.
export const ACCOUNT = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
export const ADDRESS = ACCOUNT.address;
export const OTHER_ACCOUNT = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
export const NODE = "http://127.0.0.1:9";
export const CID_A = "bafkr4ihow4ag72ttq3roq3titizi2zqqamlsyjirhpjky4vlwhzjv5iq2e";
export const CID_B = "bafkr4iakuny2b2mw4orkb2wkvrikyqjtn4oecwiwlkkxo6kz7oz2o4azdi";

const config = { autoCreateSpace: false, includeAccountRegistryPermissions: false as const, tinycloudHosts: [NODE], tinycloudRegistryUrl: NODE, newUserHost: NODE };
const manifest = webSignInManifest(WEB_APP_MANIFEST, [], ADDRESS);
/** What a tinycloud node 1.26.32 answers at /.well-known/tinycloud/node-keys: the public identity of a throwaway node. */
export const NODE_PUBLIC = {
  nodeDid: "did:key:z6Mkqp82xwbjGgzPawM83qsggTZc5zbjPkrvju6p87jLRoCg",
  shareInvitationPublicKey: "qP4AV4oGtIsG5RLJkjgtjNmpHPtlmA5IUE1sTft8g4E",
  renewerDid: "did:key:z6MkohkRgPsrN9ueGi1hxogfx2iUSxT3hBqR4DTJgj4PCTs4",
  renewerPublicKey: "iW9na3N2NQBK5d0jbaMYeLEKduD7UEp2dmXIWKudHfc",
  renewerEpoch: 1,
};
const NODE_FEATURES = ["kv", "delegation", "sharing", "sql", "hooks", "hooks-effective-end-v1", "signed-urls", "encryption", "kv-sync-v1", "kv-sync-root", "delegation-issued-query-v1"];

/** What the node has revoked and what it has been told to refuse. */
export const world = { revoked: new Set<string>(), revokeRefused: new Set<string>() };
/** The owner's v2 location record at the registry (none until a test sets one), and every record written to it. */
export const registry: { record: LocationRecordV2 | null; puts: LocationRecordV2[] } = { record: null, puts: [] };
/** Every request the page made, as `METHOD origin path` (`node` for the node, the host otherwise). */
export const requests: string[] = [];
/** How many revocations reached the node. */
export const nodeRevokes = () => requests.filter(line => line.endsWith(" /revoke")).length;
/** Answers a request to any host but the node (the backend); a test sets it. */
export const backend: { answer: (url: URL, init: RequestInit | undefined) => Response | Promise<Response> } = { answer: () => Response.json({}) };

let revokeCid: string | undefined;
const realFetch = globalThis.fetch;

/** The wallet of a sign-in: it signs the SIWE it is shown (OpenKey does, in its own approval screen). */
export const signingWallet = {
  request: async ({ method, params }: { method: string; params?: unknown[] }) => {
    if (method === "eth_accounts" || method === "eth_requestAccounts") return [ADDRESS];
    if (method === "eth_chainId") return "0x1";
    if (method === "personal_sign") {
      const message = String(params![0]);
      return ACCOUNT.signMessage({ message: message.startsWith("0x") ? { raw: message as `0x${string}` } : message });
    }
    throw new Error(`unsupported ${method}`);
  },
  on: () => undefined,
  removeListener: () => undefined,
} as EIP1193Provider;

/** Registers the hooks: a DOM at the product origin for the file, fresh storage, node and backend answered by fetch. */
export function useRestoredWorld(): void {
  let restoreDom: (() => void) | undefined;
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, String(value)); },
    removeItem: (key: string) => { data.delete(key); },
    key: (index: number) => [...data.keys()][index] ?? null,
    get length() { return data.size; },
    clear: () => data.clear(),
  };
  beforeAll(() => {
    restoreDom = installDom({ localStorage: storage as unknown as Storage });
    atOrigin();
    // The SDK keeps the records it has read behind Web Locks, which happy-dom has not: one holder at a time per name.
    const held = new Map<string, Promise<unknown>>();
    Object.defineProperty(navigator, "locks", { configurable: true, value: {
      request: (name: string, ...rest: unknown[]) => {
        const work = rest.at(-1) as (lock: { name: string }) => unknown;
        const turn = (held.get(name) ?? Promise.resolve()).then(() => work({ name }));
        held.set(name, turn.catch(() => undefined));
        return turn;
      },
    } });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : undefined;
      const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
      const method = init?.method ?? request?.method ?? "GET";
      const isNode = url.origin === new URL(NODE).origin;
      requests.push(`${method} ${isNode ? "node" : url.origin} ${url.pathname}`);
      if (!isNode) return backend.answer(url, init);
      if (url.pathname.includes("/v2/locations/") && method === "PUT") {
        const next = JSON.parse(String(init!.body)) as LocationRecordV2;
        // The registry takes a record only at a higher sequence.
        if (registry.record && next.sequence <= registry.record.sequence) return Response.json({ error: "stale record sequence" }, { status: 409 });
        registry.puts.push(next);
        registry.record = next;
        return Response.json({ record: next, status: "updated" });
      }
      if (url.pathname.includes("/v2/locations/") && registry.record) return Response.json({ record: registry.record });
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
  afterAll(() => {
    globalThis.fetch = realFetch;
    restoreDom?.();
  });
  beforeEach(() => {
    data.clear();
    requests.length = 0;
    revokeCid = undefined;
    backend.answer = () => Response.json({});
    world.revoked = new Set();
    world.revokeRefused = new Set();
    registry.record = null;
    registry.puts = [];
  });
  afterEach(() => data.clear());
}

/** Records which grant each revoke call is for, so the node can answer for that grant. */
function trackRevokes<T extends TinyCloudWeb>(tcw: T): T {
  const revoke = tcw.revokeDelegation.bind(tcw);
  tcw.revokeDelegation = ((cid: string) => { revokeCid = cid; return revoke(cid); }) as typeof tcw.revokeDelegation;
  return tcw;
}

/** The app's registry hooks for the client (registryConsent/config.ts); a test that needs them passes them. */
type RegistryHooks = Pick<NonNullable<Parameters<typeof createTinyCloudWeb>[1]>, "registryPublish">;

/** The session a page reload leaves: the saved sign-in, restored with a wallet that cannot sign, as App.tsx restores it. */
export async function restoredSession(hooks: RegistryHooks = {}): Promise<TinyCloudWeb> {
  await createTinyCloudWeb(signingWallet, { ...config, manifest }).signIn();
  const restored = await restoreTinyCloudWebSession(ADDRESS, { ...config, ...hooks, manifest, provider: readOnlyAccountProvider(ADDRESS) });
  expect(restored.status).toBe("restored");
  markReadOnlySession(restored.tcw!);
  return trackRevokes(restored.tcw!);
}

/** The session a sign-in made: its wallet signs. */
export async function signedInSession(hooks: RegistryHooks = {}, wallet: EIP1193Provider = signingWallet): Promise<TinyCloudWeb> {
  const tcw = createTinyCloudWeb(wallet, { ...config, ...hooks, manifest });
  await tcw.signIn();
  return trackRevokes(tcw);
}

/** OpenKey as the page sees it: every connect and every approval screen is counted; `owner`'s key signs. */
export function openkey(owner = ACCOUNT) {
  const seen = { connects: 0, approvals: [] as string[] };
  const connect = async () => {
    seen.connects++;
    return { address: owner.address, openkey: { signMessage: async ({ message }: { message: string }) => { seen.approvals.push(message); return { signature: await owner.signMessage({ message }) }; } } };
  };
  return { seen, connect };
}

/** The message the SDK signs to revoke a grant (signOwnerRevocation), or a variation of it. */
export const revocation = (cid: string, fields: Partial<Exclude<ConstructorParameters<typeof SiweMessage>[0], string>> = {}) => new SiweMessage({
  domain: "tinycloud.chat", address: ADDRESS, uri: `ucan:${cid}`, version: "1", chainId: 1, nonce: "abcdefgh12",
  issuedAt: "2026-12-07T06:00:00.000Z", expirationTime: "2026-12-07T06:10:00.000Z", ...fields,
}).prepareMessage();

/** What the fixture's OpenKey was asked to sign must be exactly this grant's revocation: the URI is `ucan:<cid>`, the owner is `ADDRESS`, chain 1. */
export function expectRevocationFor(message: string, cid: string): void {
  const siwe = new SiweMessage(message);
  expect(siwe.uri).toBe(`ucan:${cid}`);
  expect(siwe.address.toLowerCase()).toBe(ADDRESS.toLowerCase());
  expect(siwe.chainId).toBe(1);
  expect(siwe.statement ?? "").toBe("");
  expect(siwe.resources ?? []).toEqual([]);
}
