import { describe, expect, it } from "bun:test";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { revokeMcpGrants, validGrantCids } from "./agentDelegation.js";

const SERVICE_DID = "did:key:z6MkMcpService";
const GRANT_CID = "bafkr4ihow4ag72ttq3roq3titizi2zqqamlsyjirhpjky4vlwhzjv5iq2e";
const UNCONFIRMED = "Couldn't confirm the disconnect. Try again.";

function tcwWith(options: { revoke?: (cid: string) => unknown; listing?: unknown[] } = {}) {
  const calls = { queried: 0, revoked: [] as string[] };
  const tcw = {
    delegations: {
      query: async () => { calls.queried++; return { ok: true, data: { items: options.listing ?? [] } }; },
    },
    revokeDelegation: async (cid: string) => {
      calls.revoked.push(cid);
      return options.revoke ? options.revoke(cid) : { ok: true, data: { revoked: true, cid } };
    },
  } as unknown as TinyCloudWeb;
  return { tcw, calls };
}

describe("revokeMcpGrants with the grant id the backend returned", () => {
  it("revokes that id with the owner's signature and lists nothing", async () => {
    const { tcw, calls } = tcwWith();
    expect(await revokeMcpGrants(tcw, SERVICE_DID, [GRANT_CID])).toBe(1);
    expect(calls).toEqual({ queried: 0, revoked: [GRANT_CID] });
  });

  it("throws the unchanged text when the revoke is refused", async () => {
    const { tcw, calls } = tcwWith({ revoke: () => ({ ok: false, error: { code: "REVOCATION_FAILED" } }) });
    await expect(revokeMcpGrants(tcw, SERVICE_DID, [GRANT_CID])).rejects.toThrow(UNCONFIRMED);
    expect(calls.queried).toBe(0);
  });

  it("takes today's listing path when no id is available", async () => {
    const { tcw, calls } = tcwWith();
    expect(await revokeMcpGrants(tcw, SERVICE_DID)).toBe(0);
    expect(calls).toEqual({ queried: 1, revoked: [] });
  });

  it("ignores an id of a bad shape and takes the listing path, with the unchanged text when the listing is refused", async () => {
    for (const bad of ["", "not-a-cid", "BAFKR4IHOW4AG72TTQ3ROQ3TITIZI2ZQQAMLSYJIRHPJKY4VLWHZJV5IQ2E", `${GRANT_CID}/../x`, " " + GRANT_CID, "b".repeat(200)]) {
      const { tcw, calls } = tcwWith();
      expect(await revokeMcpGrants(tcw, SERVICE_DID, [bad])).toBe(0);
      expect([bad, calls.revoked]).toEqual([bad, []]);
      expect(calls.queried).toBe(1);
    }
    const refused = {
      delegations: { query: async () => ({ ok: false, error: { code: "AUTH_UNAUTHORIZED" } }) },
      revokeDelegation: async () => ({ ok: true }),
    } as unknown as TinyCloudWeb;
    await expect(revokeMcpGrants(refused, SERVICE_DID, ["not-a-cid"])).rejects.toThrow(UNCONFIRMED);
  });

  it("revokes every returned id, tries the rest when one is refused, and throws the unchanged text", async () => {
    const second = "bafkr4ihx5g4qmnbplsb2gkqqs6sgsha4z7zh4da23xaxub5dhhfc7wppaq";
    const all = tcwWith();
    expect(await revokeMcpGrants(all.tcw, SERVICE_DID, [GRANT_CID, "not-a-cid", second])).toBe(2);
    expect(all.calls).toEqual({ queried: 0, revoked: [second, GRANT_CID] });
    const firstRefused = tcwWith({ revoke: cid => (cid === GRANT_CID ? { ok: false, error: { code: "x" } } : { ok: true }) });
    await expect(revokeMcpGrants(firstRefused.tcw, SERVICE_DID, [GRANT_CID, second])).rejects.toThrow(UNCONFIRMED);
    expect(firstRefused.calls).toEqual({ queried: 0, revoked: [second, GRANT_CID] });
  });

  it("keeps only delegation-id shaped values", () => {
    expect(validGrantCids([GRANT_CID, "bafy", 42, null])).toEqual([GRANT_CID]);
    expect(validGrantCids(undefined)).toBeUndefined();
    expect(validGrantCids(GRANT_CID)).toBeUndefined();
  });
});
