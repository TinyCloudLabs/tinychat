import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { WEB_SIGN_IN_WINDOW_MS } from "@tinyboilerplate/core";
import { sessionNeedsRenewalReceipt } from "../App";
import { createPrefetchQueue } from "./historyPrefetch";
import { webSignInManifest } from "./homeFeatures";
import { nativePermissions, restoreNativeAtBoot, resetNativeOpenKeyClientForTests, type NativeSignInDeps } from "./openkeyNative";
import { webSignInGrantWindow } from "./renewalReceipt";
import { restorePersistedSession } from "./sessionRestore";
import { WEB_APP_MANIFEST } from "./webSignInPrefetch";
import { installDom } from "@/test/dom";

const ADDRESS = "0x00000000000000000000000000000000000000a1";

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    key: (index: number) => [...map.keys()][index] ?? null,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
    removeItem: (key: string) => { map.delete(key); },
    clear: () => map.clear(),
  } as Storage;
}

let restoreDom: (() => void) | undefined;
beforeEach(() => {
  restoreDom = installDom({ localStorage: memoryStorage() });
  resetNativeOpenKeyClientForTests();
});
afterEach(() => {
  restoreDom?.();
  restoreDom = undefined;
  resetNativeOpenKeyClientForTests();
});

describe("sessionNeedsRenewalReceipt", () => {
  const validStore = { hasSession: () => true, isExpired: () => false };

  test("returns false only when bearer is live and persisted session expires >60s ahead", () => {
    localStorage.setItem(`tinycloud:session:${ADDRESS}`, JSON.stringify({
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
    }));
    expect(sessionNeedsRenewalReceipt(ADDRESS, validStore)).toBe(false);

    // Within 60s window, missing, corrupt, expired, or null bearer all require checking renewalReceipt.
    localStorage.setItem(`tinycloud:session:${ADDRESS}`, JSON.stringify({
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
    }));
    expect(sessionNeedsRenewalReceipt(ADDRESS, validStore)).toBe(true);
    localStorage.setItem(`tinycloud:session:${ADDRESS}`, "{not-json");
    expect(sessionNeedsRenewalReceipt(ADDRESS, validStore)).toBe(true);
    localStorage.removeItem(`tinycloud:session:${ADDRESS}`);
    expect(sessionNeedsRenewalReceipt(ADDRESS, validStore)).toBe(true);
    expect(sessionNeedsRenewalReceipt(null, validStore)).toBe(true);
    expect(sessionNeedsRenewalReceipt(ADDRESS, { hasSession: () => true, isExpired: () => true })).toBe(true);
  });
});

describe("restorePersistedSession nonce prefetch", () => {
  const lapsedStore = {
    hasSession: () => false,
    isExpired: () => true,
    getAddress: () => null,
    getToken: () => null,
    clear: () => {},
  };

  test("prefetches nonce in parallel with renewal.read on lapsed bearer and passes it to bearer()", async () => {
    const events: string[] = [];
    const readStarted = Promise.withResolvers<void>();
    const readGate = Promise.withResolvers<void>();
    let seenNonce: string | undefined;

    const outcomePromise = restorePersistedSession(lapsedStore, {
      loadManifest: async () => ({}),
      restore: async () => ({ status: "restored", tcw: {} }),
      isOffline: () => false,
      renewalVerification: {
        read: async () => {
          events.push("read:start");
          readStarted.resolve();
          await readGate.promise;
          events.push("read:end");
        },
        signOut: async () => {},
        cleanup: () => {},
        reissue: {
          address: ADDRESS,
          prefetchNonce: async () => {
            events.push("nonce:start");
            return "prefetched-nonce";
          },
          bearer: async (_tcw, _signal, prefetchedNonce) => {
            events.push("bearer");
            seenNonce = await prefetchedNonce;
          },
        },
      },
    });

    await readStarted.promise;
    expect(events).toEqual(["nonce:start", "read:start"]);
    readGate.resolve();
    const outcome = await outcomePromise;
    expect(outcome.kind).toBe("restored");
    expect(seenNonce).toBe("prefetched-nonce");
    expect(events).toEqual(["nonce:start", "read:start", "read:end", "bearer"]);
  });

  test("nonce actually runs concurrently with renewal.read and aborts cleanly if read fails", async () => {
    const events: string[] = [];
    let nonceAborted = false;
    const outcomePromise = restorePersistedSession(lapsedStore, {
      loadManifest: async () => ({}),
      restore: async () => ({ status: "restored", tcw: {} }),
      isOffline: () => false,
      renewalVerification: {
        read: async () => {
          events.push("read:start");
          await Promise.resolve();
          throw Object.assign(new Error("refused"), { status: 401 });
        },
        signOut: async () => { events.push("signOut"); },
        cleanup: () => {},
        reissue: {
          address: ADDRESS,
          prefetchNonce: async (signal) => {
            events.push("nonce:start");
            return new Promise<string>((_resolve, reject) => {
              signal.addEventListener("abort", () => {
                nonceAborted = true;
                reject(new DOMException("aborted", "AbortError"));
              });
            });
          },
          bearer: async () => { events.push("bearer"); },
        },
      },
    });

    const outcome = await outcomePromise;
    expect(outcome.kind).toBe("signedOut");
    expect(events).toEqual(["nonce:start", "read:start", "signOut"]);
    expect(nonceAborted).toBe(true);
  });
});

describe("historyPrefetch sync subscription", () => {
  test("notifies subscribers on start, settle, and clear", async () => {
    const pending = Promise.withResolvers<null>();
    const queue = createPrefetchQueue(() => pending.promise);
    let notifications = 0;
    const unsubscribe = queue.subscribePrefetchSync(() => { notifications++; });

    expect(queue.isThreadRefreshing("t1")).toBe(false);
    const run = queue.promote("t1");
    expect(queue.isThreadRefreshing("t1")).toBe(true);
    expect(notifications).toBe(1);

    pending.resolve(null);
    await run;
    expect(queue.isThreadRefreshing("t1")).toBe(false);
    expect(notifications).toBe(2);

    const pending2 = Promise.withResolvers<null>();
    const queue2 = createPrefetchQueue(() => pending2.promise);
    let clears = 0;
    queue2.subscribePrefetchSync(() => { clears++; });
    void queue2.promote("t2");
    expect(queue2.isThreadRefreshing("t2")).toBe(true);
    queue2.clear();
    expect(queue2.isThreadRefreshing("t2")).toBe(false);
    expect(clears).toBe(2);
    pending2.resolve(null);
    unsubscribe();
  });
});

describe("openkeyNative leased restore load reuse", () => {
  test("reads storage.load(address) only once across admittedLease and installNativeSession", async () => {
    let loadCalls = 0;
    const session = {
      tokens: { accessToken: "a", refreshToken: "r" },
      delegation: {
        address: ADDRESS,
        chainId: 1,
        siwe: "siwe",
        signature: "sig",
        delegationHeader: { Authorization: "Bearer tok" },
        delegationCid: "cid-1",
        spaceId: `did:pkh:eip155:1:${ADDRESS}:applications`,
        verificationMethod: "did:key:z6Mk",
        tinycloudHost: "https://tee.node.tinycloud.xyz",
        expiresAt: Math.floor((Date.now() - 3_600_000) / 1000),
        permissions: nativePermissions(WEB_APP_MANIFEST),
      },
      sessionKey: { privateJwk: { kty: "OKP" } },
      renewalMode: "leased",
    };
    const record = {
      address: ADDRESS,
      chainId: 1,
      sessionKey: "{}",
      siwe: "siwe",
      signature: "sig",
      tinycloudSession: {
        delegationHeader: { Authorization: "Bearer tok" },
        delegationCid: "cid-1",
        spaceId: session.delegation.spaceId,
        verificationMethod: "did:key:z6Mk",
      },
      expiresAt: new Date(Date.now() - 3_600_000).toISOString(),
      createdAt: new Date().toISOString(),
      version: "1",
      tinycloudHosts: ["https://tee.node.tinycloud.xyz"],
    };
    const storage = {
      load: async () => { loadCalls++; return record; },
      save: async () => {},
      clear: async () => {},
      exists: () => true,
      isAvailable: () => true,
    };
    const deps: NativeSignInDeps = {
      createOpenKeyNative: () => ({
        current: async () => session,
        sessionStorageAdapter: () => storage,
        signOut: async () => {},
      }) as never,
      requestNonce: async () => "n",
      loadManifest: async () => WEB_APP_MANIFEST,
      activateSession: async () => ({ success: true }),
      restoreSession: async () => ({ status: "restored", tcw: { did: `did:pkh:eip155:1:${ADDRESS}`, spaceId: session.delegation.spaceId, cleanup: () => {} } }),
      verifySession: async () => ({ token: "t", expiresIn: 3600, address: ADDRESS }),
      readSignOutFence: () => false,
      admittedLease: async (address, s) => {
        const loaded = await s.load(address);
        return loaded ? "lease-ok" : null;
      },
      verifyRenewed: async () => ({
        verified: { token: "t", expiresIn: 3600, address: ADDRESS },
        effectiveEndMs: Date.now() + 86_400_000,
      }),
    };

    const outcome = await restoreNativeAtBoot(
      {
        backendUrl: "http://localhost:3014",
        tinycloudHost: "https://tee.node.tinycloud.xyz",
        env: { VITE_OPENKEY_NATIVE_CLIENT_ID: "native-client", VITE_OPENKEY_HOST: "https://openkey.so" },
      },
      true,
      deps,
    );
    expect(outcome.kind).toBe("restored");
    expect(loadCalls).toBe(1);
  });
});

describe("webSignInGrantWindow and boot entry invariants", () => {
  test("exempts exact BOT_HISTORY_KEY_PATH from sensitive-window shortening", () => {
    const manifest = webSignInManifest(WEB_APP_MANIFEST, [], ADDRESS);
    expect(webSignInGrantWindow(manifest)).toBe(WEB_SIGN_IN_WINDOW_MS);
  });

  test("main.tsx keeps @tinycloud/web-sdk dynamic, prefetches bot-chat, and uses 32ms hidden paint fallback", () => {
    const main = readFileSync(join(import.meta.dir, "../main.tsx"), "utf8");
    expect(main).not.toMatch(/^\s*import\s+.*from\s+["']@tinycloud\/web-sdk["']/m);
    expect(main).toContain('prefetchLocalProjections(["home-feed", "thread-index", "memory", "bot-chat"])');
    expect(main).not.toContain("window.setTimeout(resolve, 0)");
    expect(main).toContain("}, 32);");
  });

  test("AppRoot.tsx no longer blocks loadRoutes() on desktopVoiceNotes", () => {
    const appRoot = readFileSync(join(import.meta.dir, "../AppRoot.tsx"), "utf8");
    expect(appRoot).not.toContain("desktopReady");
    expect(appRoot).not.toContain("desktopVoiceNotes");
    expect(appRoot).toContain("if (isNativeOpenKeySignIn()) void preloadNativeOpenKeyDeps();");
  });
});
