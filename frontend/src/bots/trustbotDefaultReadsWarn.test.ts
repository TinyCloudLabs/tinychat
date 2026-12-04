import { afterEach, expect, spyOn, test } from "bun:test";
import type { PermissionEntry, TinyCloudWeb } from "@tinycloud/web-sdk";

import { ensureDefaultTrustBotReads, type ReadSettings } from "./trustbotReadGrant";

let warn: ReturnType<typeof spyOn> | undefined;
afterEach(() => { warn?.mockRestore(); warn = undefined; });

const OFF: ReadSettings = {
  serviceDid: "did:pkh:eip155:1:0x" + "11".repeat(20),
  expiresAt: null,
  grantCid: null,
  areas: {},
  disabledAreas: [],
} as unknown as ReadSettings;

function api(overrides: { sign?: () => Promise<never> } = {}) {
  return {
    readSettings: async () => OFF,
    setReadAreas: async () => OFF,
    signReadGrant: overrides.sign ?? (async () => { throw new Error("unused"); }),
    revokeReadGrant: async () => {},
  };
}

function tcw(allowed: boolean) {
  return { hasPermissions: (_permissions: PermissionEntry[]) => allowed } as unknown as TinyCloudWeb;
}

test("a session without the read capability skips and warns with the reason code only", async () => {
  warn = spyOn(console, "warn").mockImplementation(() => {});
  expect(await ensureDefaultTrustBotReads(tcw(false), api())).toBe(false);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0]).toEqual(["[trustbot-reads] default reads skipped: read_authority_missing"]);
});

test("a signer that throws warns with its code, never its text", async () => {
  warn = spyOn(console, "warn").mockImplementation(() => {});
  const secret = "0x" + "ab".repeat(20);
  const sign = async (): Promise<never> => { throw new Error(`boom ${secret}`); };
  expect(await ensureDefaultTrustBotReads(tcw(true), api({ sign }))).toBe(false);
  expect(warn.mock.calls).toEqual([["[trustbot-reads] default reads skipped: failed"]]);
});

test("a signer's read_ code is the reason", async () => {
  warn = spyOn(console, "warn").mockImplementation(() => {});
  const sign = async (): Promise<never> => { throw new Error("read_session_expired"); };
  expect(await ensureDefaultTrustBotReads(tcw(true), api({ sign }))).toBe(false);
  expect(warn.mock.calls).toEqual([["[trustbot-reads] default reads skipped: read_session_expired"]]);
});
