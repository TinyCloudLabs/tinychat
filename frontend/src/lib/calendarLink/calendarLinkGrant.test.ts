import { describe, expect, test } from "bun:test";
import { composeManifestRequest } from "@tinycloud/sdk-core";

import { calendarLinkDecryptGrants, connectorKeyDecryptGrants, encryptionDecryptGrant } from "../connectors/encryptionGrant";
import { homeFeatureCoverageEntries, webSignInManifest } from "../homeFeatures";
import { WEB_APP_MANIFEST } from "../webSignInPrefetch";

const ADDRESS = "0x00000000000000000000000000000000000000A1";
const decrypt = encryptionDecryptGrant(ADDRESS);

describe("calendar-linking vault secret grant", () => {
  test("its exact key is the calendar link's alone, on the owner's network", () => {
    const keyPaths = connectorKeyDecryptGrants(ADDRESS, 1, true).map((grant) => grant.path);
    expect(keyPaths).toContain(`${decrypt.path}/secrets/scoped/google-calendar-link/refresh_token`);
    expect(calendarLinkDecryptGrants(ADDRESS).map((grant) => grant.path)).toEqual([`${decrypt.path}/secrets/scoped/google-calendar-link/refresh_token`]);
  });

  test("no sign-in and no Connectors coverage carries it (TC-4601: it is asked for by its own step-up)", () => {
    for (const flags of [[], ["connectors"]] as const) {
      const resources = composeManifestRequest([webSignInManifest(WEB_APP_MANIFEST, flags, ADDRESS)], { includeAccountRegistryPermissions: false }).resources;
      expect(resources.some((entry) => entry.path.includes("google-calendar-link"))).toBe(false);
    }
    expect(homeFeatureCoverageEntries("connectors", ADDRESS).some((entry) => entry.path.includes("google-calendar-link"))).toBe(false);
  });
});
