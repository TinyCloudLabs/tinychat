import { beforeEach, expect, test } from "bun:test";
import type { PermissionEntry, TinyCloudWeb } from "@tinycloud/web-sdk";
import { authorizeBotHistory, BOT_HISTORY_KEY_APPROVAL_DESCRIPTION, botHistoryOwnerPermissions, clearHistoryDecline } from "./historyAuthorization";
import { BOT_HISTORY_KEY_PATH } from "@tinycloud/sdk-services";

const options = { postDescriptor: async () => {} };
import type { connectWallet } from "@tinyboilerplate/client";
const address = "0x" + "11".repeat(20);
const networkId = `urn:tinycloud:encryption:did:pkh:eip155:1:${address}:default`;
const entryKey = (entry: PermissionEntry) => `${entry.path}:${entry.actions.join(",")}`;

beforeEach(clearHistoryDecline);

function fixture(opts: {
  approved?: boolean;
  network?: Record<string, unknown> | null;
  getEncryptionNetwork?: () => Promise<Record<string, unknown> | null>;
  initialGranted?: PermissionEntry[];
} = {}) {
  const { approved = true, network = {}, initialGranted = [] } = opts;
  const granted = new Set(initialGranted.map(entryKey));
  let connects = 0, creates = 0, networkChecks = 0;
  let currentNetwork = network;
  const requests: { permissions: PermissionEntry[]; options: { expiryMs: number } }[] = [];
  const session = { address, siwe: `URI: did:key:fixture\nExpiration Time: ${new Date(Date.now() + 3_600_000).toISOString()}`, signature: "fixture" };
  const descriptor = {
    networkId,
    keyPath: BOT_HISTORY_KEY_PATH,
    alg: "x25519-aes256gcm/v1",
    keyVersion: 1,
    publicEncryptionKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    kind: "deletable",
    state: "active",
  };
  const client = {
    session: () => session,
    permissionsReady: async () => {},
    hasPermissions: (permissions: PermissionEntry[]) => permissions.every((entry) => granted.has(entryKey(entry))),
    setRuntimePermissionSigner: () => {},
    requestPermissions: async (permissions: PermissionEntry[], reqOptions: { expiryMs: number }) => {
      requests.push({ permissions, options: reqOptions });
      if (approved) permissions.forEach((entry) => granted.add(entryKey(entry)));
      return { approved };
    },
    ensureEncryptionNetwork: async () => { creates++; currentNetwork = {}; },
    getEncryptionNetwork: async () => {
      networkChecks++;
      return opts.getEncryptionNetwork ? opts.getEncryptionNetwork() : currentNetwork;
    },
    keys: {
      ensureKey: async () => {
        if (!currentNetwork) throw new Error("network_not_found");
        return descriptor;
      },
    },
    signSessionBytes: async () => new Uint8Array(64),
  } as unknown as TinyCloudWeb;
  const connect = (async () => { connects++; return { address, openkey: { signMessage: async () => ({ signature: "fixture" }) } }; }) as unknown as typeof connectWallet;
  return { client, connect, requests, connects: () => connects, creates: () => creates, networkChecks: () => networkChecks };
}
test("disabled accounts never connect, request history authority or initialize a network", async () => {
  const f = fixture();
  await expect(authorizeBotHistory(f.client, f.connect, async () => ({ enabled: false }))).rejects.toThrow("history_disabled");
  expect(f.connects()).toBe(0); expect(f.requests).toEqual([]); expect(f.creates()).toBe(0);
});
test("first foreground use with existing network requests only the owner's exact key with at most the session lifetime", async () => {
  const f = fixture({ network: {} });
  await authorizeBotHistory(f.client, f.connect, async () => ({ enabled: true }), options);
  expect(f.connects()).toBe(1);
  expect(f.networkChecks()).toBe(1);
  expect(f.creates()).toBe(0);
  expect(f.requests).toEqual([{ permissions: botHistoryOwnerPermissions(address), options: { expiryMs: expect.any(Number) } }]);
  const lifetime = f.requests[0]!.options.expiryMs;
  expect(lifetime).toBeGreaterThan(0); expect(lifetime).toBeLessThanOrEqual(3_600_000);
  expect(botHistoryOwnerPermissions(address)[0]).toMatchObject({ path: `${networkId}/secrets/scoped/tinychat-bot-history/bot-history`, actions: ["key.create", "decrypt"] });
  expect(f.requests[0]!.permissions.some((entry) => entry.actions.includes("network.create"))).toBe(false);
  await authorizeBotHistory(f.client, f.connect, async () => ({ enabled: true }), options);
  expect(f.connects()).toBe(1);
});
test("missing encryption network batches network.create into the single permission request", async () => {
  const f = fixture({ network: null });
  await authorizeBotHistory(f.client, f.connect, async () => ({ enabled: true }), options);
  expect(f.connects()).toBe(1);
  expect(f.networkChecks()).toBe(1);
  expect(f.creates()).toBe(1);
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0]!.permissions).toEqual([
    ...botHistoryOwnerPermissions(address),
    {
      service: "tinycloud.encryption",
      path: networkId,
      skipPrefix: true,
      actions: ["network.create"],
      description: BOT_HISTORY_KEY_APPROVAL_DESCRIPTION,
    },
  ]);
});
test("when the key permission is already held and the network is missing, only network.create is requested", async () => {
  const f = fixture({ network: null, initialGranted: botHistoryOwnerPermissions(address) });
  await authorizeBotHistory(f.client, f.connect, async () => ({ enabled: true }), options);
  expect(f.connects()).toBe(1);
  expect(f.creates()).toBe(1);
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0]!.permissions).toEqual([{
    service: "tinycloud.encryption",
    path: networkId,
    skipPrefix: true,
    actions: ["network.create"],
    description: BOT_HISTORY_KEY_APPROVAL_DESCRIPTION,
  }]);
});
test("declining owner approval never initializes the network or changes backend authority", async () => {
  const f = fixture({ approved: false, network: null });
  const approval: boolean[] = [];
  await expect(authorizeBotHistory(f.client, f.connect, async () => ({ enabled: true }), {
    ...options, onApproval: (waiting) => approval.push(waiting),
  })).rejects.toThrow("history_approval_declined");
  expect(approval).toEqual([true, false]);
  expect(f.creates()).toBe(0);
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0]!.permissions).toHaveLength(2);
});
test("a failing encryption network lookup rejects before connecting or prompting", async () => {
  const f = fixture({ getEncryptionNetwork: async () => { throw new Error("network_unreachable"); } });
  await expect(authorizeBotHistory(f.client, f.connect, async () => ({ enabled: true }), options)).rejects.toThrow("network_unreachable");
  expect(f.connects()).toBe(0);
  expect(f.requests).toEqual([]);
  expect(f.creates()).toBe(0);
});
