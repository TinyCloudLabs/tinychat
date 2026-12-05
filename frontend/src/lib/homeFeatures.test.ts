import { describe, expect, test } from "bun:test";
import { composeManifestRequest, resolveManifest, validateManifest, type Manifest } from "@tinycloud/sdk-core";
import { NodeUserAuthorization } from "@tinycloud/node-sdk";
import { botHistoryOwnerPermissions } from "../bots/historyAuthorization";
import { connectorKeyDecryptGrants, connectorNetworkSetupPermission, encryptionDecryptGrant } from "./connectors/encryptionGrant";
import { WEB_APP_MANIFEST } from "./webSignInPrefetch";
import {
  baseSignInManifest,
  homeFeatureCoverageEntries,
  homeFeaturesToRequest,
  readHomeFeatures,
  rememberHomeFeature,
  sessionCoversHomeFeature,
  webRestoreManifest,
  webSignInManifest,
} from "./homeFeatures";

const ADDRESS = "0x00000000000000000000000000000000000000A1";
const FLAG_KEY = "xyz.tinycloud.tinychat:home-features:0x00000000000000000000000000000000000000a1";
const base = WEB_APP_MANIFEST;
const decrypt = encryptionDecryptGrant(ADDRESS);

function memoryStore(initial: Record<string, string> = {}): Pick<Storage, "getItem" | "setItem"> & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return { data, getItem: (key) => data.get(key) ?? null, setItem: (key, value) => { data.set(key, value); } };
}

/** The encryption abilities the SDK's sign-in builds from the grant: its raw abilities, where it adds network.create
 * to any decrypt on the owner's own network. */
const signInRawAbilities = (manifest: Manifest) => {
  const authorization = new NodeUserAuthorization({ manifest, includeAccountRegistryPermissions: false, domain: "tinycloud.chat",
    sessionManager: {}, wasmBindings: {} } as unknown as ConstructorParameters<typeof NodeUserAuthorization>[0]);
  const capabilities = (authorization as unknown as { resolveSignInCapabilities(address: string, chainId: number): {
    rawAbilities?: Record<string, string[]>; abilities: Record<string, string[]>; spaceAbilities: Record<string, Record<string, string[]>> } })
    .resolveSignInCapabilities(ADDRESS, 1);
  expect(JSON.stringify([capabilities.abilities, capabilities.spaceAbilities]).includes("tinycloud.encryption")).toBe(false);
  return capabilities.rawAbilities ?? {};
};

describe("webSignInManifest", () => {
  const expectedRawAbilities = {
    [decrypt.path]: ["tinycloud.encryption/network.create"],
    [`${decrypt.path}/secrets/fireflies_api_key`]: ["tinycloud.encryption/decrypt", "tinycloud.encryption/key.create"],
    [`${decrypt.path}/secrets/granola_api_key`]: ["tinycloud.encryption/decrypt", "tinycloud.encryption/key.create"],
    [`${decrypt.path}/secrets/scoped/google-meet/refresh_token`]: ["tinycloud.encryption/decrypt", "tinycloud.encryption/key.create"],
    [botHistoryOwnerPermissions(ADDRESS)[0]!.path]: ["tinycloud.encryption/key.create", "tinycloud.encryption/decrypt"],
  };

  test("a fresh sign-in includes Connectors exact keys, Bot History key, network.create, and Canvas SQL with zero whole-network decrypt", () => {
    const manifest = webSignInManifest(base, [], ADDRESS);
    expect(manifest).toEqual(baseSignInManifest(base, ADDRESS));
    expect(manifest.permissions).toEqual([
      ...base.permissions!,
      ...connectorKeyDecryptGrants(ADDRESS),
      ...botHistoryOwnerPermissions(ADDRESS),
      connectorNetworkSetupPermission(ADDRESS),
    ]);
    const resources = composeManifestRequest([manifest], { includeAccountRegistryPermissions: false }).resources;
    expect(resources.filter((entry) => entry.space === "secrets" && entry.service === "tinycloud.kv").map((entry) => entry.path).sort()).toEqual([
      "vault/secrets/FIREFLIES_API_KEY", "vault/secrets/GRANOLA_API_KEY", "vault/secrets/scoped/google-meet/REFRESH_TOKEN",
    ]);
    expect(resources).toContainEqual(expect.objectContaining({ space: "applications", service: "tinycloud.sql", path: "xyz.tinycloud.tinychat/canvas" }));
    expect(signInRawAbilities(manifest)).toEqual(expectedRawAbilities);
    expect(signInRawAbilities(manifest)[decrypt.path]).toEqual(["tinycloud.encryption/network.create"]);
  });

  test("webRestoreManifest keeps the minimal pre-rollout base without secrets or encryption so older sessions still restore", () => {
    const restore = webRestoreManifest(base);
    expect(restore).toEqual({ ...base, secrets: {} });
    expect(restore.permissions!.filter((entry) => entry.service === "tinycloud.encryption")).toEqual([]);
    expect(signInRawAbilities(restore)).toEqual({});
  });

  test("Connectors flagged produces the same consolidated single sign-in manifest", () => {
    const manifest = webSignInManifest(base, ["connectors"], ADDRESS);
    expect(manifest).toEqual(webSignInManifest(base, [], ADDRESS));
    expect(signInRawAbilities(manifest)).toEqual(expectedRawAbilities);
  });

  test("the composed grant is a valid manifest and leaves the base untouched", () => {
    const before = JSON.stringify(base);
    for (const flags of [[], ["connectors"]] as const) {
      expect(() => resolveManifest(validateManifest(webSignInManifest(base, flags, ADDRESS)))).not.toThrow();
    }
    expect(JSON.stringify(base)).toBe(before);
  });
});

describe("the per-device feature flag", () => {
  test("is read per lowercased address, and a bad value means nothing flagged", () => {
    expect(readHomeFeatures(memoryStore({ [FLAG_KEY]: '["connectors"]' }), ADDRESS)).toEqual(["connectors"]);
    expect(readHomeFeatures(memoryStore({ [FLAG_KEY]: '["connectors"]' }), "0x00000000000000000000000000000000000000b2")).toEqual([]);
    for (const bad of ["{not json", '"connectors"', '{"connectors":true}', "null"]) {
      expect(readHomeFeatures(memoryStore({ [FLAG_KEY]: bad }), ADDRESS)).toEqual([]);
    }
    expect(readHomeFeatures(memoryStore({ [FLAG_KEY]: '["canvas",7,"connectors"]' }), ADDRESS)).toEqual(["connectors"]);
    expect(readHomeFeatures(null, ADDRESS)).toEqual([]);
  });

  test("a legacy \"recording\" flag is ignored", () => {
    expect(readHomeFeatures(memoryStore({ [FLAG_KEY]: '["recording"]' }), ADDRESS)).toEqual([]);
    expect(readHomeFeatures(memoryStore({ [FLAG_KEY]: '["recording","connectors"]' }), ADDRESS)).toEqual(["connectors"]);
  });

  test("bad flag JSON still composes the consolidated web sign-in grant", () => {
    expect(webSignInManifest(base, readHomeFeatures(memoryStore({ [FLAG_KEY]: "{oops" }), ADDRESS), ADDRESS)).toEqual(baseSignInManifest(base, ADDRESS));
  });

  test("remembering adds a feature name once and says it is stored", () => {
    const store = memoryStore();
    expect(rememberHomeFeature(store, ADDRESS, "connectors")).toBe(true);
    expect(rememberHomeFeature(store, ADDRESS, "connectors")).toBe(true);
    expect(JSON.parse(store.data.get(FLAG_KEY)!)).toEqual(["connectors"]);
  });

  test("a store that refuses the write is not an error, and says nothing was stored", () => {
    const store = { getItem: () => null, setItem: () => { throw new Error("quota"); } };
    expect(rememberHomeFeature(store, ADDRESS, "connectors")).toBe(false);
    expect(rememberHomeFeature(null, ADDRESS, "connectors")).toBe(false);
  });
});

describe("whether the session covers Connectors", () => {
  test("a fresh sign-in signs everything Connectors asks for; an older pre-rollout restore manifest misses the secrets and decrypt", () => {
    const resources = (manifest: Manifest) => composeManifestRequest([manifest], { includeAccountRegistryPermissions: false }).resources;
    const asked = homeFeatureCoverageEntries("connectors", ADDRESS);
    const signed = resources(webSignInManifest(base, [], ADDRESS));
    for (const resource of asked) expect(signed).toContainEqual(expect.objectContaining(resource));
    const legacy = resources(webRestoreManifest(base));
    const missing = asked.filter((resource) => !legacy.some((entry) => entry.service === resource.service && entry.space === resource.space && entry.path === resource.path));
    expect(missing.some((resource) => resource.service === "tinycloud.encryption")).toBe(true);
    expect(missing.filter((resource) => resource.space === "secrets" && resource.service === "tinycloud.kv").map((resource) => resource.path).sort()).toEqual([
      "vault/secrets/FIREFLIES_API_KEY", "vault/secrets/GRANOLA_API_KEY", "vault/secrets/scoped/google-meet/REFRESH_TOKEN",
    ]);
    expect(asked.filter((resource) => resource.path === decrypt.path)).toEqual([]);
    expect(asked).toContainEqual(expect.objectContaining({ service: "tinycloud.encryption", path: `${decrypt.path}/secrets/fireflies_api_key`, actions: ["tinycloud.encryption/decrypt", "tinycloud.encryption/key.create"] }));
    expect(asked).toContainEqual(expect.objectContaining({ space: "applications", path: "xyz.tinycloud.tinychat/connectors" }));
  });

  test("covered exactly when the session says so; a session that cannot say, or throws, does not cover it", () => {
    expect(sessionCoversHomeFeature({ hasPermissions: () => true }, "connectors", ADDRESS)).toBe(true);
    expect(sessionCoversHomeFeature({ hasPermissions: () => false }, "connectors", ADDRESS)).toBe(false);
    expect(sessionCoversHomeFeature({}, "connectors", ADDRESS)).toBe(false);
    expect(sessionCoversHomeFeature({ hasPermissions: () => { throw new Error("no session"); } }, "connectors", ADDRESS)).toBe(false);
  });
});

describe("what a re-authorise asks for", () => {
  test("Connectors, whether or not it was flagged or covered", () => {
    expect(homeFeaturesToRequest(memoryStore(), {}, ADDRESS, "connectors")).toEqual(["connectors"]);
    expect(homeFeaturesToRequest(memoryStore({ [FLAG_KEY]: '["connectors"]' }), { hasPermissions: () => true }, ADDRESS, "connectors")).toEqual(["connectors"]);
  });
});
