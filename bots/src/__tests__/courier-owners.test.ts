// Who the gateway's Courier admits (the account list) and whom each pass visits (admitted owners with a stored grant
// and work due), through startCourierGateway with real signed grants and sealed stores. No node is reachable here:
// the refused requests show which owners a pass spent any work on.
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GatewayConfig } from "../config";
import { createCourierGrantStore } from "../courier/grant-store";
import { courierPeerHash } from "../courier/intake";
import { createCourierPeerStore } from "../courier/peer-store";
import { startCourierGateway } from "../courier/runtime";
import { Gateway } from "../gateway";
import { MeetingDesk } from "../meeting-reads";
import { accountList, ownerAllowed } from "../owner";
import { signedGrant } from "./courier-fixtures";

const KEY = new Uint8Array(32).fill(7);
const cleanup: Array<() => void> = [];
afterEach(() => { for (const run of cleanup.splice(0).reverse()) run(); });

function setup() {
  const root = mkdtempSync(join(tmpdir(), "courier-owners-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  let nodeCalls = 0;
  const fetched = spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "dstack") return Response.json({ key: "42".repeat(32) });
    nodeCalls++;
    throw new Error("no node in this test");
  }) as unknown as typeof fetch);
  const outcomes: Array<{ peer: string; outcome: string }> = [];
  const logged = spyOn(console, "log").mockImplementation((line: string) => { outcomes.push(JSON.parse(line)); });
  cleanup.push(() => { fetched.mockRestore(); logged.mockRestore(); });
  const cfg: GatewayConfig = { egressRoot: "/unused", modelKey: "fixture", upstream: "https://model.test", models: ["m"], maxTokens: 100, botDailyTokens: 100, globalDailyTokens: 1000, maxBodyBytes: 4096, maxResponseBytes: 4096, connectTimeoutMs: 1000, totalTimeoutMs: 5000, bodyTimeoutMs: 1000, budgetFile: join(root, "budget.json") };
  const start = async (accounts: string | undefined) => {
    const gateway = new Gateway(cfg, { fetch: async () => Response.json({}) });
    const reads = new MeetingDesk({ backendOrigin: "https://backend.test", backendCallSecret: "s".repeat(48), fetch: async () => Response.json({ ok: true, text: "unused" }) });
    const courier = await startCourierGateway({ cfg, gateway, reads, env: { BOTS_TEST_ACCOUNTS: accounts }, sealKey: async () => KEY });
    cleanup.push(() => courier.stop());
    const call = async (owner: string, path: string, method = "GET", body?: unknown) =>
      (await courier.control(new Request(`http://gateway/courier/${encodeURIComponent(owner)}${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })))!;
    return { ...courier, call };
  };
  /** Paired state as an earlier run left it: the row, and nothing that lets a pass reach the peer's mailbox. */
  const pairedPeer = async (owner: string, peerDid: string) => {
    const peers = createCourierPeerStore(join(root, "courier-peers"), KEY);
    const delegationExpiresAt = Date.now() + 86_400_000;
    await peers.putRuntime(owner, { handle: "reader", peerDid, delegation: {}, delegationExpiresAt, proof: { cid: "one" } }, Date.now());
    peers.close();
  };
  const visited = (peerDid: string) => outcomes.filter(entry => entry.peer === courierPeerHash(peerDid)).length;
  return { root, start, pairedPeer, visited, nodeCalls: () => nodeCalls };
}

test("the account list admits everyone for *, only the named accounts otherwise, and nobody when empty", async () => {
  const s = setup();
  const named = await signedGrant({ name: "named" });
  const other = await signedGrant({ name: "other" });
  for (const [accounts, namedAdmitted, otherAdmitted] of [
    ["*", true, true], [` ${named.address} , * `, true, true], [named.address, true, false], ["", false, false], [undefined, false, false], [" , ", false, false],
  ] as const) {
    const courier = await s.start(accounts);
    for (const [who, admitted] of [[named, namedAdmitted], [other, otherAdmitted]] as const) {
      expect(ownerAllowed(who.owner, accountList(accounts))).toBe(admitted);
      expect((await courier.call(who.owner, "/peers")).status).toBe(admitted ? 200 : 404);
      expect((await courier.call(who.owner, "/threads")).status).toBe(admitted ? 200 : 404);
      expect((await courier.call(who.owner, "/grant", "PUT", who.grant)).status).toBe(admitted ? 200 : 404);
    }
    // `*` is every owner the backend can name, not every string.
    for (const malformed of ["*", "did:pkh:eip155:1:*", named.owner.toUpperCase(), named.owner.replace(":1:", ":2:"), `${named.owner}/x`]) {
      expect((await courier.call(malformed, "/peers")).status).toBe(404);
    }
    courier.stop();
  }
});

test("with *, a pass visits an owner who set up after startup, without a restart", async () => {
  const s = setup();
  const late = await signedGrant({ name: "late" });
  await s.pairedPeer(late.owner, "did:key:zLate");
  const courier = await s.start("*");
  await courier.tick();
  expect(s.visited("did:key:zLate")).toBe(0);
  expect((await courier.call(late.owner, "/grant", "PUT", late.grant)).status).toBe(200);
  await courier.tick();
  expect(s.visited("did:key:zLate")).toBe(1);
  // Removing the grant ends the visits at once.
  expect((await courier.call(late.owner, "/grant", "DELETE")).status).toBe(204);
  await courier.tick();
  expect(s.visited("did:key:zLate")).toBe(1);
});

test("an owner taken off the list is no longer visited, whatever is stored for them", async () => {
  const s = setup();
  const [named, other] = [await signedGrant({ name: "named" }), await signedGrant({ name: "other" })];
  const grants = createCourierGrantStore(join(s.root, "courier-grants"), KEY);
  for (const who of [named, other]) await grants.put(who.owner, who.grant);
  await s.pairedPeer(named.owner, "did:key:zNamed");
  await s.pairedPeer(other.owner, "did:key:zAnother");
  const courier = await s.start(named.address);
  await courier.tick();
  expect(s.visited("did:key:zNamed")).toBeGreaterThan(0);
  expect(s.visited("did:key:zAnother")).toBe(0);
});

test("owners with a grant and no agents cost a pass no session and no request", async () => {
  const s = setup();
  const courier = await s.start("*");
  for (const name of ["one", "two", "three"]) {
    const who = await signedGrant({ name });
    expect((await courier.call(who.owner, "/grant", "PUT", who.grant)).status).toBe(200);
  }
  const { TinyCloudNode } = await import("@tinycloud/node-sdk");
  const restore = spyOn(TinyCloudNode.prototype, "restoreSession");
  cleanup.push(() => restore.mockRestore());
  const before = s.nodeCalls();
  for (let pass = 0; pass < 3; pass++) await courier.tick();
  expect(restore).not.toHaveBeenCalled();
  expect(s.nodeCalls()).toBe(before);
});

test("one owner's peers are not listed for another, and an erase of one leaves the other's alone", async () => {
  const s = setup();
  const [mine, theirs] = [await signedGrant({ name: "mine" }), await signedGrant({ name: "theirs" })];
  await s.pairedPeer(theirs.owner, "did:key:zTheirs");
  const courier = await s.start("*");
  for (const who of [mine, theirs]) await courier.call(who.owner, "/grant", "PUT", who.grant);
  expect(await (await courier.call(mine.owner, "/peers")).json()).toEqual({ peers: [] });
  await courier.call(mine.owner, "/peers/reader", "DELETE");
  await courier.erase(mine.owner);
  expect(await (await courier.call(mine.owner, "/grant")).json()).toEqual({ expiresAt: null });
  expect(await (await courier.call(theirs.owner, "/grant")).json()).toEqual({ expiresAt: theirs.grant.expiresAt });
  expect(await (await courier.call(theirs.owner, "/peers")).json()).toMatchObject({ peers: [{ handle: "reader", peerDid: "did:key:zTheirs" }] });
  await courier.erase(theirs.owner);
  const before = s.visited("did:key:zTheirs");
  await courier.tick();
  expect(s.visited("did:key:zTheirs")).toBe(before);
  expect(await (await courier.call(theirs.owner, "/peers")).json()).toEqual({ peers: [] });
});
