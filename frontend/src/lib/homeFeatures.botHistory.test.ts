import { describe, expect, test } from "bun:test";
import { composeManifestRequest, type Manifest } from "@tinycloud/sdk-core";
import { NodeUserAuthorization } from "@tinycloud/node-sdk";
import { botHistoryKeyPermission } from "@/bots/botHistoryKey";
import { encryptionDecryptGrant, withConnectorDecryptGrants } from "./connectors/encryptionGrant";
import { WEB_APP_MANIFEST } from "./webSignInPrefetch";
import { webSignInGrantWindow } from "./renewalReceipt";
import {
  desktopSignInManifest,
  homeFeatureCoverageEntries,
  homeFeaturesToRequest,
  readHomeFeatures,
  rememberHomeFeature,
  sessionCoversHomeFeature,
  webSignInManifest,
} from "./homeFeatures";

const ADDRESS = "0x00000000000000000000000000000000000000a1";
const CHECKSUMMED = "0x00000000000000000000000000000000000000A1";
const FLAG_KEY = `xyz.tinycloud.tinychat:home-features:${ADDRESS}`;
const KEY_URN = `urn:tinycloud:encryption:did:pkh:eip155:1:${CHECKSUMMED}:default/secrets/scoped/tinychat-bot-history/bot-history`;
const NETWORK = `urn:tinycloud:encryption:did:pkh:eip155:1:${CHECKSUMMED}:default`;
const base = WEB_APP_MANIFEST;
const DAY_MS = 86_400_000;

function memoryStore(initial: Record<string, string> = {}): Pick<Storage, "getItem" | "setItem"> {
  const data = new Map(Object.entries(initial));
  return { getItem: (key) => data.get(key) ?? null, setItem: (key, value) => { data.set(key, value); } };
}

/** The encryption abilities the SDK's sign-in signs for `manifest`. */
function signInEncryption(manifest: Manifest): Record<string, string[]> {
  const authorization = new NodeUserAuthorization({ manifest, includeAccountRegistryPermissions: false, domain: "tinycloud.chat",
    sessionManager: {}, wasmBindings: {} } as unknown as ConstructorParameters<typeof NodeUserAuthorization>[0]);
  const capabilities = (authorization as unknown as { resolveSignInCapabilities(address: string, chainId: number): { rawAbilities?: Record<string, string[]> } })
    .resolveSignInCapabilities(CHECKSUMMED, 1);
  // Action order is not part of the request's meaning, so compare them sorted.
  return Object.fromEntries(Object.entries(capabilities.rawAbilities ?? {}).map(([resource, actions]) => [resource, [...actions].sort()]));
}

describe("the bot-history key in the sign-in request", () => {
  test("the flag adds exactly one entry: the owner's exact key, with key.create and decrypt", () => {
    const manifest = webSignInManifest(base, ["botHistory"], ADDRESS);
    expect(manifest.permissions).toEqual([...base.permissions!, botHistoryKeyPermission(ADDRESS)]);
    expect(manifest.secrets).toEqual({});
    expect(botHistoryKeyPermission(ADDRESS)).toMatchObject({ service: "tinycloud.encryption", path: KEY_URN, skipPrefix: true, actions: ["key.create", "decrypt"] });
    expect(signInEncryption(manifest)).toEqual({ [KEY_URN]: ["tinycloud.encryption/decrypt", "tinycloud.encryption/key.create"] });
  });

  test("without the flag, the request has no bot-history entry", () => {
    for (const flags of [[], ["connectors"]] as const) {
      const resources = composeManifestRequest([webSignInManifest(base, flags, ADDRESS)], { includeAccountRegistryPermissions: false }).resources;
      expect(resources.some((entry) => entry.path === KEY_URN)).toBe(false);
    }
  });

  test("network.create and the whole-network decrypt stay out of a sign-in that only adds the key", () => {
    const abilities = signInEncryption(webSignInManifest(base, ["botHistory"], ADDRESS));
    expect(abilities[NETWORK]).toBeUndefined();
    expect(JSON.stringify(abilities).includes("network.create")).toBe(false);
  });

  test("with Connectors, the key joins the Connectors grants and nothing else changes", () => {
    const manifest = webSignInManifest(base, ["connectors", "botHistory"], ADDRESS);
    expect(manifest).toEqual({ ...withConnectorDecryptGrants(base, ADDRESS), permissions: [...withConnectorDecryptGrants(base, ADDRESS).permissions!, botHistoryKeyPermission(ADDRESS)] });
  });

  test("the desktop sign-in always asks for it, beside the Connectors grants", () => {
    const manifest = desktopSignInManifest(base, ADDRESS);
    const connectors = withConnectorDecryptGrants(base, ADDRESS);
    expect(manifest.permissions).toEqual([...connectors.permissions!, botHistoryKeyPermission(ADDRESS)]);
    expect(desktopSignInManifest(manifest, ADDRESS)).toEqual(manifest);
  });

  test("each renewed window is 7 days whenever the key is asked for", () => {
    expect(webSignInGrantWindow(webSignInManifest(base, [], ADDRESS))).toBe(30 * DAY_MS);
    expect(webSignInGrantWindow(webSignInManifest(base, ["botHistory"], ADDRESS))).toBe(7 * DAY_MS);
    expect(webSignInGrantWindow(webSignInManifest(base, ["connectors", "botHistory"], ADDRESS))).toBe(7 * DAY_MS);
    expect(webSignInGrantWindow(desktopSignInManifest(base, ADDRESS))).toBe(7 * DAY_MS);
  });
});

describe("the flag adds to the request and never grants", () => {
  test("is stored once per lowercased address and read back beside Connectors", () => {
    const store = memoryStore();
    expect(rememberHomeFeature(store, CHECKSUMMED, "botHistory")).toBe(true);
    expect(rememberHomeFeature(store, ADDRESS, "connectors")).toBe(true);
    expect(store.getItem(FLAG_KEY)).toBe('["botHistory","connectors"]');
    expect(readHomeFeatures(store, ADDRESS)).toEqual(["connectors", "botHistory"]);
  });

  test("a flagged device whose session lacks the key is not covered", () => {
    const store = memoryStore({ [FLAG_KEY]: '["botHistory"]' });
    expect(readHomeFeatures(store, ADDRESS)).toEqual(["botHistory"]);
    expect(sessionCoversHomeFeature({ hasPermissions: () => false }, "botHistory", ADDRESS)).toBe(false);
    expect(sessionCoversHomeFeature({}, "botHistory", ADDRESS)).toBe(false);
  });

  test("coverage asks the session for exactly the key, and only for it", () => {
    const asked: unknown[] = [];
    sessionCoversHomeFeature({ hasPermissions: (entries) => { asked.push(entries); return true; } }, "botHistory", ADDRESS);
    expect(asked).toEqual([homeFeatureCoverageEntries("botHistory", ADDRESS)]);
    expect(homeFeatureCoverageEntries("botHistory", ADDRESS)).toEqual([
      expect.objectContaining({ service: "tinycloud.encryption", path: KEY_URN, actions: ["tinycloud.encryption/key.create", "tinycloud.encryption/decrypt"] }),
    ]);
    expect(homeFeatureCoverageEntries("connectors", ADDRESS)).toContainEqual(expect.objectContaining({ path: encryptionDecryptGrant(ADDRESS).path }));
  });

  test("a re-authorise keeps the key once the device is flagged or the session holds it", () => {
    const lacks = { hasPermissions: () => false };
    expect(homeFeaturesToRequest(memoryStore(), lacks, ADDRESS, "connectors")).toEqual(["connectors"]);
    expect(homeFeaturesToRequest(memoryStore({ [FLAG_KEY]: '["botHistory"]' }), lacks, ADDRESS, "connectors")).toEqual(["connectors", "botHistory"]);
    expect(homeFeaturesToRequest(memoryStore(), lacks, ADDRESS, "botHistory")).toEqual(["botHistory"]);
  });
});
