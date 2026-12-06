import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { LEGACY_NETWORK_APPROVAL_MAX_MS, legacyNetworkDecryptRequest } from "../connectors/encryptionGrant";
import { LEGACY_KEYS_APPROVAL_DESCRIPTION } from "../homeStrings";
import { FIREFLIES, GMEET, GRANOLA, OWNER, fakeTcw, withNamedKeyWrites } from "@/test/masterKeyTcw";
import { moveMasterKeyData } from "./move";

let restore: () => void;
beforeEach(() => { restore = withNamedKeyWrites(); });
afterEach(() => restore());

describe("moveMasterKeyData", () => {
  test("one approval moves all three keys, then the headers say nothing is left", async () => {
    const { tcw, log, connect, state } = fakeTcw({ approve: true });
    expect(await moveMasterKeyData(tcw, OWNER, connect)).toBe("moved");
    expect(log.requests).toHaveLength(1);
    expect(log.connects).toBe(1);
    expect(log.reseals).toBe(3);
    expect(Object.values(state)).toEqual(["current", "current", "current"]);
    expect(log.puts).toHaveLength(3);
  });

  test("the approval is the connectors approval as it is: one whole-network decrypt entry with its own words, at most an hour", async () => {
    const { tcw, log, connect } = fakeTcw({ approve: true });
    await moveMasterKeyData(tcw, OWNER, connect);
    expect(log.requests[0].permissions).toEqual(legacyNetworkDecryptRequest(OWNER));
    expect(legacyNetworkDecryptRequest(OWNER)[0].description).toBe(LEGACY_KEYS_APPROVAL_DESCRIPTION);
    expect(log.requests[0].expiryMs).toBeGreaterThan(0);
    expect(log.requests[0].expiryMs).toBeLessThanOrEqual(LEGACY_NETWORK_APPROVAL_MAX_MS);
    expect(LEGACY_NETWORK_APPROVAL_MAX_MS).toBe(3_600_000);
  });

  test("a session that already holds the grant moves without asking", async () => {
    const { tcw, log, connect } = fakeTcw({ holdsGrant: true });
    expect(await moveMasterKeyData(tcw, OWNER, connect)).toBe("moved");
    expect(log.requests).toEqual([]);
    expect(log.connects).toBe(0);
    expect(log.reseals).toBe(3);
  });

  test("a decline touches nothing", async () => {
    const { tcw, log, connect, state } = fakeTcw({ approve: false });
    expect(await moveMasterKeyData(tcw, OWNER, connect)).toBe("declined");
    expect(log.reseals).toBe(0);
    expect(log.puts).toEqual([]);
    expect(Object.values(state)).toEqual(["legacy", "legacy", "legacy"]);
  });

  test("nothing on the whole network: no approval, no move", async () => {
    const { tcw, log, connect } = fakeTcw({ states: { [FIREFLIES]: "current", [GRANOLA]: "absent", [GMEET]: "current" } });
    expect(await moveMasterKeyData(tcw, OWNER, connect)).toBe("nothing");
    expect(log.requests).toEqual([]);
    expect(log.connects).toBe(0);
  });

  test("a key that cannot be probed is a failure before any approval", async () => {
    const { tcw, log, connect } = fakeTcw({ states: { [GRANOLA]: "boom", [FIREFLIES]: "current", [GMEET]: "current" } });
    expect(await moveMasterKeyData(tcw, OWNER, connect)).toBe("failed");
    expect(log.requests).toEqual([]);
  });

  test("one key that fails is reported as partial, and a second try moves only the rest with no new approval", async () => {
    const failMove = [GRANOLA];
    const { tcw, log, connect, state } = fakeTcw({ approve: true, failMove });
    expect(await moveMasterKeyData(tcw, OWNER, connect)).toBe("partial");
    expect(state[GRANOLA]).toBe("legacy");
    expect(state[FIREFLIES]).toBe("current");
    expect(log.reseals).toBe(3);
    failMove.length = 0;
    expect(await moveMasterKeyData(tcw, OWNER, connect)).toBe("moved");
    expect(log.reseals).toBe(4);
    expect(log.requests).toHaveLength(1);
  });

  test("every key failing is a failure, not partial", async () => {
    const { tcw, connect } = fakeTcw({ approve: true, failMove: [FIREFLIES, GRANOLA, GMEET] });
    expect(await moveMasterKeyData(tcw, OWNER, connect)).toBe("failed");
  });

  test("OpenKey answering for another account touches nothing", async () => {
    const { tcw, log, state } = fakeTcw({ approve: true });
    const other = async () => ({ address: "0x00000000000000000000000000000000000000b2", openkey: { signMessage: async () => ({ signature: "0x" }) } }) as never;
    expect(await moveMasterKeyData(tcw, OWNER, other)).toBe("wrong-account");
    expect(log.requests).toEqual([]);
    expect(log.reseals).toBe(0);
    expect(Object.values(state)).toEqual(["legacy", "legacy", "legacy"]);
  });
});
