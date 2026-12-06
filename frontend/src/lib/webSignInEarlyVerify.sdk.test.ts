// The early bearer is installed only when the final session's posted bytes equal the bytes verified early. The real web
// SDK (createAndSignIn through the renewal-wrapped OpenKey client) decides what its final session carries, so this
// signs in against a faithful fake OpenKey approval and checks the session App posts against what the wrapper recorded.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createAndSignIn, type EIP1193Provider } from "@tinyboilerplate/client";
import { extractRecapAttenuations, parseCanonicalRecapResource } from "@tinycloud/sdk-core";
import { Window } from "happy-dom";
import { privateKeyToAccount } from "viem/accounts";
import { installDom } from "@/test/dom";
import { atOrigin } from "@/test/productOrigin";
import { webSignInManifest } from "./homeFeatures";
import { webSignInRenewal } from "./renewalReceipt";
import { createEarlyVerify, EARLY_VERIFY_AFTER_MS } from "./webSignInEarlyVerify";
import { WEB_APP_MANIFEST } from "./webSignInPrefetch";

// Anvil's third default key: a well-known test key, never a real account.
const account = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const HOST = "http://127.0.0.1:9";
const HOUR_MS = 3_600_000;

let restoreDom: () => void;
let node: { mockRestore(): void };
beforeEach(() => {
  restoreDom = installDom({ localStorage: new Window().localStorage });
  atOrigin();
  node = spyOn(globalThis, "fetch").mockImplementation((async (url: RequestInfo | URL) => {
    const path = new URL(String(url)).pathname;
    if (path.startsWith("/v2/locations/") || path.startsWith("/v1/locations/")) {
      return Response.json({ error: "location record not found" }, { status: 404 });
    }
    return Response.json(path === "/info" ? {
      protocol: 1, version: "test", features: ["kv", "delegation", "sql", "hooks", "encryption", "encryption-named-keys-v1"],
      nodeId: "did:key:z6MkvSbonMn1Xgewrb4EsbjTmvMT8T9Y3PTb5PcnQcQUbzjc",
    } : {});
  }) as typeof fetch);
});
afterEach(() => {
  node.mockRestore();
  restoreDom();
});

const wallet = {
  request: async ({ method }: { method: string }) => {
    if (method === "eth_accounts" || method === "eth_requestAccounts") return [account.address];
    if (method === "eth_chainId") return "0x1";
    throw new Error(`Unexpected wallet request: ${method}`);
  },
} as EIP1193Provider;

/** What OpenKey returns for an approved draft: the draft as signed, or with the owner's shorter expiry. */
async function approve(siwe: string, how: { shorterExpiry: boolean; lowercaseAddress: boolean }) {
  const signedMessage = how.shorterExpiry
    ? siwe.replace(/^Expiration Time: (.+)$/m, (_line, at: string) => `Expiration Time: ${new Date(Date.parse(at) - HOUR_MS).toISOString()}`)
    : siwe;
  if (how.shorterExpiry) expect(signedMessage).not.toBe(siwe);
  const permissions = Object.entries(extractRecapAttenuations(signedMessage)).flatMap(([resource, grants]) => {
    const { space, path } = parseCanonicalRecapResource(resource);
    const byService = Map.groupBy(Object.keys(grants), (action) => action.split("/")[0]);
    return [...byService].map(([service, actions]) => ({ service, space, path, actions }));
  });
  const selectedActionKeys = permissions.flatMap(({ service, space, path, actions }) =>
    actions.map((action) => [service, space, path, action].join("\0")));
  return {
    protocolVersion: 1,
    address: how.lowercaseAddress ? account.address.toLowerCase() : account.address,
    signedMessage,
    signature: await account.signMessage({ message: signedMessage }),
    permissions,
    selectedActionKeys,
  };
}

describe("the real SDK's final session against the signed result the wrapper records", () => {
  test.each([
    ["the draft as signed", { shorterExpiry: false, lowercaseAddress: false }],
    ["an expiry the owner shortened", { shorterExpiry: true, lowercaseAddress: false }],
    ["an address in lower case", { shorterExpiry: false, lowercaseAddress: true }],
  ])("%s: the session App posts is the signed result, and the early bearer is the one installed", async (_name, how) => {
    const manifest = webSignInManifest(WEB_APP_MANIFEST, [], account.address);
    const verifies: { message: string; signature: string }[] = [];
    const timers: (() => void)[] = [];
    const early = createEarlyVerify({
      now: () => 0,
      schedule: (run) => { timers.push(run); return () => {}; },
      verify: async (message, signature) => {
        verifies.push({ message, signature });
        return { token: "early-bearer", expiresIn: 3600 };
      },
    }, -EARLY_VERIFY_AFTER_MS);
    const approved: { address: string; signedMessage: string; signature: string }[] = [];
    const openkey = {
      authorizeTinyCloud: async (request: { siwe: string }) => {
        const result = await approve(request.siwe, how);
        approved.push(result);
        return result;
      },
    };
    const { config } = webSignInRenewal(openkey as never, manifest, early.observe);
    const { tcw, session } = await createAndSignIn(wallet, {
      address: account.address,
      nonce: "lateNonce1234",
      autoCreateSpace: false,
      includeAccountRegistryPermissions: false,
      tinycloudHosts: [HOST],
      tinycloudRegistryUrl: HOST,
      newUserHost: HOST,
      manifest,
      ...config,
    });
    try {
      expect(approved).toHaveLength(1);
      expect(session.siwe).toBe(approved[0].signedMessage);
      expect(session.signature).toBe(approved[0].signature);
      expect(session.address.toLowerCase()).toBe(approved[0].address.toLowerCase());

      // The timed verify runs after OpenKey signed; the final session then takes its bearer, and App posts nothing more.
      for (const run of timers) run();
      expect(verifies).toEqual([{ message: session.siwe, signature: session.signature }]);
      let posted = 0;
      const verified = await early.settle(session, async () => { posted++; return { token: "second-post", expiresIn: 3600 }; });
      expect(verified).toEqual({ token: "early-bearer", expiresIn: 3600 });
      expect(posted).toBe(0);
    } finally {
      tcw.cleanup();
    }
  }, 30_000);
});
