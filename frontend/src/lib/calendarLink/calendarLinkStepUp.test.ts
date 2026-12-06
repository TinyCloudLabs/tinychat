import { describe, expect, mock, test } from "bun:test";
import { composeManifestRequest, resourceCapabilitiesToSpaceAbilitiesMap } from "@tinycloud/sdk-core";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { initialized, tinycloud } from "@tinycloud/web-sdk-wasm";

import { homeFeatureCoverageEntries, webSignInManifest } from "../homeFeatures";
import { WEB_APP_MANIFEST } from "../webSignInPrefetch";
import { calendarLinkGrantMissing, calendarLinkPermissions, ensureCalendarLinkGrant } from "./calendarLinkStepUp";

const ADDRESS = "0x00000000000000000000000000000000000000A1";
const CALENDAR_PATH = "google-calendar-link";
/** backend/src/routes/delegations.ts MAX_SIWE_BYTES: the transcript delegation carries the sign-in message and is refused above it. */
const MAX_SIWE_BYTES = 16 * 1024;
/** What QA measured on the live 0.23.12 sign-in, which the backend accepted. */
const SIGN_IN_BYTES_0_23_12 = 15_632;
/** What QA measured on the live 0.23.14 sign-in, which carried Calendar linking's entries and was refused. */
const SIGN_IN_BYTES_0_23_14 = 16_591;
/** The model's size of the narrowed sign-in (no applications KV root entry, the voice-note job folder added): 66 bytes over the live 0.23.12 message. */
const SIGN_IN_BYTES_NARROWED = SIGN_IN_BYTES_0_23_12 + 66;
/** The same, with Calendar linking's entries in it: 66 bytes over the live 0.23.14 message, still over the limit. */
const SIGN_IN_BYTES_NARROWED_WITH_LINKING = SIGN_IN_BYTES_0_23_14 + 66;
/**
 * The live message adds a fixed 2,000 bytes (statement, URI, nonce) to the one built here that no entry changes: the
 * model gives 13,632 for the 0.23.12 grant and 14,591 with Calendar linking in it, against the 15,632 and 16,591 measured.
 */
const LIVE_FIXED_BYTES = 2_000;

type Resource = { service: string; space?: string; path: string; actions: string[] };

/**
 * The sign-in's signed message as the SDK builds it: one message for every space, from the SDK's own WASM, over the
 * request the web sign-in sends (account registry included).
 */
function signedMessageBytes(manifest: ReturnType<typeof webSignInManifest>): number {
  const resources = composeManifestRequest([manifest], { includeAccountRegistryPermissions: true }).resources as unknown as Resource[];
  const bySpace = resourceCapabilitiesToSpaceAbilitiesMap(resources as never) as Record<string, Record<string, Record<string, string[]>>>;
  const spaceId = (name: string) => `tinycloud:pkh:eip155:1:${ADDRESS}:${name}`;
  // Encryption entries travel as raw abilities; every other space is an entry of the one message.
  const rawAbilities: Record<string, string[]> = {};
  for (const paths of Object.values(bySpace.encryption ?? {})) Object.assign(rawAbilities, paths);
  const { encryption: _encryption, ...spaces } = bySpace;
  const prepared = tinycloud.prepareSession({
    abilities: spaces.applications,
    spaceAbilities: Object.fromEntries(Object.entries(spaces).map(([name, abilities]) => [spaceId(name), abilities])),
    rawAbilities,
    address: ADDRESS, chainId: 1, domain: "tinycloud.one", spaceId: spaceId("applications"),
    issuedAt: "2026-12-04T00:00:00.000Z", expirationTime: "2026-12-11T00:00:00.000Z",
  });
  return Buffer.byteLength(prepared.siwe) + LIVE_FIXED_BYTES;
}

describe("the sign-in grant leaves Calendar linking's entries to its own step-up", () => {
  test("a default web sign-in carries no Calendar linking entry, keeps the narrowed size and stays inside the backend's limit", async () => {
    await initialized;
    const signIn = webSignInManifest(WEB_APP_MANIFEST, ["connectors"], ADDRESS);
    expect(JSON.stringify(composeManifestRequest([signIn], { includeAccountRegistryPermissions: true }).resources)).not.toContain(CALENDAR_PATH);
    expect(JSON.stringify(signIn)).not.toContain(CALENDAR_PATH);
    expect(homeFeatureCoverageEntries("connectors", ADDRESS).some((entry) => entry.path.includes(CALENDAR_PATH))).toBe(false);

    const bytes = signedMessageBytes(signIn);
    const withLinking = signedMessageBytes(webSignInManifest(WEB_APP_MANIFEST, ["connectors"], ADDRESS, true));
    console.log(`sign-in signed message: ${bytes} bytes (live 0.23.12: ${SIGN_IN_BYTES_0_23_12}); with Calendar linking in the sign-in: ${withLinking} bytes (live 0.23.14: ${SIGN_IN_BYTES_0_23_14}); backend limit ${MAX_SIWE_BYTES}; headroom ${MAX_SIWE_BYTES - bytes}`);
    // The model reproduced both live sizes before the grant was narrowed (the narrowed sizes sit 66 bytes above them), so a number printed here is the number the backend would see.
    expect(bytes).toBe(SIGN_IN_BYTES_NARROWED);
    expect(withLinking).toBe(SIGN_IN_BYTES_NARROWED_WITH_LINKING);
    // The next entry that lands in the sign-in fails here, not at the backend.
    expect(bytes).toBeLessThanOrEqual(SIGN_IN_BYTES_NARROWED);
    expect(bytes).toBeLessThan(MAX_SIWE_BYTES - 600);
  });

  test("the step-up asks for the same two entries the sign-in used to carry, and nothing wider", () => {
    const asked = calendarLinkPermissions(ADDRESS);
    expect(asked.map((entry) => [entry.service, entry.space ?? null])).toEqual([["tinycloud.kv", "secrets"], ["tinycloud.encryption", null]]);
    expect(asked[0]!.path).toBe("vault/secrets/scoped/google-calendar-link/REFRESH_TOKEN");
    expect(asked[1]!.path.endsWith("/secrets/scoped/google-calendar-link/refresh_token")).toBe(true);
    expect(asked[0]!.actions).toEqual(["get", "put", "del"]);
    expect(asked[1]!.actions).toEqual(["decrypt", "key.create"]);
    const inSignIn = composeManifestRequest([webSignInManifest(WEB_APP_MANIFEST, ["connectors"], ADDRESS, true)], { includeAccountRegistryPermissions: true })
      .resources as unknown as Resource[];
    for (const entry of asked) {
      const actions = entry.actions.map((action) => (action.includes("/") ? action : `${entry.service}/${action}`));
      expect(inSignIn).toContainEqual(expect.objectContaining({ service: entry.service, path: expect.stringContaining(entry.path.slice(-30)), actions }));
    }
  });
});

describe("ensureCalendarLinkGrant", () => {
  const tcwWith = (covered: boolean | undefined) => ({
    address: () => ADDRESS,
    ...(covered === undefined ? {} : { hasPermissions: () => covered }),
  }) as unknown as TinyCloudWeb;

  test("asks nothing of a session that holds the grant, or cannot say", async () => {
    const stepUp = mock(async () => true);
    expect(await ensureCalendarLinkGrant(tcwWith(true), stepUp)).toBe(true);
    expect(await ensureCalendarLinkGrant(tcwWith(undefined), stepUp)).toBe(true);
    expect(stepUp).not.toHaveBeenCalled();
    expect(calendarLinkGrantMissing(tcwWith(true))).toBe(false);
    expect(calendarLinkGrantMissing(tcwWith(undefined))).toBe(false);
  });

  test("asks once for a session without it, and reports the owner's answer", async () => {
    const approved = mock(async () => true);
    const tcw = tcwWith(false);
    expect(calendarLinkGrantMissing(tcw)).toBe(true);
    expect(await ensureCalendarLinkGrant(tcw, approved)).toBe(true);
    expect(approved).toHaveBeenCalledTimes(1);
    expect(approved.mock.calls[0]![1]).toEqual(calendarLinkPermissions(ADDRESS));
    expect(await ensureCalendarLinkGrant(tcw, async () => false)).toBe(false);
    expect(await ensureCalendarLinkGrant(tcw, async () => { throw new Error("one_apps_owner_changed"); })).toBe(false);
  });
});
