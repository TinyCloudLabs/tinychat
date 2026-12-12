import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { NodeWasmBindings } from "@tinycloud/node-sdk";
import { parseCompactUcanAuthorization, verifyDidKeyEd25519Signature } from "@tinycloud/sdk-core";
import { linkIssuerPublicKey, signerFromSeed, type OpenKeyApprovalRequestV1 } from "@tinycloud/share-envelope/links";
import { privateKeyToAccount } from "viem/accounts";
import { READ_AREAS } from "../trustbot-reads/areas.js";
import { standingDelegatedAccess } from "../trustbot-reads/standing-access.js";
import { StandingApprovalClient, type StandingApprovalLink } from "../trustbot-reads/standing-approval.js";
import { StandingReadsController, type StandingMetadataStore, type StandingReadMetadata } from "../trustbot-reads/standing-controller.js";
import { DstackStandingHolderDeriver } from "../trustbot-reads/standing-holder.js";
import { standingReadAuthority } from "../trustbot-reads/standing-grant.js";

const address = `0x${"a".repeat(40)}`;
const owner = `did:pkh:eip155:1:${address}`;
const scope = { owner, approvalId: "standing-approval-test-one", generation: 1 };
const signerKeys = () => new DstackStandingHolderDeriver({ getKey: async () => Buffer.alloc(32, 92) });
const renewalNode = signerFromSeed(Buffer.alloc(32, 97));
const renewer = signerFromSeed(Buffer.alloc(32, 99));
const config = { nodeOrigin: "https://node.example.test", backendOrigin: "https://backend.example.test", nodeDid: renewalNode.did, renewerDid: renewer.did };
const now = 1_800_000_000_000;
const originalCid = "bafkr4iagntqinkchbdimac2dd5q7c7djbiwibxcciphkd33wo25sp2cdjm";
const leaseEnd = now / 1000 + 86_400;
const spaceId = `tinycloud:pkh:eip155:1:${address}:applications`;
const link: StandingApprovalLink = {
  requestId: "abcdefghijklmnopqrstuvwxyz", bodyCid: "body-cid-for-test", expiresAt: new Date(now + 60_000).toISOString(),
  record: { header: {} as StandingApprovalLink["record"]["header"], signature: {} as StandingApprovalLink["record"]["signature"] },
};

describe("standing read integration", () => {
  test("binds OpenKey lease status proof to the authenticated original CID", async () => {
    const keys = signerKeys();
    const holder = await keys.derive(owner, scope.approvalId, scope.generation);
    const origins = { links: "https://links.example.test", api: "https://api.example.test", web: "https://openkey.example.test" };
    let grant = originalCid;
    const client = new StandingApprovalClient({ keys, origins, now: () => now, fetch: (async (url: string, input: RequestInit) => {
      const expected = `${origins.api}/api/approval-requests/${link.requestId}/lease-status`;
      expect(url).toBe(expected);
      expect(JSON.parse(input.body as string)).toEqual({ bodyCid: link.bodyCid, originalCid });
      const proof = new Headers(input.headers).get("OpenKey-Session-Proof")!;
      const [encodedHeader, encodedPayload, signature] = proof.split(".");
      const payload = JSON.parse(Buffer.from(encodedPayload!, "base64url").toString());
      expect(payload).toMatchObject({ client_id: "openkey-approval-result-v1", htm: "POST", htu: expected, iat: now / 1000 });
      expect(payload.cred_hash).toEqual(createHash("sha256")
        .update(JSON.stringify(["lease-status", link.requestId, link.bodyCid, originalCid, ""])).digest("base64url"));
      expect(verifyDidKeyEd25519Signature(holder.did, Buffer.from(`${encodedHeader}.${encodedPayload}`), Buffer.from(signature!, "base64url"))).toBe(true);
      return Response.json({ leaseState: "active", originalCid: grant, leaseExpiresAt: new Date(leaseEnd * 1000).toISOString() });
    }) as typeof fetch });
    expect(await client.leaseState(holder, link, originalCid, leaseEnd)).toBe("active");
    grant = "bafanother";
    expect(await client.leaseState(holder, link, originalCid, leaseEnd)).toBe("unavailable");
  });

  test("treats OpenKey having no lease for a held grant as unavailable, and a stopped renewal as stopped", async () => {
    const keys = signerKeys();
    const holder = await keys.derive(owner, scope.approvalId, scope.generation);
    const origins = { links: "https://links.example.test", api: "https://api.example.test", web: "https://openkey.example.test" };
    let answer: object = { leaseState: "none", originalCid: null, leaseExpiresAt: null };
    const client = new StandingApprovalClient({ keys, origins, now: () => now, fetch: (async () => Response.json(answer)) as unknown as typeof fetch });
    expect(await client.leaseState(holder, link, originalCid, leaseEnd)).toBe("unavailable");
    answer = { leaseState: "stopped", originalCid, leaseExpiresAt: new Date(leaseEnd * 1000).toISOString(), stoppedAt: new Date(now).toISOString() };
    expect(await client.leaseState(holder, link, originalCid, leaseEnd)).toBe("stopped");
  });

  test("only signs canonical reads under the selected resources and the original proof", async () => {
    const holder = await signerKeys().derive(owner, scope.approvalId, scope.generation);
    const grant = { ownerDid: owner, holderDid: holder.did, originalCid, originalEnd: now / 1000 + 60,
      leaseCid: "test-lease-cid", leaseEnd, spaceId, areas: ["meetings"] as const };
    let current = true;
    let calls = 0;
    const access = standingDelegatedAccess({
      config, grant, holder, now: () => now, resources: READ_AREAS.meetings, validUntil: now + 2_000,
      assertCurrent: async () => { if (!current) throw new Error("standing_reads_changed"); },
      fetch: (async (url: string, init: RequestInit) => {
        calls++;
        expect(url).toBe(`${config.nodeOrigin}/invoke`);
        const headers = new Headers(init.headers);
        expect(headers.has("x-tinychat-standing-invoke")).toBe(false);
        const { payload } = parseCompactUcanAuthorization(headers.get("authorization")!);
        expect(payload.aud).toBe(config.nodeDid);
        expect(payload.prf).toEqual([originalCid]);
        expect(payload.att).toEqual({ [`${spaceId}/sql/xyz.tinycloud.tinychat/connectors`]: { "tinycloud.sql/read": [{}] } });
        expect(payload.exp).toBe(now / 1000 + 2);
        return Response.json({ rows: [["local result"]], columns: ["name"] });
      }) as typeof fetch,
    });
    const read = () => access.sql.db("xyz.tinycloud.tinychat/connectors").query("SELECT name FROM meetings");
    expect(await read()).toMatchObject({ ok: true, data: { rows: [["local result"]] } });
    expect(await access.sql.db("xyz.tinycloud.tinychat/threads").query("SELECT body FROM messages")).toMatchObject({ ok: false });
    current = false;
    expect(await read()).toMatchObject({ ok: false });
    expect(calls).toBe(1);
  });

  test("requires exact node revocation then advances generation and removes the approval", async () => {
    const keys = signerKeys();
    const holder = await keys.derive(owner, scope.approvalId, scope.generation);
    const grant = { ownerDid: owner, holderDid: holder.did, originalCid, originalEnd: now / 1000 + 60,
      leaseCid: "test-lease-cid", leaseEnd, spaceId, areas: ["meetings"] as const };
    let state: StandingReadMetadata = { generation: 1, active: { scope, link, grant } };
    let revision = 1;
    let revoked = false;
    const store: StandingMetadataStore = {
      read: async () => ({ state, version: String(revision) }),
      write: async (_owner, next, version) => {
        if (version !== String(revision)) return false;
        state = next;
        revision++;
        return true;
      },
      async *owners() { yield owner; },
    };
    const controller = new StandingReadsController({
      config, keys, store, now: () => now, enabledAreas: async () => ["meetings"],
      fetch: (async (_url: string, init: RequestInit) => {
        const { payload } = parseCompactUcanAuthorization(new Headers(init.headers).get("Authorization")!);
        expect(payload.iss.split("#")[0]).toBe(holder.did);
        expect(JSON.parse(init.body as string)).toEqual({ cid: originalCid });
        return Response.json({ cid: originalCid, exists: true, revoked });
      }) as typeof fetch,
    });
    await expect(controller.beforeAreaOff(address, "meetings")).rejects.toThrow("standing_read_revoke_required");
    await expect(controller.finishStop(address, originalCid)).rejects.toThrow("standing_read_stop_not_confirmed");
    expect(state.generation).toBe(1);
    revoked = true;
    await controller.finishStop(address, originalCid);
    expect(state).toMatchObject({ generation: 2, active: undefined });
    expect(await controller.current(address)).toBeUndefined();
    await controller.beforeAreaOff(address, "meetings");
  });
});


test("collects one owner-approved scope, stores metadata before acknowledging and retires it only once the node reports it revoked", async () => {
  const keys = signerKeys();
  const wasm = new NodeWasmBindings();
  const ownerAccount = privateKeyToAccount(`0x${"a5".repeat(32)}`);
  const ownerDid = `did:pkh:eip155:1:${ownerAccount.address.toLowerCase()}`;
  const accountSpace = wasm.makeSpaceId(ownerAccount.address, 1, "applications");
  const identity = {
    nodeDid: config.nodeDid, renewerDid: config.renewerDid, renewerEpoch: 1,
    renewerPublicKey: Buffer.from(linkIssuerPublicKey(renewer.did)!).toString("base64url"),
  };
  let state: StandingReadMetadata = { generation: 0 };
  let version = 0;
  let clock = now;
  let result: Record<string, unknown> | undefined;
  let nodeGrantCid = "";
  let approvalRequest: OpenKeyApprovalRequestV1 | undefined;
  let acknowledged = false;
  let stopped = false;
  let revoked = false;
  let leaseChecks = 0;
  const validUntil = now + 30 * 86_400_000;
  const leaseUntil = now + 90 * 86_400_000;
  const store: StandingMetadataStore = {
    read: async owner => { expect(owner).toBe(ownerDid); return { state, version: String(version) }; },
    write: async (owner, next, expected) => {
      expect(owner).toBe(ownerDid);
      if (expected !== String(version)) return false;
      state = JSON.parse(JSON.stringify(next));
      version++;
      return true;
    },
    async *owners() { yield ownerDid; },
  };
  const controller = new StandingReadsController({
    keys, config, store, now: () => clock, enabledAreas: async () => ["meetings"],
    openKey: {
      create: async (_scope, _holder, request) => { approvalRequest = request; return link; },
      url: async () => "https://openkey.example.test/approve",
      collect: async () => result ? { state: "ready", resultRef: "ready-ref", opened: result } : { state: "pending" },
      acknowledge: async () => { expect(state.active?.grant.originalCid).toBe(nodeGrantCid); acknowledged = true; },
      leaseState: async () => { leaseChecks++; return stopped ? "stopped" : "active"; },
    },
    fetch: (async (url: string) => url.endsWith("/node-keys") ? Response.json(identity) : Response.json(revoked
      ? { cid: nodeGrantCid, exists: true, active: false, revoked: true }
      : { cid: nodeGrantCid, exists: true, active: true, effective_expiry: validUntil / 1000, renewal_history: [] })) as typeof fetch,
  });
  expect((await controller.request(ownerAccount.address, ["meetings"])).pending).toBeTruthy();
  const sent = approvalRequest!;
  expect(sent.grantLifetimeSeconds).toBe(30 * 86_400);
  expect(sent.renewal?.leaseLifetimeSeconds).toBe(90 * 86_400);
  const sign = async (prepared: { siwe: string }) => {
    const signature = await ownerAccount.signMessage({ message: prepared.siwe });
    return { ...wasm.completeSessionSetup({ ...prepared, signature }), siwe: prepared.siwe, signature };
  };
  const common = { address: ownerAccount.address, chainId: 1, domain: "openkey.so", issuedAt: new Date(now).toISOString(), spaceId: accountSpace };
  const subject = await sign(wasm.prepareSession({
    ...common, expirationTime: new Date(validUntil).toISOString(), jwk: sent.targetPublicJwk,
    abilities: {
      sql: { "xyz.tinycloud.tinychat/connectors": ["tinycloud.sql/read"] },
      kv: { "xyz.tinycloud.tinychat/connectors/": ["tinycloud.kv/get", "tinycloud.kv/list"] },
    },
  }));
  nodeGrantCid = subject.delegationCid;
  const lease = await sign(wasm.prepareSession({
    ...common, delegateUri: config.renewerDid, expirationTime: new Date(leaseUntil).toISOString(),
    abilities: {}, rawAbilities: { [`urn:cid:${nodeGrantCid}`]: ["tinycloud.delegation/renew"] },
  }));
  result = {
    resultVersion: 1, requestId: link.requestId, requestDigest: link.bodyCid, targetDid: sent.targetDid, requesterDid: sent.issuer,
    ownerDid, delegationExpiresAt: new Date(validUntil).toISOString(), renewalChoice: "leased",
    delegation: { ...subject, address: ownerAccount.address, chainId: 1, spaceId: accountSpace, jwk: sent.targetPublicJwk, hostActivated: true },
    renewal: {
      version: 1, approvedAt: new Date(now).toISOString(), approvedLeaseLifetimeSeconds: 90 * 86_400,
      receipt: {
        originalCid: nodeGrantCid, leaseCid: lease.delegationCid, leaseGeneration: 1, nodeIdentity: identity,
        leaseAuthorization: lease.delegationHeader.Authorization.replace(/^Bearer /i, ""), leaseExpiresAt: new Date(leaseUntil).toISOString(),
      },
    },
  };
  const view = await controller.view(ownerAccount.address, ["meetings"]);
  expect(view.active).toMatchObject({ originalCid: nodeGrantCid, validUntil, areas: ["meetings"] });
  expect(acknowledged).toBe(true);
  const persisted = JSON.stringify(state);
  expect(persisted).not.toContain(lease.delegationHeader.Authorization);
  expect(persisted).not.toContain(subject.delegationHeader.Authorization);
  expect(persisted).not.toContain(sent.resultEncryptionPublicJwk.x);
  // Reads never reuse an earlier lease answer.
  const record = (await controller.current(ownerAccount.address))!;
  const checked = leaseChecks;
  await record.holder.leaseState(record.grant);
  await record.holder.leaseState(record.grant);
  expect(leaseChecks).toBe(checked + 2);

  // A renewal stopped in OpenKey is not a revocation: the grant stays until the node ends or revokes it.
  stopped = true;
  clock += 5 * 60_000;
  await controller.sweep();
  expect(state.active?.grant.originalCid).toBe(nodeGrantCid);
  expect((await controller.view(ownerAccount.address, ["meetings"])).active).toMatchObject({ validUntil });
  revoked = true;
  clock += 5 * 60_000 - 1;
  await controller.sweep();
  expect(state.active?.grant.originalCid).toBe(nodeGrantCid);
  clock++;
  await controller.sweep();
  expect(state.generation).toBe(2);
  expect(await controller.current(ownerAccount.address)).toBeUndefined();
});

test("asks OpenKey for the lease on every check, even when the node shortens the grant", async () => {
  const holder = await signerKeys().derive(owner, scope.approvalId, scope.generation);
  const grant = { ownerDid: owner, holderDid: holder.did, originalCid, originalEnd: now / 1000 + 60,
    leaseCid: "test-lease-cid", leaseEnd, spaceId, areas: ["meetings"] as const };
  let asked = 0;
  const status = await standingReadAuthority(grant, {
    address, config, now: () => now / 1000,
    holder: { did: holder.did, signStatus: holder.sign, leaseState: async () => {
      asked++;
      return "expired";
    } },
    fetch: (async (url: string) => url.endsWith("/node-keys") ? Response.json({
      nodeDid: config.nodeDid, renewerDid: config.renewerDid, renewerEpoch: 1,
      renewerPublicKey: Buffer.from(linkIssuerPublicKey(renewer.did)!).toString("base64url"),
    }) : Response.json({
      cid: originalCid, exists: true, active: true, effective_expiry: grant.originalEnd - 30,
      renewal_history: [{ lease_cid: grant.leaseCid }],
    })) as typeof fetch,
  });
  expect(asked).toBe(1);
  expect(status).toEqual({ state: "ended", outcome: "expired" });
});

test("sweep scans owners every 5 minutes, skips settled owners until 60 minutes, and keeps pending and error retries on the 30s cadence", async () => {
  const keys = signerKeys();
  let clock = now;
  const settledAddress = `0x${"1".repeat(40)}`;
  const activeAddress = `0x${"2".repeat(40)}`;
  const pendingAddress = `0x${"3".repeat(40)}`;
  const settledOwner = `did:pkh:eip155:1:${settledAddress}`;
  const activeOwner = `did:pkh:eip155:1:${activeAddress}`;
  const pendingOwner = `did:pkh:eip155:1:${pendingAddress}`;

  const activeScope = { owner: activeOwner, approvalId: "active-sweep-test-one", generation: 1 };
  const activeHolder = await keys.derive(activeOwner, activeScope.approvalId, activeScope.generation);
  const activeCid = "bafkr4iactivecheck000000000000000000000000000000000000000001";
  const initialEnd = Math.floor(clock / 1000) + 86_400;

  const states = new Map<string, { state: StandingReadMetadata; version?: string }>([
    [settledOwner, { state: { generation: 1 }, version: "v1" }],
    [activeOwner, {
      state: {
        generation: 1,
        active: {
          scope: activeScope,
          link: { ...link, requestId: "req-active" },
          grant: {
            ownerDid: activeOwner,
            holderDid: activeHolder.did,
            originalCid: activeCid,
            originalEnd: initialEnd,
            leaseCid: "lease-active",
            leaseEnd: initialEnd,
            spaceId: `tinycloud:pkh:eip155:1:${activeAddress}:applications`,
            areas: ["meetings"],
          },
        },
      },
      version: "v1",
    }],
  ]);

  let ownersCalls = 0;
  let settledReadFails = false;
  const readCalls = new Map<string, number>();
  let nodeStatusCalls = 0;
  let collectCalls = 0;

  const store: StandingMetadataStore = {
    async read(target) {
      readCalls.set(target, (readCalls.get(target) ?? 0) + 1);
      if (target === settledOwner && settledReadFails) {
        settledReadFails = false;
        throw new Error("transient_read_error");
      }
      const entry = states.get(target);
      return entry
        ? { state: structuredClone(entry.state), version: entry.version }
        : { state: { generation: 0 } };
    },
    async write(target, next, version) {
      const existing = states.get(target);
      if (existing?.version !== version) return false;
      const num = Number((existing?.version ?? "v0").slice(1)) + 1;
      states.set(target, { state: structuredClone(next), version: `v${num}` });
      return true;
    },
    async *owners() {
      ownersCalls++;
      for (const target of states.keys()) yield target;
    },
  };

  const controller = new StandingReadsController({
    store,
    keys,
    config,
    now: () => clock,
    enabledAreas: async () => ["meetings"],
    openKey: {
      create: async (requestScope) => ({ ...link, requestId: `req-${requestScope.generation}` }),
      url: async () => "https://openkey.example.test/approve",
      collect: async () => {
        collectCalls++;
        return { state: "pending" as const };
      },
      acknowledge: async () => {},
      leaseState: async () => "active" as const,
    },
    fetch: (async (url: string) => {
      if (url.endsWith("/node-keys")) {
        return Response.json({
          nodeDid: config.nodeDid,
          renewerDid: config.renewerDid,
          renewerEpoch: 1,
          renewerPublicKey: Buffer.from(linkIssuerPublicKey(renewer.did)!).toString("base64url"),
        });
      }
      nodeStatusCalls++;
      return Response.json({
        cid: activeCid,
        exists: true,
        active: true,
        effective_expiry: initialEnd,
        renewal_history: [{ lease_cid: "lease-active" }],
      });
    }) as typeof fetch,
  });

  // Pass 1: full owners scan reads both existing owners once.
  await controller.sweep();
  expect(ownersCalls).toBe(1);
  expect(readCalls.get(settledOwner)).toBe(1);
  expect(readCalls.get(activeOwner)).toBe(1);
  expect(nodeStatusCalls).toBe(1);

  // Intermediate 30s ticks skip owners() and skip settled/non-due active owners.
  for (let i = 0; i < 8; i++) {
    clock += 30_000;
    await controller.sweep();
  }
  expect(ownersCalls).toBe(1);
  expect(readCalls.get(settledOwner)).toBe(1);
  expect(readCalls.get(activeOwner)).toBe(1);
  expect(nodeStatusCalls).toBe(1);

  // Creating a pending approval updates sweep metadata immediately so the next 30s tick collects it without an owners() scan.
  await controller.request(pendingAddress, ["meetings"]);
  const pendingReadsAfterRequest = readCalls.get(pendingOwner) ?? 0;
  collectCalls = 0;
  clock += 30_000;
  await controller.sweep();
  expect(ownersCalls).toBe(1);
  expect(readCalls.get(pendingOwner)).toBeGreaterThan(pendingReadsAfterRequest);
  expect(collectCalls).toBe(1);
  expect(readCalls.get(settledOwner)).toBe(1);
  expect(readCalls.get(activeOwner)).toBe(1);

  // At 5 minutes, owners() runs and activeOwner is re-checked, while settledOwner stays skipped until 60 minutes.
  clock = now + 5 * 60_000;
  await controller.sweep();
  expect(ownersCalls).toBe(2);
  expect(readCalls.get(activeOwner)).toBe(2);
  expect(nodeStatusCalls).toBe(2);
  expect(readCalls.get(settledOwner)).toBe(1);

  // At 60 minutes, settledOwner becomes due; a transient read failure triggers immediate retry on the next 30s tick.
  clock = now + 60 * 60_000;
  settledReadFails = true;
  await controller.sweep();
  expect(readCalls.get(settledOwner)).toBe(2);

  clock += 30_000;
  await controller.sweep();
  expect(readCalls.get(settledOwner)).toBe(3);

  // Foreground reads always go straight to the store rather than reusing sweep state.
  const activeBefore = readCalls.get(activeOwner) ?? 0;
  expect(await controller.current(activeAddress)).toBeDefined();
  expect(readCalls.get(activeOwner)).toBe(activeBefore + 1);
});
