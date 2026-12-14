// Read-only foreground sync orchestration tests (single-flight, throttle, manual force, lifecycle).

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { NamedKeyEnvelope } from "@tinycloud/sdk-services/encryption/named-keys";

import { encryptionNetworkId } from "../connectors/encryptionGrant";
import type { HealthAccessClient } from "./healthAccess";
import {
  HEALTH_AUTO_SYNC_MIN_INTERVAL_MS,
  clearHealthSyncRuntimeState,
  getHealthSyncSnapshot,
  isHealthSyncEnabled,
  setHealthSyncEnabled,
  startHealthForegroundSync,
  syncAppleHealthNow,
  type HealthSyncPlugin,
} from "./healthForegroundSync";
import { HEALTH_KEY_PATH, HEALTH_SPACE_NAME, healthSpaceId } from "./healthStore";

const OWNER = "0x1234567890abcdef1234567890abcdef12345678";
const prevWindow = (globalThis as { window?: unknown }).window;

function installFakeWindow() {
  const storage = new Map<string, string>();
  const winListeners = new Map<string, Set<() => void>>();
  const docListeners = new Map<string, Set<() => void>>();
  const add = (map: Map<string, Set<() => void>>, type: string, fn: () => void) => {
    let set = map.get(type);
    if (!set) {
      set = new Set();
      map.set(type, set);
    }
    set.add(fn);
  };
  const remove = (map: Map<string, Set<() => void>>, type: string, fn: () => void) => {
    map.get(type)?.delete(fn);
  };
  const emit = (map: Map<string, Set<() => void>>, type: string) => {
    for (const fn of map.get(type) ?? []) fn();
  };

  (globalThis as { window?: unknown }).window = {
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, v);
      },
      removeItem: (k: string) => {
        storage.delete(k);
      },
    },
    document: {
      visibilityState: "visible",
      addEventListener: (type: string, fn: () => void) => add(docListeners, type, fn),
      removeEventListener: (type: string, fn: () => void) => remove(docListeners, type, fn),
    },
    addEventListener: (type: string, fn: () => void) => add(winListeners, type, fn),
    removeEventListener: (type: string, fn: () => void) => remove(winListeners, type, fn),
  };

  return {
    fireFocus: () => emit(winListeners, "focus"),
    hasFocusListeners: () => (winListeners.get("focus")?.size ?? 0) > 0,
  };
}

function createFakeSyncDeps(opts: { hasPerms?: boolean; holdRead?: boolean } = {}) {
  const networkId = encryptionNetworkId(OWNER, 1);
  const spaceId = healthSpaceId(OWNER, 1);
  let hasPerms = opts.hasPerms ?? true;
  let promptCalls = 0;
  let readCalls = 0;
  let putCalls = 0;
  let getNetworkCalls = 0;
  let hostSpaceCalls = 0;
  let releaseRead: (() => void) | null = null;
  const authRequests: unknown[] = [];

  const client: HealthAccessClient = {
    session: () => ({ address: OWNER, chainId: 1, sessionKey: "sk", signature: "sig", siwe: "" }) as ReturnType<HealthAccessClient["session"]>,
    hasPermissions: () => hasPerms,
    getEncryptionNetwork: async () => {
      getNetworkCalls += 1;
      return {} as never;
    },
    ensureOwnedSpaceHosted: async () => {
      hostSpaceCalls += 1;
      return spaceId;
    },
    requestPermissions: async () => {
      promptCalls += 1;
      hasPerms = true;
      return { approved: true } as never;
    },
    setRuntimePermissionSigner: () => {},
    keys: {
      ensureKey: async () => ({
        networkId,
        keyPath: HEALTH_KEY_PATH,
        alg: "x25519-aes256gcm/v1",
        keyVersion: 1,
        publicEncryptionKey: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=",
        kind: "deterministic",
        state: "active",
      }),
      encrypt: async (keyPath: string, plaintext: Uint8Array, encOpts?: { aad?: Uint8Array }) => ({
        v: 2,
        networkId,
        keyPath,
        alg: "x25519-aes256gcm/v1",
        keyVersion: 1,
        encryptedSymmetricKey: "k",
        encryptedSymmetricKeyHash: "h",
        ciphertext: btoa(String.fromCharCode(...plaintext)),
        aad: btoa(String.fromCharCode(...(encOpts?.aad ?? new Uint8Array()))),
      }) satisfies NamedKeyEnvelope,
    } as unknown as HealthAccessClient["keys"],
    kvForSpace: (targetSpace: string) => {
      expect(targetSpace).toBe(spaceId);
      expect(spaceId).toEndWith(`:${HEALTH_SPACE_NAME}`);
      return {
        put: async () => {
          putCalls += 1;
          return { ok: true, data: {} };
        },
      } as unknown as ReturnType<HealthAccessClient["kvForSpace"]>;
    },
  };

  const plugin: HealthSyncPlugin = {
    availability: async () => ({
      platform: "ios",
      status: "available",
      reason: null,
      permissionsDeclared: true,
      backgroundRead: "unavailable",
      historyRead: "available",
    }),
    authorizationStatus: async () => ({
      readStateKnowable: false,
      types: { steps: "not_determined" },
      background: "not_applicable",
    }),
    requestAuthorization: async (options) => {
      authRequests.push(options);
      return {
        readStateKnowable: false,
        types: { steps: "unknown" },
        background: "not_applicable",
      };
    },
    readDailySummaries: async () => {
      readCalls += 1;
      if (opts.holdRead) {
        await new Promise<void>((resolve) => {
          releaseRead = resolve;
        });
      }
      return {
        platform: "ios",
        source: "healthkit",
        timeZone: "UTC",
        readAt: 1_797_000_000_000,
        readStateKnowable: false,
        notGranted: [],
        days: [{ date: "2026-12-14", steps: 4200, sources: ["watch"] }],
      };
    },
  };

  return {
    client,
    plugin,
    getPromptCalls: () => promptCalls,
    getReadCalls: () => readCalls,
    getPutCalls: () => putCalls,
    getNetworkCalls: () => getNetworkCalls,
    getHostSpaceCalls: () => hostSpaceCalls,
    releaseRead: () => releaseRead?.(),
    authRequests,
  };
}

let fakeWin: ReturnType<typeof installFakeWindow>;

beforeEach(() => {
  clearHealthSyncRuntimeState();
  fakeWin = installFakeWindow();
});

afterEach(() => {
  clearHealthSyncRuntimeState();
  if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
  else (globalThis as { window?: unknown }).window = prevWindow;
});

describe("healthForegroundSync", () => {
  test("auto sync skips when disabled or missing permissions without prompting OpenKey or HealthKit", async () => {
    const deps = createFakeSyncDeps({ hasPerms: false });
    expect(isHealthSyncEnabled(OWNER)).toBe(false);

    const disabledRes = await syncAppleHealthNow(deps.client, { plugin: deps.plugin, interactive: false, force: false });
    expect(disabledRes).toEqual({ status: "skipped", reason: "disabled" });

    setHealthSyncEnabled(OWNER, true);
    const missingPermRes = await syncAppleHealthNow(deps.client, { plugin: deps.plugin, interactive: false, force: false });
    expect(missingPermRes).toEqual({ status: "skipped", reason: "permission_required" });
    expect(deps.getPromptCalls()).toBe(0);
    expect(deps.authRequests).toHaveLength(0);
    expect(deps.getReadCalls()).toBe(0);
  });

  test("throttles auto sync within 5 minutes while manual force=true always refreshes", async () => {
    let clock = 10_000_000;
    const deps = createFakeSyncDeps({ hasPerms: true });
    setHealthSyncEnabled(OWNER, true);

    const first = await syncAppleHealthNow(deps.client, { plugin: deps.plugin, interactive: false, force: false, now: () => clock });
    expect(first.status).toBe("synced");
    expect(deps.getReadCalls()).toBe(1);
    expect(deps.getPutCalls()).toBe(1);
    expect(deps.getNetworkCalls()).toBe(0);
    expect(deps.getHostSpaceCalls()).toBe(0);

    clock += HEALTH_AUTO_SYNC_MIN_INTERVAL_MS - 1_000;
    const throttled = await syncAppleHealthNow(deps.client, { plugin: deps.plugin, interactive: false, force: false, now: () => clock });
    expect(throttled).toEqual({ status: "skipped", reason: "throttled" });

    const manual = await syncAppleHealthNow(deps.client, { plugin: deps.plugin, interactive: true, force: true, now: () => clock });
    expect(manual.status).toBe("synced");
    expect(deps.getReadCalls()).toBe(2);
    expect(deps.authRequests).toHaveLength(1);

    clock += HEALTH_AUTO_SYNC_MIN_INTERVAL_MS + 1;
    const expiredWindow = await syncAppleHealthNow(deps.client, { plugin: deps.plugin, interactive: false, force: false, now: () => clock });
    expect(expiredWindow.status).toBe("synced");
    expect(deps.getReadCalls()).toBe(3);
  });

  test("coalesces concurrent auto sync calls single-flight", async () => {
    const deps = createFakeSyncDeps({ hasPerms: true, holdRead: true });
    setHealthSyncEnabled(OWNER, true);

    const p1 = syncAppleHealthNow(deps.client, { plugin: deps.plugin, interactive: false, force: false });
    const p2 = syncAppleHealthNow(deps.client, { plugin: deps.plugin, interactive: false, force: false });

    await new Promise((r) => setTimeout(r, 10));
    expect(getHealthSyncSnapshot(OWNER).syncing).toBe(true);
    deps.releaseRead();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual(r2);
    expect(deps.getReadCalls()).toBe(1);
    expect(getHealthSyncSnapshot(OWNER).syncing).toBe(false);
  });

  test("startHealthForegroundSync syncs on open, responds to focus events, and unsubscribes cleanly", async () => {
    let clock = 20_000_000;
    const deps = createFakeSyncDeps({ hasPerms: true });
    setHealthSyncEnabled(OWNER, true);

    const stop = startHealthForegroundSync(deps.client, { plugin: deps.plugin, now: () => clock });
    await new Promise((r) => setTimeout(r, 10));
    expect(deps.getReadCalls()).toBe(1);
    expect(fakeWin.hasFocusListeners()).toBe(true);

    clock += HEALTH_AUTO_SYNC_MIN_INTERVAL_MS + 5_000;
    fakeWin.fireFocus();
    await new Promise((r) => setTimeout(r, 10));
    expect(deps.getReadCalls()).toBe(2);

    stop();
    expect(fakeWin.hasFocusListeners()).toBe(false);
  });
});
