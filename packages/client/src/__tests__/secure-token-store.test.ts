import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createApiClient } from "../api.js";
import {
  DEFAULT_SESSION_STORAGE_KEY,
  SessionStore,
  type SessionBackingStore,
} from "../tokens.js";

const mockStorage = new Map<string, string>();
const originalLocalStorage = globalThis.localStorage;
const originalFetch = globalThis.fetch;

beforeEach(() => {
  mockStorage.clear();
  Object.defineProperty(globalThis, "localStorage", {
    value: {
      getItem: (key: string) => mockStorage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        mockStorage.set(key, value);
      },
      removeItem: (key: string) => {
        mockStorage.delete(key);
      },
      clear: () => mockStorage.clear(),
    },
    writable: true,
    configurable: true,
  });
});

afterEach(() => {
  Object.defineProperty(globalThis, "localStorage", {
    value: originalLocalStorage,
    writable: true,
    configurable: true,
  });
  globalThis.fetch = originalFetch;
});

function createMemoryBackingStore() {
  const data = new Map<string, string>();
  let failGet = false;
  let failSet = false;
  let tamperReadBack = false;
  const backingStore: SessionBackingStore = {
    async get(key) {
      if (failGet) throw new Error("KEYSTORE_UNAVAILABLE");
      const val = data.get(key) ?? null;
      if (tamperReadBack && val !== null) return `${val}-corrupted`;
      return val;
    },
    async set(key, value) {
      if (failSet) throw new Error("KEYSTORE_WRITE_FAILED");
      data.set(key, value);
    },
    async remove(key) {
      data.delete(key);
    },
  };
  return {
    backingStore,
    data,
    setFailGet(v: boolean) {
      failGet = v;
    },
    setFailSet(v: boolean) {
      failSet = v;
    },
    setTamperReadBack(v: boolean) {
      tamperReadBack = v;
    },
  };
}

describe("SessionStore — async secure backing store (TC-4554)", () => {
  test("never reads or writes localStorage when backed by a secure store", async () => {
    const mock = createMemoryBackingStore();
    const store = new SessionStore(DEFAULT_SESSION_STORAGE_KEY, {
      backingStore: mock.backingStore,
    });

    expect(store.isHydrated()).toBe(false);
    expect(store.getToken()).toBeNull();

    expect(await store.hydrate()).toBe("ready");
    expect(store.isHydrated()).toBe(true);

    store.setSession("jwt-android-1", 3600, "0xabc");
    await store.whenPersisted();

    expect(store.getToken()).toBe("jwt-android-1");
    expect(mockStorage.get(DEFAULT_SESSION_STORAGE_KEY)).toBeUndefined();
    expect(mock.data.get(DEFAULT_SESSION_STORAGE_KEY)).toContain("jwt-android-1");

    // Simulate reload into a fresh SessionStore instance
    const reloaded = new SessionStore(DEFAULT_SESSION_STORAGE_KEY, {
      backingStore: mock.backingStore,
    });
    expect(reloaded.isHydrated()).toBe(false);
    expect(reloaded.getToken()).toBeNull();
    expect(await reloaded.hydrate()).toBe("ready");
    expect(reloaded.getToken()).toBe("jwt-android-1");
    expect(reloaded.getAddress()).toBe("0xabc");

    // Sign-out wipes secure store
    reloaded.clear();
    await reloaded.whenPersisted();
    expect(reloaded.getToken()).toBeNull();
    expect(mock.data.has(DEFAULT_SESSION_STORAGE_KEY)).toBe(false);
  });

  test("migrates legacy localStorage once after write and read-back verification", async () => {
    const legacy = JSON.stringify({
      token: "jwt-legacy",
      expiresAt: Date.now() + 3600_000,
      address: "0xlegacy",
    });
    mockStorage.set(DEFAULT_SESSION_STORAGE_KEY, legacy);

    const mock = createMemoryBackingStore();
    const store = new SessionStore(DEFAULT_SESSION_STORAGE_KEY, {
      backingStore: mock.backingStore,
    });

    // Does not read legacy localStorage before hydrate()
    expect(store.getToken()).toBeNull();
    expect(await store.hydrate()).toBe("ready");
    expect(store.getToken()).toBe("jwt-legacy");
    expect(store.getAddress()).toBe("0xlegacy");
    expect(mock.data.get(DEFAULT_SESSION_STORAGE_KEY)).toBe(legacy);
    expect(mockStorage.has(DEFAULT_SESSION_STORAGE_KEY)).toBe(false);
  });

  test("preserves legacy localStorage and fails closed if migration write or read-back fails", async () => {
    const legacy = JSON.stringify({
      token: "jwt-legacy",
      expiresAt: Date.now() + 3600_000,
      address: "0xlegacy",
    });
    mockStorage.set(DEFAULT_SESSION_STORAGE_KEY, legacy);

    const mock = createMemoryBackingStore();
    mock.setTamperReadBack(true);

    const store = new SessionStore(DEFAULT_SESSION_STORAGE_KEY, {
      backingStore: mock.backingStore,
    });

    expect(await store.hydrate()).toBe("unavailable");
    expect(store.isHydrated()).toBe(false);
    // Must not fall back to localStorage as active session
    expect(store.getToken()).toBeNull();
    // Must keep legacy copy intact so a retry can succeed
    expect(mockStorage.get(DEFAULT_SESSION_STORAGE_KEY)).toBe(legacy);

    // Retry once read-back succeeds
    mock.setTamperReadBack(false);
    expect(await store.hydrate()).toBe("ready");
    expect(store.getToken()).toBe("jwt-legacy");
    expect(mockStorage.has(DEFAULT_SESSION_STORAGE_KEY)).toBe(false);
  });

  test("treats transient Keystore get() errors as unavailable without wiping credentials", async () => {
    const mock = createMemoryBackingStore();
    mock.data.set(
      DEFAULT_SESSION_STORAGE_KEY,
      JSON.stringify({
        token: "jwt-sealed",
        expiresAt: Date.now() + 3600_000,
        address: "0xsealed",
      }),
    );
    mock.setFailGet(true);

    const store = new SessionStore(DEFAULT_SESSION_STORAGE_KEY, {
      backingStore: mock.backingStore,
    });
    expect(await store.hydrate()).toBe("unavailable");
    expect(store.isHydrated()).toBe(false);
    expect(store.getToken()).toBeNull();
    expect(mock.data.has(DEFAULT_SESSION_STORAGE_KEY)).toBe(true);

    mock.setFailGet(false);
    expect(await store.hydrate()).toBe("ready");
    expect(store.getToken()).toBe("jwt-sealed");
  });

  test("concurrent setSession or clear during hydrate wins over stale read", async () => {
    let releaseGet!: (value: string | null) => void;
    const backingStore: SessionBackingStore = {
      get: () =>
        new Promise<string | null>((resolve) => {
          releaseGet = resolve;
        }),
      set: async () => {},
      remove: async () => {},
    };

    const store = new SessionStore(DEFAULT_SESSION_STORAGE_KEY, { backingStore });
    const pending = store.hydrate();
    store.setSession("jwt-newer", 3600, "0xnew");

    releaseGet(
      JSON.stringify({
        token: "jwt-older",
        expiresAt: Date.now() + 3600_000,
        address: "0xold",
      }),
    );

    expect(await pending).toBe("ready");
    expect(store.getToken()).toBe("jwt-newer");
    expect(store.getAddress()).toBe("0xnew");
  });

  test("createApiClient awaits hydrate before attaching Bearer token and preserves state on unavailable", async () => {
    const mock = createMemoryBackingStore();
    mock.data.set(
      DEFAULT_SESSION_STORAGE_KEY,
      JSON.stringify({
        token: "jwt-hydrated",
        expiresAt: Date.now() + 3600_000,
        address: "0x1",
      }),
    );

    let seenAuth: string | null = null;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenAuth = (init?.headers as Record<string, string>)?.Authorization ?? null;
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const store = new SessionStore(DEFAULT_SESSION_STORAGE_KEY, {
      backingStore: mock.backingStore,
    });
    const api = createApiClient("https://api.example.test", { sessionStore: store });

    const res = await api.get<{ ok: boolean }>("/api/test");
    expect(res).toEqual({ ok: true });
    expect(seenAuth).toBe("Bearer jwt-hydrated");

    // Unavailable store throws without wiping the backing store
    const unavailableMock = createMemoryBackingStore();
    unavailableMock.data.set(
      DEFAULT_SESSION_STORAGE_KEY,
      JSON.stringify({ token: "jwt-keep", expiresAt: Date.now() + 3600_000 }),
    );
    unavailableMock.setFailGet(true);
    const blockedStore = new SessionStore(DEFAULT_SESSION_STORAGE_KEY, {
      backingStore: unavailableMock.backingStore,
    });
    const blockedApi = createApiClient("https://api.example.test", {
      sessionStore: blockedStore,
    });
    await expect(blockedApi.get("/api/test")).rejects.toThrow("Session storage unavailable.");
    expect(unavailableMock.data.has(DEFAULT_SESSION_STORAGE_KEY)).toBe(true);
  });
});
