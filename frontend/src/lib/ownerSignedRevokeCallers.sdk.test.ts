// Each caller of the owner-signed revoke, on a page-reload session (a wallet that cannot sign) and on the session a sign-in
// made (a wallet that signs). Real web SDK; only the node, the backend and OpenKey's connect are stubbed. Fixture:
// test-fixtures/restoredSession.fixture.ts. What OpenKey is asked to sign is checked for each: exactly the revocation of the cid the caller
// revokes.
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import type { SessionStore } from "@tinyboilerplate/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

// bun's mock.module is process-wide, so the real module is put back when this file is done. Only the wallet connect is
// stubbed, so no OpenKey window opens; each test says which OpenKey (if any) answers it.
const actualClient = await import("@tinyboilerplate/client");
afterAll(() => { mock.module("@tinyboilerplate/client", () => actualClient); });
type Connect = (options?: unknown) => Promise<unknown>;
let connectsTo: Connect | undefined;
mock.module("@tinyboilerplate/client", () => ({
  ...actualClient,
  connectWallet: (options?: unknown) => (connectsTo ? connectsTo(options) : Promise.reject(new Error("no OpenKey window in a test"))),
}));

import { revokeReadGrant } from "@/bots/trustbotReadGrant";
import { getAppSessionStore } from "@/lib/androidSessionStore";
import { revokeImportGrants } from "@/lib/connectors/connectorLifecycle";
import { createFirefliesImportGrantsTeardown } from "@/lib/connectors/firefliesImportGrantsApi";
import { revokeShare } from "@/lib/nativeShares/sdk";
import { shareIndexKeyFor, snapshotKeyFor } from "@/lib/shareRecords";
import { stopOwnedTinychatShare } from "@/lib/tinychatShareLinks";
import {
  ADDRESS, CID_A, CID_B, expectRevocationFor, nodeRevokes, openkey, requests, restoredSession, signedInSession, useRestoredWorld, world,
} from "../../test-fixtures/restoredSession.fixture";

useRestoredWorld();

const SHARE_ID = "11111111-1111-4111-8111-111111111111";
beforeEach(() => { connectsTo = undefined; });

/** OpenKey answering the connect: the owner's key signs each approval. */
function ownerOpenKey() {
  const key = openkey();
  connectsTo = key.connect;
  return key.seen;
}

/** Makes the share-index record for SHARE_ID (the share's grant is CID_A) the one the client reads. */
function withShareIndex(tcw: TinyCloudWeb): { deleted: string[] } {
  const deleted: string[] = [];
  const entry = JSON.stringify({
    shareId: SHARE_ID, threadId: "thread-1", title: "Chat", key: snapshotKeyFor(SHARE_ID), cid: CID_A,
    createdAt: "2026-01-01T00:00:00.000Z", expiresAt: "2999-01-01T00:00:00.000Z",
  });
  tcw.kv.get = (async (key: string) => (key === shareIndexKeyFor(SHARE_ID) ? { ok: true, data: { data: entry } } : { ok: false, error: { message: "not found" } })) as typeof tcw.kv.get;
  tcw.kv.delete = (async (key: string) => { deleted.push(key); return { ok: true, data: {} }; }) as typeof tcw.kv.delete;
  return { deleted };
}

describe("revokeShare (a recording's native share)", () => {
  test("a restored session stops the share with one OpenKey approval of that share's revocation", async () => {
    const tcw = await restoredSession();
    const seen = ownerOpenKey();
    await revokeShare(tcw, CID_A);
    expect(world.revoked.has(CID_A)).toBe(true);
    expect(seen.connects).toBe(1);
    expect(seen.approvals).toHaveLength(1);
    expectRevocationFor(seen.approvals[0]!, CID_A);
  });

  test("a restored session whose OpenKey connect fails is a failed stop, and nothing reaches the node", async () => {
    const tcw = await restoredSession();
    await expect(revokeShare(tcw, CID_A)).rejects.toThrow(/^stop sharing/);
    expect(nodeRevokes()).toBe(0);
  });

  test("a session whose wallet signs stops the share directly, and asks OpenKey for nothing", async () => {
    const tcw = await signedInSession();
    const seen = ownerOpenKey();
    await revokeShare(tcw, CID_A);
    expect(world.revoked.has(CID_A)).toBe(true);
    expect(seen.connects).toBe(0);
    expect(seen.approvals).toEqual([]);
  });
});

describe("revokeReadGrant (a bot's read grant)", () => {
  const signedInToBackend = () => getAppSessionStore().setSession("backend-token", 3600, ADDRESS);
  const cleared = () => requests.some(line => line.endsWith("/api/bots/main/reads/renewal/revoked"));

  test("a restored session revokes the grant with one OpenKey approval of that grant's revocation, then clears the replaced grant", async () => {
    const tcw = await restoredSession();
    signedInToBackend();
    const seen = ownerOpenKey();
    await revokeReadGrant(tcw, CID_A);
    expect(world.revoked.has(CID_A)).toBe(true);
    expect(seen.approvals).toHaveLength(1);
    expectRevocationFor(seen.approvals[0]!, CID_A);
    expect(cleared()).toBe(true);
  });

  test("a restored session whose OpenKey connect fails fails the revoke and does not clear the replaced grant", async () => {
    const tcw = await restoredSession();
    signedInToBackend();
    await expect(revokeReadGrant(tcw, CID_A)).rejects.toThrow("read_revoke_failed");
    expect(nodeRevokes()).toBe(0);
    expect(cleared()).toBe(false);
  });

  test("a session whose wallet signs revokes the grant directly, asks OpenKey for nothing, and clears the replaced grant", async () => {
    const tcw = await signedInSession();
    signedInToBackend();
    const seen = ownerOpenKey();
    await revokeReadGrant(tcw, CID_A);
    expect(world.revoked.has(CID_A)).toBe(true);
    expect(seen.connects).toBe(0);
    expect(cleared()).toBe(true);
  });
});

describe("stopOwnedTinychatShare (stop a chat share)", () => {
  test("a restored session stops the share with one OpenKey approval of that share's revocation, then deletes the snapshot and the index entry", async () => {
    const tcw = await restoredSession();
    const { deleted } = withShareIndex(tcw);
    const seen = ownerOpenKey();
    expect(await stopOwnedTinychatShare(tcw, SHARE_ID)).toEqual({ ok: true });
    expect(world.revoked.has(CID_A)).toBe(true);
    expect(seen.approvals).toHaveLength(1);
    expectRevocationFor(seen.approvals[0]!, CID_A);
    expect(deleted).toEqual([snapshotKeyFor(SHARE_ID), shareIndexKeyFor(SHARE_ID)]);
  });

  test("a restored session whose OpenKey connect fails is a failed stop at the revoke stage: nothing is deleted", async () => {
    const tcw = await restoredSession();
    const { deleted } = withShareIndex(tcw);
    expect(await stopOwnedTinychatShare(tcw, SHARE_ID)).toEqual({ ok: false, stage: "revoke" });
    expect(deleted).toEqual([]);
    expect(nodeRevokes()).toBe(0);
  });

  test("a session whose wallet signs stops the share directly, and asks OpenKey for nothing", async () => {
    const tcw = await signedInSession();
    const { deleted } = withShareIndex(tcw);
    const seen = ownerOpenKey();
    expect(await stopOwnedTinychatShare(tcw, SHARE_ID)).toEqual({ ok: true });
    expect(world.revoked.has(CID_A)).toBe(true);
    expect(seen.connects).toBe(0);
    expect(deleted).toEqual([snapshotKeyFor(SHARE_ID), shareIndexKeyFor(SHARE_ID)]);
  });
});

describe("the Fireflies import permissions' teardown", () => {
  const store = { getToken: () => "token", isExpired: () => false, getAddress: () => ADDRESS } as unknown as SessionStore;

  test("a restored session revokes both permissions one after another, one approval each, each of its own revocation", async () => {
    const tcw = await restoredSession();
    const seen = ownerOpenKey();
    const teardown = createFirefliesImportGrantsTeardown(tcw, "https://api.test", store);
    expect(await revokeImportGrants(teardown, [CID_A, CID_B])).toBe(false);
    expect([...world.revoked].sort()).toEqual([CID_A, CID_B].sort());
    expect(seen.approvals).toHaveLength(2);
    expectRevocationFor(seen.approvals[0]!, CID_A);
    expectRevocationFor(seen.approvals[1]!, CID_B);
  });

  test("a restored session whose OpenKey connect fails leaves both permissions unconfirmed, and nothing reaches the node", async () => {
    const tcw = await restoredSession();
    const teardown = createFirefliesImportGrantsTeardown(tcw, "https://api.test", store);
    expect(await revokeImportGrants(teardown, [CID_A, CID_B])).toBe(true);
    expect(nodeRevokes()).toBe(0);
  });

  test("a session whose wallet signs revokes both permissions directly, and asks OpenKey for nothing", async () => {
    const tcw = await signedInSession();
    const seen = ownerOpenKey();
    const teardown = createFirefliesImportGrantsTeardown(tcw, "https://api.test", store);
    expect(await revokeImportGrants(teardown, [CID_A, CID_B])).toBe(false);
    expect([...world.revoked].sort()).toEqual([CID_A, CID_B].sort());
    expect(seen.connects).toBe(0);
  });
});
