import { afterEach, beforeEach, expect, test } from "bun:test";
import { composeManifestRequest } from "@tinycloud/web-sdk";
import { NodeUserAuthorization } from "@tinycloud/node-sdk";
import { botHistoryOwnerPermissions } from "../bots/historyAuthorization";
import { encryptionDecryptGrant } from "./connectors/encryptionGrant";
import { webSignInManifest } from "./homeFeatures";
import { WEB_APP_MANIFEST } from "./webSignInPrefetch";

// The sign-in grant production web asks for, as the SDK itself derives it from the manifest. TC-4601 split-secrets
// policy: no secrets-space entry and no encryption key at all, only network.create on the default network. The connector
// keys (connectorSecrets.ts) and Bot History's key (historyAuthorization.ts) are asked for on use.

const BUILD_FLAG = "VITE_CONNECTOR_NAMED_KEY_WRITES";
const buildEnv = import.meta.env as Record<string, unknown>;
const realFlag = buildEnv[BUILD_FLAG];
const ADDRESS = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
beforeEach(() => { buildEnv[BUILD_FLAG] = "true"; });
afterEach(() => { if (realFlag === undefined) delete buildEnv[BUILD_FLAG]; else buildEnv[BUILD_FLAG] = realFlag; });

test("web sign-in asks network.create and exact Bot History key on the encryption network, and nothing on the secrets space", () => {
  for (const flags of [[], ["connectors"]] as const) {
    const manifest = webSignInManifest(WEB_APP_MANIFEST, flags, ADDRESS);
    const network = encryptionDecryptGrant(ADDRESS).path;
    const botHistoryPath = botHistoryOwnerPermissions(ADDRESS)[0]!.path;
    const resources = composeManifestRequest([manifest], { includeAccountRegistryPermissions: false }).resources;
    expect(resources.filter((entry) => entry.service === "tinycloud.encryption").map((entry) => entry.path)).toEqual([network, botHistoryPath]);
    expect(resources.filter((entry) => entry.space === "secrets")).toEqual([]);
    const authorization = new NodeUserAuthorization({
      manifest, includeAccountRegistryPermissions: false, domain: "tinycloud.chat", sessionManager: {}, wasmBindings: {},
    } as unknown as ConstructorParameters<typeof NodeUserAuthorization>[0]);
    const capabilities = (authorization as unknown as { resolveSignInCapabilities(address: string, chainId: number): { rawAbilities?: Record<string, string[]> } })
      .resolveSignInCapabilities(ADDRESS, 1);
    expect(capabilities.rawAbilities).toEqual({
      [network]: ["tinycloud.encryption/network.create"],
      [botHistoryPath]: ["tinycloud.encryption/key.create", "tinycloud.encryption/decrypt"],
    });
  }
});
