import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCourierPeerStore, type CourierPeer } from "../courier/peer-store";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const owner = `did:pkh:eip155:1:0x${"1".repeat(40)}`;
const other = `did:pkh:eip155:1:0x${"2".repeat(40)}`;
const key = new Uint8Array(32).fill(7);
const peer: CourierPeer = { handle: "reader", peerDid: "did:key:zReader", status: "paired", pairedAt: 1_790_000_000_000, delegationExpiresAt: 1_790_001_000_000 };
function directory() { const dir = mkdtempSync(join(tmpdir(), "trustbot-peers-")); dirs.push(dir); return dir; }
const ownerDirIn = (dir: string) => join(dir, readdirSync(dir).find(name => /^[0-9a-f]{64}$/.test(name))!);

test("sealed peers survive restart without exposing handles or DIDs and stay owner-scoped", async () => {
  const dir = directory();
  const first = createCourierPeerStore(dir, key, () => peer.pairedAt);
  await first.put(owner, peer);
  first.close();
  const store = createCourierPeerStore(dir, key, () => peer.pairedAt);
  expect(await store.list(owner)).toEqual([peer]);
  expect(await store.list(other)).toEqual([]);
  const ownerDir = ownerDirIn(dir);
  const sealed = readFileSync(join(ownerDir, readdirSync(ownerDir)[0]!), "utf8");
  expect(sealed).not.toContain(peer.handle);
  expect(sealed).not.toContain(peer.peerDid);
  store.close();
  expect(() => createCourierPeerStore(dir, new Uint8Array(32).fill(8))).toThrow("courier_state_invalid");
});

test("unpair removes the peer durably", async () => {
  const dir = directory();
  const store = createCourierPeerStore(dir, key);
  await store.put(owner, peer);
  await store.remove(owner, peer.handle);
  expect(await store.getRuntime(owner, peer.handle)).toBeUndefined();
  store.close();
  expect(await createCourierPeerStore(dir, key).list(owner)).toEqual([]);
});

test("pending pairings are sealed but never exposed as paired", async () => {
  const store = createCourierPeerStore(directory(), key);
  await store.putPending(owner, {
    pending: { handle: "reader", peerDid: peer.peerDid, artifactB: "accept-code", pairingId: "01J00000000000000000000000", createdAt: peer.pairedAt, expiresAt: peer.pairedAt + 900_000 },
    artifactA: "start-code", startedAt: peer.pairedAt,
  });
  expect(await store.list(owner)).toEqual([]);
  expect(await store.listRuntime(owner)).toEqual([]);
  expect((await store.getPending(owner, "reader"))?.pending.artifactB).toBe("accept-code");
});

test("damaged records and invalid peers fail closed, and a damaged store refuses to start", async () => {
  const dir = directory();
  const store = createCourierPeerStore(dir, key);
  await expect(store.put(owner, { ...peer, handle: "../escape" })).rejects.toThrow();
  await expect(store.put(owner, { ...peer, delegationExpiresAt: Infinity })).rejects.toThrow();
  await store.put(owner, peer);
  const ownerDir = ownerDirIn(dir);
  writeFileSync(join(ownerDir, readdirSync(ownerDir)[0]!), '{"v":1,"data":"damaged"}');
  await expect(store.list(owner)).rejects.toThrow("courier_state_invalid");
  await expect(store.put(owner, { ...peer, handle: "other" })).rejects.toThrow("courier_state_invalid");
  store.close();
  expect(() => createCourierPeerStore(dir, key)).toThrow("courier_state_invalid");
  expect(() => createCourierPeerStore(dir, key)).toThrow("courier_state_invalid");
});

test("late renewal cannot resurrect an unpaired peer", async () => {
  const store = createCourierPeerStore(directory(), key);
  const original = { handle: peer.handle, peerDid: peer.peerDid, delegation: { cid: "original" }, delegationExpiresAt: peer.delegationExpiresAt, proof: { cid: "original" } };
  await store.putRuntime(owner, original, peer.pairedAt);
  await store.retire(owner, peer.handle);
  expect(await store.renewRuntime(owner, original, { ...original, delegation: { cid: "successor" }, delegationExpiresAt: original.delegationExpiresAt + 60_000 })).toBe(false);
  expect(await store.list(owner)).toEqual([]);
  expect(await store.listRuntime(owner)).toEqual([]);
  expect(await store.listRetired(owner)).toEqual([original]);
});

test("expired pending cleanup retains the signed B as inactive revocation proof", async () => {
  const store = createCourierPeerStore(directory(), key);
  const pending = { pending: { handle: peer.handle, peerDid: peer.peerDid, artifactB: "signed-B", pairingId: "01J00000000000000000000000", createdAt: peer.pairedAt, expiresAt: peer.pairedAt + 900_000 }, artifactA: "A", startedAt: peer.pairedAt };
  await store.putPending(owner, pending);
  await store.retire(owner, peer.handle);
  expect(await store.getPending(owner, peer.handle)).toBeUndefined();
  expect(await store.listRuntime(owner)).toEqual([]);
  expect(await store.listRetired(owner)).toMatchObject([{ handle: peer.handle, delegation: { pending: pending.pending } }]);
});

test("finalization consumes one exact pending row and rejects the same C CID after unpair and restart", async () => {
  const dir = directory();
  const clock = () => peer.pairedAt;
  const store = createCourierPeerStore(dir, key, clock);
  const pending = { pending: { handle: peer.handle, peerDid: peer.peerDid, artifactB: "signed-B", pairingId: "01J00000000000000000000000", createdAt: peer.pairedAt, expiresAt: peer.pairedAt + 900_000 }, artifactA: "A", startedAt: peer.pairedAt };
  const runtime = { handle: peer.handle, peerDid: peer.peerDid, delegation: { signed: "C" }, proof: { cid: "used-C", issuedAt: peer.pairedAt }, delegationExpiresAt: peer.delegationExpiresAt };
  await store.putPending(owner, pending);
  expect(await store.finalizePending(owner, pending, runtime)).toBe(true);
  expect(await store.finalizePending(owner, pending, runtime)).toBe(false);
  await store.remove(owner, peer.handle);
  store.close();
  const restarted = createCourierPeerStore(dir, key, clock);
  const next = { ...pending, pending: { ...pending.pending, handle: "other" } };
  await restarted.putPending(owner, next);
  expect(await restarted.finalizePending(owner, next, { ...runtime, handle: "other" })).toBe(false);
  expect(await restarted.list(owner)).toEqual([]);
});

test("one gateway per state dir: a second writer is refused at start, in this process or another", async () => {
  const dir = directory();
  const store = createCourierPeerStore(dir, key);
  expect(() => createCourierPeerStore(dir, key)).toThrow("courier_state_locked");
  const child = Bun.spawnSync([process.execPath, "-e", `
    const { createCourierPeerStore } = await import(${JSON.stringify(join(import.meta.dir, "../courier/peer-store.ts"))});
    try { createCourierPeerStore(${JSON.stringify(dir)}, new Uint8Array(32).fill(7)); console.log("opened"); } catch (error) { console.log(error.message); }
  `]);
  expect(child.stdout.toString().trim()).toBe("courier_state_locked");
  store.close();
  await expect(store.put(owner, peer)).rejects.toThrow("courier_state_closed");
  createCourierPeerStore(dir, key).close();
});

// finalizePending has no await between its check and its save, so in one process two calls run back to back;
// cross-process races are excluded by the state-dir lock above. This pins the check-and-set itself.
test("the finalize check-and-set consumes the pending row once: the second of two finalizations for it is refused", async () => {
  const store = createCourierPeerStore(directory(), key, () => peer.pairedAt);
  const pending = { pending: { handle: peer.handle, peerDid: peer.peerDid, artifactB: "signed-B", pairingId: "01J00000000000000000000000", createdAt: peer.pairedAt, expiresAt: peer.pairedAt + 900_000 }, artifactA: "A", startedAt: peer.pairedAt };
  const runtime = (cid: string) => ({ handle: peer.handle, peerDid: peer.peerDid, delegation: { signed: cid }, proof: { cid, issuedAt: peer.pairedAt }, delegationExpiresAt: peer.delegationExpiresAt });
  await store.putPending(owner, pending);
  expect(await store.getRuntime(owner, peer.handle)).toBeUndefined();
  const results = await Promise.all([store.finalizePending(owner, pending, runtime("C-one")), store.finalizePending(owner, pending, runtime("C-two"))]);
  expect(results.filter(Boolean)).toHaveLength(1);
  expect((await store.getRuntime(owner, peer.handle))?.proof?.cid).toBe(results[0] ? "C-one" : "C-two");
  expect(await store.getPending(owner, peer.handle)).toBeUndefined();
});

test("retire then clearRetired keeps the used C CID, so the same C is refused for a new pending row after restart", async () => {
  const dir = directory();
  const clock = () => peer.pairedAt;
  const store = createCourierPeerStore(dir, key, clock);
  const pending = { pending: { handle: peer.handle, peerDid: peer.peerDid, artifactB: "signed-B", pairingId: "01J00000000000000000000000", createdAt: peer.pairedAt, expiresAt: peer.pairedAt + 900_000 }, artifactA: "A", startedAt: peer.pairedAt };
  const runtime = { handle: peer.handle, peerDid: peer.peerDid, delegation: { signed: "C" }, proof: { cid: "used-C", issuedAt: peer.pairedAt }, delegationExpiresAt: peer.delegationExpiresAt };
  await store.putPending(owner, pending);
  expect(await store.finalizePending(owner, pending, runtime)).toBe(true);
  await store.retire(owner, peer.handle);
  expect(await store.listRetired(owner)).toEqual([runtime]);
  await store.clearRetired(owner, peer.handle);
  expect(await store.listRetired(owner)).toEqual([]);
  expect(await store.list(owner)).toEqual([]);
  store.close();
  const restarted = createCourierPeerStore(dir, key, clock);
  const next = { ...pending, pending: { ...pending.pending, pairingId: "01J00000000000000000000001" } };
  await restarted.putPending(owner, next);
  expect(await restarted.finalizePending(owner, next, runtime)).toBe(false);
  expect(await restarted.getRuntime(owner, peer.handle)).toBeUndefined();
});

test("a state dir given with a trailing slash still saves durably and terminates", async () => {
  const dir = directory();
  const store = createCourierPeerStore(`${dir}/`, key, () => peer.pairedAt);
  await store.put(owner, peer);
  const scope = { ownerDid: owner, courierDid: "did:key:zTrustBot", spaceId: `tinycloud:pkh:eip155:1:0x${"1".repeat(40)}:agents`, host: "https://node.tinycloud.xyz" };
  await store.transaction(scope, tx => tx.save("reader", { opaque: true }));
  store.close();
  const restarted = createCourierPeerStore(dir, key, () => peer.pairedAt);
  expect(await restarted.list(owner)).toEqual([peer]);
  expect(await restarted.sdkRecords(owner, "did:key:zTrustBot")).toEqual([{ handle: "reader", record: { opaque: true } }]);
  restarted.close();
});

test("upkeep names what an owner's state needs, follows every write and a restart, and reads no file", async () => {
  const dir = directory();
  let now = peer.pairedAt;
  const store = createCourierPeerStore(dir, key, () => now);
  const runtime = { handle: peer.handle, peerDid: peer.peerDid, delegation: { cid: "one" }, delegationExpiresAt: peer.delegationExpiresAt, proof: { cid: "one" } };
  const pending = { pending: { handle: "reader", peerDid: peer.peerDid, artifactB: "accept-code", pairingId: "01J00000000000000000000000", createdAt: now, expiresAt: now + 900_000 }, artifactA: "start-code", startedAt: now };
  const scope = { ownerDid: owner, courierDid: "did:key:zTrustBot", spaceId: `tinycloud:${owner.slice(4)}:agents`, host: "https://node.tinycloud.xyz" };
  expect(store.upkeep(owner)).toBeUndefined();
  await store.putPending(owner, pending);
  expect(store.upkeep(owner)).toBe("rows");
  expect(await store.finalizePending(owner, pending, runtime)).toBe(true);
  await store.transaction(scope, tx => tx.save("reader", { version: 1 }));
  expect(store.upkeep(owner)).toBe("rows");
  expect(store.upkeep(other)).toBeUndefined();
  // Past its expiry the pairing needs nothing more; the SDK's own record is still there to sweep.
  now = peer.delegationExpiresAt;
  expect(store.upkeep(owner)).toBe("records");
  now = peer.pairedAt;
  await store.retire(owner, peer.handle);
  expect(store.upkeep(owner)).toBe("rows");
  store.close();

  const restarted = createCourierPeerStore(dir, key, () => now);
  expect(restarted.upkeep(owner)).toBe("rows");
  // Revoked: what stays is the used pairing proof, which asks for no work.
  await restarted.clearRetired(owner, peer.handle);
  expect(restarted.upkeep(owner)).toBe("records");
  await restarted.transaction(scope, tx => tx.save("reader", undefined));
  expect(restarted.upkeep(owner)).toBeUndefined();
  await restarted.putRuntime(owner, runtime, peer.pairedAt);
  await restarted.transaction(scope, tx => tx.save("reader", { version: 1 }));
  rmSync(ownerDirIn(dir), { recursive: true });
  expect(restarted.upkeep(owner)).toBe("rows");
  await restarted.eraseOwner(owner);
  expect(restarted.upkeep(owner)).toBeUndefined();
  restarted.close();
});
