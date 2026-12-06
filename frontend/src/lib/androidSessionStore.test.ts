import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Capacitor } from "@capacitor/core";
import {
  APP_SESSION_STORAGE_KEY,
  androidSessionBackingStore,
  getAppSessionStore,
  resetAppSessionStoreForTest,
  startAndroidSessionHydration,
} from "./androidSessionStore";

const origIsNative = Capacitor.isNativePlatform;
const origGetPlatform = Capacitor.getPlatform;
const origLocalStorage = globalThis.localStorage;
const mockLocal = new Map<string, string>();

beforeEach(() => {
  mockLocal.clear();
  resetAppSessionStoreForTest();
  Object.defineProperty(globalThis, "localStorage", {
    value: {
      getItem: (key: string) => mockLocal.get(key) ?? null,
      setItem: (key: string, value: string) => {
        mockLocal.set(key, value);
      },
      removeItem: (key: string) => {
        mockLocal.delete(key);
      },
      clear: () => mockLocal.clear(),
    },
    writable: true,
    configurable: true,
  });
});

afterEach(() => {
  Capacitor.isNativePlatform = origIsNative;
  Capacitor.getPlatform = origGetPlatform;
  resetAppSessionStoreForTest();
  Object.defineProperty(globalThis, "localStorage", {
    value: origLocalStorage,
    writable: true,
    configurable: true,
  });
});

function createFakeAndroidPlugin() {
  const sealed = new Map<string, string>();
  let failGet = false;
  return {
    sealed,
    setFailGet(v: boolean) {
      failGet = v;
    },
    plugin: {
      async get({ key }: { key: string }) {
        if (failGet) throw new Error("UNAVAILABLE");
        return { value: sealed.get(key) ?? null };
      },
      async set({ key, value }: { key: string; value: string }) {
        sealed.set(key, value);
      },
      async remove({ key }: { key: string }) {
        sealed.delete(key);
      },
    },
  };
}

describe("androidSessionStore (TC-4554 Android-only bearer Keystore)", () => {
  test("is enabled on Android native only and explicitly skipped on iOS and web", () => {
    const fake = createFakeAndroidPlugin();

    Capacitor.isNativePlatform = () => false;
    Capacitor.getPlatform = () => "web";
    expect(androidSessionBackingStore(fake.plugin)).toBeUndefined();

    // Explicitly skip iOS (Sam approved android-only).
    Capacitor.isNativePlatform = () => true;
    Capacitor.getPlatform = () => "ios";
    expect(androidSessionBackingStore(fake.plugin)).toBeUndefined();
    const iosStore = getAppSessionStore(fake.plugin);
    expect(iosStore.isHydrated()).toBe(true);

    // Enabled on Android native.
    Capacitor.isNativePlatform = () => true;
    Capacitor.getPlatform = () => "android";
    expect(androidSessionBackingStore(fake.plugin)).toBeDefined();
  });

  test("hydrates, migrates legacy localStorage, persists to Android plugin, and clears on sign-out", async () => {
    Capacitor.isNativePlatform = () => true;
    Capacitor.getPlatform = () => "android";

    const legacy = JSON.stringify({
      token: "jwt-from-webview-localstorage",
      expiresAt: Date.now() + 3600_000,
      address: "0xandroid",
    });
    mockLocal.set(APP_SESSION_STORAGE_KEY, legacy);

    const fake = createFakeAndroidPlugin();
    startAndroidSessionHydration(fake.plugin);
    const store = getAppSessionStore(fake.plugin);
    expect(await store.hydrate()).toBe("ready");

    expect(store.getToken()).toBe("jwt-from-webview-localstorage");
    expect(store.getAddress()).toBe("0xandroid");
    expect(fake.sealed.get(APP_SESSION_STORAGE_KEY)).toBe(legacy);
    expect(mockLocal.has(APP_SESSION_STORAGE_KEY)).toBe(false);

    // New writes go only to Android Keystore plugin, never localStorage
    store.setSession("jwt-rotated", 7200, "0xandroid");
    await store.whenPersisted();
    expect(mockLocal.has(APP_SESSION_STORAGE_KEY)).toBe(false);
    expect(fake.sealed.get(APP_SESSION_STORAGE_KEY)).toContain("jwt-rotated");

    // Sign-out wipes both
    store.clear();
    await store.whenPersisted();
    expect(store.getToken()).toBeNull();
    expect(fake.sealed.has(APP_SESSION_STORAGE_KEY)).toBe(false);
  });

  test("surfaces unavailable on transient Android Keystore failure without wiping credentials", async () => {
    Capacitor.isNativePlatform = () => true;
    Capacitor.getPlatform = () => "android";

    const fake = createFakeAndroidPlugin();
    fake.sealed.set(
      APP_SESSION_STORAGE_KEY,
      JSON.stringify({ token: "jwt-keep", expiresAt: Date.now() + 3600_000, address: "0x1" }),
    );
    fake.setFailGet(true);

    const store = getAppSessionStore(fake.plugin);
    expect(await store.hydrate()).toBe("unavailable");
    expect(store.getToken()).toBeNull();
    expect(fake.sealed.has(APP_SESSION_STORAGE_KEY)).toBe(true);

    fake.setFailGet(false);
    expect(await store.hydrate()).toBe("ready");
    expect(store.getToken()).toBe("jwt-keep");
  });
});
