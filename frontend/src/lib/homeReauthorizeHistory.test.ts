import { expect, test } from "bun:test";
import type { ISessionStorage, Manifest, PermissionEntry, PersistedSessionData, TinyCloudWeb } from "@tinycloud/web-sdk";
import { botHistoryKeyUrn } from "@/bots/botHistoryKey";
import { reauthorizeHome, type HomeReauthorizeDeps } from "./homeReauthorize";
import { encryptionDecryptGrant, encryptionNetworkId } from "./connectors/encryptionGrant";
import { WEB_APP_MANIFEST } from "./webSignInPrefetch";

const ADDRESS = "0x00000000000000000000000000000000000000A1";
const OLD = { tag: "old session" } as unknown as PersistedSessionData;
const NEW = { tag: "new session" } as unknown as PersistedSessionData;
const KEY = botHistoryKeyUrn(ADDRESS);
const NETWORK = encryptionNetworkId(ADDRESS);
const networkSetup: PermissionEntry = { service: "tinycloud.encryption", path: NETWORK, skipPrefix: true, actions: ["network.create"], description: "setup" };

/** An OpenKey approval that leaves out every entry `missing` picks, answered the way the SDK's hasPermissions does. */
function approvedWithout(missing: (entry: PermissionEntry) => boolean) {
  const records = new Map<string, PersistedSessionData>([[ADDRESS, OLD]]);
  const storage: ISessionStorage = {
    save: async (address, data) => { records.set(address, data); },
    load: async (address) => records.get(address) ?? null,
    clear: async (address) => { records.delete(address); },
    exists: (address) => records.has(address),
    isAvailable: () => true,
  };
  const signed: Manifest[] = [];
  const deps: HomeReauthorizeDeps = {
    connect: async () => ({ address: ADDRESS, openkey: { tag: "openkey" }, web3Provider: { request: async () => null } }),
    prefetch: { manifest: async () => WEB_APP_MANIFEST, nonceForSigning: async () => "nonce-1", guardSigning: (provider) => provider, complete: () => {}, cancel: () => {} },
    createTcw: (_provider, config) => {
      signed.push(config.manifest!);
      return {
        signIn: async () => { await config.sessionStorage!.save(ADDRESS, NEW); return { siwe: "siwe", signature: "signature" }; },
        hasPermissions: (entries: PermissionEntry[]) => !entries.some(missing),
        cleanup: () => {},
      } as unknown as TinyCloudWeb;
    },
    verify: async () => ({ token: "bearer", expiresIn: 3600 }),
    sessionStorage: storage,
  };
  return { deps, records, signed };
}

const input = (features: ("connectors" | "botHistory")[], extra?: PermissionEntry[]) =>
  ({ address: ADDRESS, features, extra, config: { autoCreateSpace: true }, canCommit: () => null });

test("leaving out only the bot-history key is its own outcome, and nothing is kept", async () => {
  for (const features of [["botHistory"], ["connectors", "botHistory"]] as ("connectors" | "botHistory")[][]) {
    const { deps, records } = approvedWithout((entry) => entry.path === KEY);
    expect((await reauthorizeHome(deps, input(features))).outcome).toBe("partial-history");
    expect(records.get(ADDRESS)).toBe(OLD);
  }
});

test("with the key asked for, Connectors' left-out unlock is still reported as Connectors'", async () => {
  const { deps } = approvedWithout((entry) => entry.path === encryptionDecryptGrant(ADDRESS).path);
  expect((await reauthorizeHome(deps, input(["connectors", "botHistory"]))).outcome).toBe("partial");
});

test("the network setup is asked for only when given, for that sign-in, and leaving it out keeps nothing", async () => {
  const without = approvedWithout(() => false);
  expect((await reauthorizeHome(without.deps, input(["botHistory"]))).outcome).toBe("granted");
  expect(without.signed[0]!.permissions!.some((entry) => entry.path === NETWORK)).toBe(false);

  const withSetup = approvedWithout(() => false);
  expect((await reauthorizeHome(withSetup.deps, input(["botHistory"], [networkSetup]))).outcome).toBe("granted");
  expect(withSetup.signed[0]!.permissions!.filter((entry) => entry.path === NETWORK)).toEqual([networkSetup]);

  const left = approvedWithout((entry) => entry.path === NETWORK);
  expect((await reauthorizeHome(left.deps, input(["botHistory"], [networkSetup]))).outcome).toBe("partial-history");
  expect(left.records.get(ADDRESS)).toBe(OLD);
});
