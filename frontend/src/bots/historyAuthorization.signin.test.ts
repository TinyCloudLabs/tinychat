import { beforeEach, expect, test } from "bun:test";
import type { PermissionEntry, TinyCloudWeb } from "@tinycloud/web-sdk";
import type { connectWallet } from "@tinyboilerplate/client";
import { BOT_HISTORY_KEY_PATH } from "@tinycloud/sdk-services";
import { readHomeFeatures } from "@/lib/homeFeatures";
import type { FeatureAccessOutcome } from "@/shell/homeFeatureAccess";
import { authorizeBotHistory, botHistoryOwnerPermissions, clearHistoryDecline, HISTORY_DECLINED } from "./historyAuthorization";
import { botHistoryKeyUrn } from "./botHistoryKey";

const address = "0x" + "11".repeat(20);
const network = `urn:tinycloud:encryption:did:pkh:eip155:1:${address}:default`;
const enabled = async () => ({ enabled: true });

function memoryStore(): Pick<Storage, "getItem" | "setItem"> {
  const data = new Map<string, string>();
  return { getItem: (key) => data.get(key) ?? null, setItem: (key, value) => { data.set(key, value); } };
}

/** A session that holds what `holds` allows, an OpenKey that counts every use, and the app's in-place sign-in. */
function fixture(options: { holds?: (entry: PermissionEntry) => boolean; network?: boolean; outcome?: FeatureAccessOutcome } = {}) {
  const holds = options.holds ?? (() => false);
  const counts = { connects: 0, runtimeRequests: 0, signers: 0, published: 0, networks: 0 };
  const asks: { feature: string; extra: readonly PermissionEntry[] }[] = [];
  const session = { address, sessionKey: "session-key-1", siwe: `URI: did:key:fixture\nExpiration Time: ${new Date(Date.now() + 3_600_000).toISOString()}`, signature: "fixture" };
  const descriptor = {
    networkId: network, keyPath: BOT_HISTORY_KEY_PATH, alg: "x25519-aes256gcm/v1", keyVersion: 1,
    publicEncryptionKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=", kind: "deletable", state: "active",
  };
  const client = {
    session: () => session,
    hasPermissions: (entries: PermissionEntry[]) => entries.every(holds),
    setRuntimePermissionSigner: () => { counts.signers++; },
    requestPermissions: async () => { counts.runtimeRequests++; return { approved: true }; },
    getEncryptionNetwork: async () => (options.network === false ? null : {}),
    ensureEncryptionNetwork: async () => { counts.networks++; },
    keys: { ensureKey: async () => descriptor },
    signSessionBytes: async () => new Uint8Array(64),
  } as unknown as TinyCloudWeb;
  const connect = (async () => { counts.connects++; throw new Error("OpenKey must not be opened here"); }) as unknown as typeof connectWallet;
  const store = memoryStore();
  const signIn = async (feature: string, extra: readonly PermissionEntry[] = []) => { asks.push({ feature, extra }); return options.outcome ?? "granted"; };
  const run = () => authorizeBotHistory(client, connect, enabled, { signIn, store, postDescriptor: async () => { counts.published++; } });
  return { run, counts, asks, store };
}

const isKey = (entry: PermissionEntry) => entry.path === botHistoryKeyUrn(address);

beforeEach(() => clearHistoryDecline());

test("a session whose sign-in holds the key asks nothing: no sign-in, no OpenKey, no runtime grant", async () => {
  const f = fixture({ holds: isKey });
  await f.run();
  expect(f.asks).toEqual([]);
  expect(f.counts).toEqual({ connects: 0, runtimeRequests: 0, signers: 0, published: 1, networks: 1 });
});

test("a session without the key signs in again once, for the key alone, and starts over on the new session", async () => {
  const f = fixture();
  await expect(f.run()).rejects.toThrow("history_session_changed");
  expect(f.asks).toEqual([{ feature: "botHistory", extra: [] }]);
  expect(f.counts).toMatchObject({ connects: 0, runtimeRequests: 0, signers: 0, published: 0, networks: 0 });
});

test("the flag is stored once the backend reports bot history on, and is never taken as the key", async () => {
  const f = fixture();
  await expect(f.run()).rejects.toThrow("history_session_changed");
  expect(readHomeFeatures(f.store, address)).toEqual(["botHistory"]);
  // Flagged, the session still lacks the key: it asks again rather than using it.
  await expect(f.run()).rejects.toThrow("history_session_changed");
  expect(f.asks).toHaveLength(2);
});

test("bot history off: nothing is flagged and nothing is asked", async () => {
  const f = fixture();
  const store = memoryStore();
  await expect(authorizeBotHistory({ session: () => null } as unknown as TinyCloudWeb, undefined, async () => ({ enabled: false }), { store, signIn: async () => "granted" }))
    .rejects.toThrow("history_disabled");
  expect(readHomeFeatures(store, address)).toEqual([]);
  expect(f.asks).toEqual([]);
});

test("a decline, or leaving the key out, is a decline: nothing more is asked until the owner asks again", async () => {
  for (const outcome of ["declined", "partial-history"] as const) {
    clearHistoryDecline();
    const f = fixture({ outcome });
    await expect(f.run()).rejects.toThrow(HISTORY_DECLINED);
    await expect(f.run()).rejects.toThrow(HISTORY_DECLINED);
    expect(f.asks).toHaveLength(1);
    clearHistoryDecline();
    await expect(f.run()).rejects.toThrow(HISTORY_DECLINED);
    expect(f.asks).toHaveLength(2);
    expect(f.counts.published).toBe(0);
  }
});

test("other outcomes fail without granting anything", async () => {
  for (const [outcome, cause] of [["signed-out", "history_signed_out"], ["busy", "history_access_busy"], ["failed", "history_access_failed"], ["wrong-account", "history_access_wrong-account"]] as const) {
    const f = fixture({ outcome });
    await expect(f.run()).rejects.toThrow(cause);
    expect(f.counts).toMatchObject({ runtimeRequests: 0, published: 0, networks: 0 });
  }
});

test("network.create is added to that one sign-in only when the owner has no encryption network", async () => {
  const setup = { service: "tinycloud.encryption", path: network, skipPrefix: true, actions: ["network.create"] };
  const missingBoth = fixture({ network: false });
  await expect(missingBoth.run()).rejects.toThrow("history_session_changed");
  expect(missingBoth.asks).toEqual([{ feature: "botHistory", extra: [expect.objectContaining(setup)] }]);

  // The key is held but the network is missing: the one re-sign-in carries only the setup.
  const keyOnly = fixture({ holds: isKey, network: false });
  await expect(keyOnly.run()).rejects.toThrow("history_session_changed");
  expect(keyOnly.asks).toEqual([{ feature: "botHistory", extra: [expect.objectContaining(setup)] }]);

  // A session that can already create it asks nothing.
  const covered = fixture({ holds: (entry) => isKey(entry) || entry.path === network, network: false });
  await covered.run();
  expect(covered.asks).toEqual([]);
  expect(covered.counts.networks).toBe(1);
});

test("the request asked for is exactly the sign-in entry", () => {
  expect(botHistoryOwnerPermissions(address)).toEqual([{
    service: "tinycloud.encryption", path: botHistoryKeyUrn(address), skipPrefix: true, actions: ["key.create", "decrypt"],
    description: "Set up encryption and read chat history with your bots in your TinyCloud (up to 7 days).",
  }]);
});
