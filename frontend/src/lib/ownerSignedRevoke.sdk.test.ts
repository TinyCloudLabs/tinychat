// The owner-signed revoke on the sessions a user really has: a page reload restores the session with a wallet that cannot
// sign (readOnlyAccountProvider), and the SDK asks that wallet for the owner's signature of each revocation. Real web SDK;
// only the node is answered by fetch. Fixture: test-fixtures/restoredSession.fixture.ts.
import { describe, expect, test } from "bun:test";
import type { EIP1193Provider } from "@tinyboilerplate/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { revokeDelegationAsOwner } from "@/apps/stepUp";
import { readOnlyAccountProvider } from "@/lib/replication/readOnlyAccountProvider";
import { revokeWithOwnerSignature } from "./ownerSignedRevoke";
import {
  ADDRESS, CID_A, CID_B, OTHER_ACCOUNT, expectRevocationFor, nodeRevokes, openkey, restoredSession, revocation, signedInSession,
  useRestoredWorld, world,
} from "../../test-fixtures/restoredSession.fixture";

useRestoredWorld();

const hex = (text: string) => `0x${Buffer.from(text).toString("hex")}`;
const closed = (tcw: TinyCloudWeb) => {
  const provider = (tcw as unknown as { provider: EIP1193Provider }).provider;
  return Promise.all([
    expect(provider.request({ method: "personal_sign", params: [hex(revocation(CID_A)), ADDRESS] })).rejects.toMatchObject({ code: 4200 }),
    expect(provider.request({ method: "eth_requestAccounts", params: [] })).rejects.toMatchObject({ code: 4200 }),
  ]);
};

describe("revokeDelegationAsOwner on a restored session", () => {
  test("revokes at the node with one OpenKey connect and one approval, of exactly this grant's revocation", async () => {
    const tcw = await restoredSession();
    const { seen, connect } = openkey();
    const result = await revokeDelegationAsOwner(tcw, CID_A, connect as never);
    expect(result.ok).toBe(true);
    expect(nodeRevokes()).toBe(1);
    expect(world.revoked.has(CID_A)).toBe(true);
    expect(seen.connects).toBe(1);
    expect(seen.approvals).toHaveLength(1);
    expectRevocationFor(seen.approvals[0]!, CID_A);
    await closed(tcw);
  });

  test("two grants one after another are two approvals, each of its own grant's revocation", async () => {
    const tcw = await restoredSession();
    const { seen, connect } = openkey();
    expect((await revokeDelegationAsOwner(tcw, CID_A, connect as never)).ok).toBe(true);
    expect((await revokeDelegationAsOwner(tcw, CID_B, connect as never)).ok).toBe(true);
    expect(seen.approvals).toHaveLength(2);
    expectRevocationFor(seen.approvals[0]!, CID_A);
    expectRevocationFor(seen.approvals[1]!, CID_B);
    expect(nodeRevokes()).toBe(2);
  });

  test("a key of another owner is refused ahead of anything being signed, and nothing reaches the node", async () => {
    const tcw = await restoredSession();
    const { seen, connect } = openkey(OTHER_ACCOUNT);
    const outcome = await revokeDelegationAsOwner(tcw, CID_A, connect as never).then(result => result.ok, () => false);
    expect(outcome).toBe(false);
    expect(seen.approvals).toEqual([]);
    expect(nodeRevokes()).toBe(0);
    await closed(tcw);
  });

  test("the node refusing the revocation is a failed result, and the window is closed", async () => {
    const tcw = await restoredSession();
    world.revokeRefused.add(CID_A);
    const { seen, connect } = openkey();
    expect((await revokeDelegationAsOwner(tcw, CID_A, connect as never)).ok).toBe(false);
    expect(seen.approvals).toHaveLength(1);
    await closed(tcw);
  });

  test("an owner who declines the approval fails the revoke, nothing reaches the node, and the window is closed", async () => {
    const tcw = await restoredSession();
    const connect = async () => ({ address: ADDRESS, openkey: { signMessage: async () => { throw Object.assign(new Error("declined"), { code: "USER_CANCELLED" }); } } });
    const outcome = await revokeDelegationAsOwner(tcw, CID_A, connect as never).then(result => result.ok, () => false);
    expect(outcome).toBe(false);
    expect(nodeRevokes()).toBe(0);
    await closed(tcw);
  });

  test("a second revoke while one is open is refused, the first completes with one approval, and no window is left open", async () => {
    const tcw = await restoredSession();
    const { seen, connect } = openkey();
    const first = revokeDelegationAsOwner(tcw, CID_A, connect as never);
    const second = revokeDelegationAsOwner(tcw, CID_B, connect as never);
    await expect(second).rejects.toThrow("An owner signature is already open for this session");
    expect((await first).ok).toBe(true);
    expect(seen.approvals).toHaveLength(1);
    expectRevocationFor(seen.approvals[0]!, CID_A);
    expect(world.revoked.has(CID_B)).toBe(false);
    await closed(tcw);
  });
});

describe("revokeDelegationAsOwner on a session whose wallet signs", () => {
  test("revokes with its own wallet and asks OpenKey for nothing", async () => {
    const tcw = await signedInSession();
    const { seen, connect } = openkey();
    expect((await revokeDelegationAsOwner(tcw, CID_A, connect as never)).ok).toBe(true);
    expect(nodeRevokes()).toBe(1);
    expect(seen.connects).toBe(0);
    expect(seen.approvals).toEqual([]);
  });
});

describe("the message a restored session's wallet signs for a revoke", () => {
  /** A client whose revoke asks the wallet for each of `asks` (as a SDK or a page script might), and records what was signed. */
  function clientAsking(asks: (cid: string) => string[], session: () => { address: string; chainId: number } | undefined = () => ({ address: ADDRESS, chainId: 1 })) {
    const provider = readOnlyAccountProvider(ADDRESS);
    const answers: string[] = [];
    const signed: string[] = [];
    const tcw = {
      provider,
      session,
      revokeDelegation: async (cid: string) => {
        for (const message of asks(cid)) {
          try { answers.push(String(await provider.request({ method: "personal_sign", params: [hex(message), ADDRESS] }))); }
          catch (error) { answers.push(`refused ${(error as { code?: number }).code}`); }
        }
        return { ok: true };
      },
    };
    const ownerSign = async (message: string) => { signed.push(message); return "0xowner"; };
    return { tcw, ownerSign, answers, signed };
  }

  test("only the revocation of this cid, for the session's owner, on chain 1, is signed", async () => {
    const { tcw, ownerSign, answers, signed } = clientAsking(cid => [
      revocation(cid),
      revocation(CID_B),
      revocation(cid, { address: OTHER_ACCOUNT.address }),
      revocation(cid, { chainId: 137 }),
      revocation(`${cid}extra`),
      revocation(cid, { statement: "Approve" }),
      revocation(cid, { resources: ["tinycloud:pkh:eip155:1:0x1:applications/kv/#/*"] }),
      revocation(cid, { uri: "did:key:z6MkOther", statement: `URI: ucan:${cid}` }),
    ]);
    await revokeWithOwnerSignature(tcw, CID_A, ownerSign);
    expect(answers).toEqual(["0xowner", ...Array.from({ length: 7 }, () => "refused 4200")]);
    expect(signed).toEqual([revocation(CID_A)]);
  });

  test("with no session to name the owner nothing is signed", async () => {
    const { tcw, ownerSign, answers, signed } = clientAsking(cid => [revocation(cid)], () => undefined);
    await revokeWithOwnerSignature(tcw, CID_A, ownerSign);
    expect(answers).toEqual(["refused 4200"]);
    expect(signed).toEqual([]);
  });

  test("the window is closed once the revoke throws", async () => {
    const { tcw, ownerSign } = clientAsking(() => []);
    tcw.revokeDelegation = async () => { throw new Error("boom"); };
    await expect(revokeWithOwnerSignature(tcw, CID_A, ownerSign)).rejects.toThrow("boom");
    await expect(tcw.provider.request({ method: "personal_sign", params: [hex(revocation(CID_A)), ADDRESS] })).rejects.toMatchObject({ code: 4200 });
  });
});
