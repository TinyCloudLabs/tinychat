import { describe, expect, test } from "bun:test";
import { composeManifestRequest, resolveManifest, validateManifest } from "@tinycloud/sdk-core";

import { connectorKeyDecryptGrants, encryptionDecryptGrant } from "../connectors/encryptionGrant";
import { homeFeatureCoverageEntries, webSignInManifest } from "../homeFeatures";
import { WEB_APP_MANIFEST } from "../webSignInPrefetch";

const ADDRESS = "0x00000000000000000000000000000000000000A1";
const decrypt = encryptionDecryptGrant(ADDRESS);

describe("calendar-linking vault secret grant", () => {
  test("when enabled, Connectors manifest and coverage include google-calendar-link/REFRESH_TOKEN KV and key decrypt grants", () => {
    const before = JSON.stringify(WEB_APP_MANIFEST);
    const manifest = webSignInManifest(WEB_APP_MANIFEST, ["connectors"], ADDRESS, true);
    expect(JSON.stringify(WEB_APP_MANIFEST)).toBe(before);
    expect(() => resolveManifest(validateManifest(manifest))).not.toThrow();

    const resources = composeManifestRequest([manifest], { includeAccountRegistryPermissions: false }).resources;
    const kvPaths = resources
      .filter((entry) => entry.space === "secrets" && entry.service === "tinycloud.kv")
      .map((entry) => entry.path);
    expect(kvPaths).toContain("vault/secrets/scoped/google-calendar-link/REFRESH_TOKEN");

    const keyPaths = connectorKeyDecryptGrants(ADDRESS, 1, true).map((grant) => grant.path);
    expect(keyPaths).toContain(`${decrypt.path}/secrets/scoped/google-calendar-link/refresh_token`);

    const coverage = homeFeatureCoverageEntries("connectors", ADDRESS, true);
    for (const required of coverage) {
      expect(resources).toContainEqual(expect.objectContaining(required));
    }
    expect(coverage).toContainEqual(expect.objectContaining({
      service: "tinycloud.kv",
      space: "secrets",
      path: "vault/secrets/scoped/google-calendar-link/REFRESH_TOKEN",
    }));
    expect(coverage).toContainEqual(expect.objectContaining({
      service: "tinycloud.encryption",
      path: `${decrypt.path}/secrets/scoped/google-calendar-link/refresh_token`,
    }));
  });

  test("when disabled, Connectors manifest and coverage omit google-calendar-link secret grants", () => {
    const manifest = webSignInManifest(WEB_APP_MANIFEST, ["connectors"], ADDRESS, false);
    const resources = composeManifestRequest([manifest], { includeAccountRegistryPermissions: false }).resources;
    const kvPaths = resources
      .filter((entry) => entry.space === "secrets" && entry.service === "tinycloud.kv")
      .map((entry) => entry.path);
    expect(kvPaths).not.toContain("vault/secrets/scoped/google-calendar-link/REFRESH_TOKEN");

    const coverage = homeFeatureCoverageEntries("connectors", ADDRESS, false);
    expect(coverage.some((entry) => entry.path.includes("google-calendar-link"))).toBe(false);
  });
});
