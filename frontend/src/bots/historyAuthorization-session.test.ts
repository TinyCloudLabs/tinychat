import { afterEach, expect, test } from "bun:test";
import type { ClientSession, TinyCloudWeb } from "@tinycloud/web-sdk";
import type { connectWallet } from "@tinyboilerplate/client";
import { ADDRESS, signedInSession, useRestoredWorld } from "../../test-fixtures/restoredSession.fixture";
import { authorizeBotHistory } from "./historyAuthorization";
import { makeTestBotHistoryKeyDescriptor } from "@/test/botHistoryDescriptor";

useRestoredWorld();

const options = { includeLegacyNetwork: false, postDescriptor: async () => {} };
const otherOwner = "0x" + "22".repeat(20);
type SessionIdentity = Pick<ClientSession, "address" | "chainId" | "sessionKey">;

let signedInClient: TinyCloudWeb | undefined;
afterEach(() => {
  signedInClient?.cleanup();
  signedInClient = undefined;
});

async function fixture() {
  const client = await signedInSession();
  signedInClient = client;
  // Sign-in populates the real SDK's session state. Only the race tests edit its backing object
  // so they can change one identity field at a time without also replacing the other fields.
  const changeSession = (change: Partial<SessionIdentity>) => {
    const { node } = client as unknown as { node: { session: SessionIdentity } };
    Object.assign(node.session, change);
  };
  let allowed = false, approvals = 0, networks = 0, signers = 0;
  let duringApproval = () => {};
  const descriptor = makeTestBotHistoryKeyDescriptor(`urn:tinycloud:encryption:did:pkh:eip155:1:${ADDRESS}:default`, {
    publicEncryptionKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
  });
  Object.assign(client, { hasPermissions: () => allowed,
    setRuntimePermissionSigner: () => { signers++; },
    requestPermissions: async () => { approvals++; duringApproval(); allowed = true; return { approved: true }; },
    ensureEncryptionNetwork: async () => { networks++; },
    getEncryptionNetwork: async () => ({}),
  });
  Object.defineProperty(client, "keys", { value: { ensureKey: async () => descriptor } });
  const connect = (async () => ({ address: ADDRESS, openkey: { signMessage: async () => ({ signature: "fixture" }) } })) as unknown as typeof connectWallet;
  return { client, changeSession, connect, counts: () => ({ approvals, networks, signers }),
    duringApproval: (callback: () => void) => { duringApproval = callback; } };
}
const enabled = async () => ({ enabled: true });

test("first-use approval accepts fresh equal snapshots from the installed web-sdk session getter", async () => {
  const f = await fixture();
  expect(f.client.session()).not.toBe(f.client.session());
  expect(f.client.session()).toEqual(f.client.session());
  await authorizeBotHistory(f.client, f.connect, enabled, options);
  // The installed SDK already returned an existing network. Repeating its lookup would add a round trip.
  expect(f.counts()).toEqual({ approvals: 1, networks: 0, signers: 1 });
});

test("a different connected owner aborts before installing a signer or asking for permission", async () => {
  const f = await fixture();
  const connect = (async () => ({ ...await f.connect(), address: otherOwner })) as typeof connectWallet;
  await expect(authorizeBotHistory(f.client, connect, enabled, options)).rejects.toThrow("history_owner_changed");
  expect(f.counts()).toEqual({ approvals: 0, networks: 0, signers: 0 });
});

for (const change of [{ address: otherOwner }, { sessionKey: "session-key-2" }, { chainId: 2 }]) {
  test(`a change in ${Object.keys(change)[0]} during connect aborts before approval`, async () => {
    const f = await fixture();
    const connect = (async () => { f.changeSession(change); return f.connect(); }) as typeof connectWallet;
    await expect(authorizeBotHistory(f.client, connect, enabled, options)).rejects.toThrow("history_owner_changed");
    expect(f.counts()).toEqual({ approvals: 0, networks: 0, signers: 0 });
  });
  test(`a change in ${Object.keys(change)[0]} during permission approval aborts before network setup`, async () => {
    const f = await fixture();
    f.duringApproval(() => { f.changeSession(change); });
    await expect(authorizeBotHistory(f.client, f.connect, enabled, options)).rejects.toThrow("history_authority_missing");
    expect(f.counts().networks).toBe(0);
  });
}

test("sign-out during connect aborts before installing a signer or asking for permission", async () => {
  const f = await fixture();
  const connect = (async () => { await f.client.signOut(); return f.connect(); }) as typeof connectWallet;
  await expect(authorizeBotHistory(f.client, connect, enabled, options)).rejects.toThrow("history_owner_changed");
  expect(f.counts()).toEqual({ approvals: 0, networks: 0, signers: 0 });
});

test("restoring an existing key grant skips OpenKey and the approval indicator", async () => {
  const f = await fixture();
  let active = false;
  let waits = 0;
  Object.assign(f.client, {
    hasPermissions: () => active,
    permissionsReady: async () => { waits++; await Promise.resolve(); active = true; },
  });
  const approvals: boolean[] = [];
  const opts = { ...options, onApproval: (waiting: boolean) => approvals.push(waiting) };
  await authorizeBotHistory(f.client, f.connect, enabled, opts);
  await authorizeBotHistory(f.client, f.connect, enabled, opts);
  expect(waits).toBe(1);
  expect(approvals).toEqual([]);
  expect(f.counts()).toEqual({ approvals: 0, networks: 0, signers: 0 });
});

test("changing sessions while saved grants are being restored never opens OpenKey", async () => {
  const f = await fixture();
  f.client.permissionsReady = () => f.client.signOut();
  await expect(authorizeBotHistory(f.client, f.connect, enabled, options)).rejects.toThrow("history_authority_missing");
  expect(f.counts()).toEqual({ approvals: 0, networks: 0, signers: 0 });
});
