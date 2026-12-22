import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { IDBFactory } from "fake-indexeddb";

import { restorePersistedSession, type RestoreSessionStore } from "./sessionRestore";
import { deleteReplicaDatabase, REPLICA_GATE_LOCK, REPLICATION_WIPE_PENDING_KEY } from "./replication/replicationLocalStore";
import { purgeReplicaCopyWhenOff } from "./replication/replicationOffPurge";
import { buildReplicationConfig, type ReplicationPluginLoader } from "./replication/replicationClient";
import { trackStartupPurge } from "./replication/replicationStartupPurge";

function fakeStore(): RestoreSessionStore & { cleared: number } {
  return {
    cleared: 0,
    hasSession: () => true,
    isExpired: () => false,
    getAddress: () => "0x0000000000000000000000000000000000000001",
    getToken: () => "token",
    clear() {
      this.cleared += 1;
    },
  };
}

const originals = {
  indexedDB: Object.getOwnPropertyDescriptor(globalThis, "indexedDB"),
  navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
  Worker: Object.getOwnPropertyDescriptor(globalThis, "Worker"),
  window: Object.getOwnPropertyDescriptor(globalThis, "window"),
};

function setGlobal(name: "indexedDB" | "navigator" | "Worker" | "window", value: unknown) {
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
}

function installReplicationBrowserEnv() {
  const store = new Map<string, string>();
  const localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
  setGlobal("window", { localStorage });
  setGlobal("Worker", class FakeWorker {});
  setGlobal("indexedDB", new IDBFactory());
  setGlobal("navigator", {
    userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
    userAgentData: { brands: [{ brand: "Chromium", version: "130" }] },
    maxTouchPoints: 0,
    locks: { request: async (_n: string, cb: () => unknown) => cb() },
  });
}

afterEach(() => {
  for (const [name, desc] of [
    ["indexedDB", originals.indexedDB],
    ["navigator", originals.navigator],
    ["Worker", originals.Worker],
    ["window", originals.window],
  ] as const) {
    if (desc) Object.defineProperty(globalThis, name, desc);
    else Reflect.deleteProperty(globalThis, name);
  }
});

describe("web boot restore hang regressions", () => {
  test("restorePersistedSession bounds a hanging deps.restore, preserves session, and cleans up late client", async () => {
    const store = fakeStore();
    let resolveLate!: (value: { status: string; tcw: { id: string } | null }) => void;
    const cleaned: string[] = [];

    const outcome = await restorePersistedSession(store, {
      isOffline: () => false,
      loadManifest: async () => ({}),
      deadlines: { restoreMs: 25 },
      cleanupLateRestore: (tcw) => {
        cleaned.push(tcw.id);
      },
      restore: () =>
        new Promise((resolve) => {
          resolveLate = resolve;
        }),
    });

    expect(outcome.kind).toBe("unavailable");
    expect(store.cleared).toBe(0);
    expect(cleaned).toEqual([]);

    resolveLate({ status: "restored", tcw: { id: "late-tcw" } });
    await new Promise((r) => setTimeout(r, 10));
    expect(cleaned).toEqual(["late-tcw"]);
  });

  test("deleteReplicaDatabase times out when LockManager holds REPLICA_GATE_LOCK and aborts signal", async () => {
    setGlobal("indexedDB", new IDBFactory());
    let seenLock = "";
    let aborted = false;
    setGlobal("navigator", {
      locks: {
        query: async () => ({ held: [], pending: [] }),
        request: (
          name: string,
          optsOrCb: { signal?: AbortSignal } | (() => unknown),
          maybeCb?: () => unknown,
        ) => {
          seenLock = name;
          const signal = typeof optsOrCb === "object" ? optsOrCb.signal : undefined;
          return new Promise((_, reject) => {
            if (signal) {
              signal.addEventListener("abort", () => {
                aborted = true;
                reject(new DOMException("aborted", "AbortError"));
              });
            }
            void maybeCb;
          });
        },
      },
    });

    const result = await deleteReplicaDatabase(25);
    expect(seenLock).toBe(REPLICA_GATE_LOCK);
    expect(aborted).toBe(true);
    expect(result).toEqual({ ok: false, code: "LOCK_TIMEOUT" });
  });

  test("deleteReplicaDatabase also times out with a minimal 2-arg locks mock", async () => {
    setGlobal("indexedDB", new IDBFactory());
    setGlobal("navigator", {
      locks: {
        request: (_name: string, _cb: () => unknown) => new Promise(() => {}),
      },
    });

    const result = await deleteReplicaDatabase(25);
    expect(result).toEqual({ ok: false, code: "LOCK_TIMEOUT" });
  });

  test("purgeReplicaCopyWhenOff bounds hanging lifecycle.deny and keeps wipe-pending marker", async () => {
    const data = new Map<string, string>([
      ["tinychat:replication:copy", "did:pkh:eip155:1:0xaaaa"],
      [REPLICATION_WIPE_PENDING_KEY, "1"],
    ]);
    const store = {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => { data.set(k, v); },
      removeItem: (k: string) => { data.delete(k); },
    };
    const loader: ReplicationPluginLoader = {
      registerPlugin: async () => {},
      createStorage: async () => ({
        kind: "indexeddb",
        lifecycle: {
          kind: "indexeddb",
          deny: () => new Promise(() => {}),
        },
      } as never),
    };

    const outcome = await purgeReplicaCopyWhenOff({
      store,
      loader,
      isEnabled: () => false,
      timeoutMs: 25,
    });
    expect(outcome).toEqual({ status: "failed", code: "DENY_TIMEOUT" });
    expect(data.get(REPLICATION_WIPE_PENDING_KEY)).toBe("1");
  });

  test("buildReplicationConfig returns undefined when createStorage hangs past deadline", async () => {
    installReplicationBrowserEnv();
    let enteredCreateStorage = false;
    const loader: ReplicationPluginLoader = {
      registerPlugin: async () => {},
      createStorage: () => {
        enteredCreateStorage = true;
        return new Promise(() => {});
      },
    };

    const warnings: unknown[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args); };
    let config;
    try {
      config = await buildReplicationConfig("did:pkh:eip155:1:0xbbbb", loader, false, 25);
    } finally {
      console.warn = originalWarn;
    }
    expect(enteredCreateStorage).toBe(true);
    expect(warnings.length).toBe(1);
    expect(config).toBeUndefined();
  });

  test("buildReplicationConfig returns undefined when startupPurgeSettled hangs past deadline", async () => {
    installReplicationBrowserEnv();
    let releasePurge!: () => void;
    void trackStartupPurge(new Promise<void>((resolve) => { releasePurge = resolve; }));

    let createStorageCalled = false;
    const loader: ReplicationPluginLoader = {
      registerPlugin: async () => {},
      createStorage: async () => {
        createStorageCalled = true;
        throw new Error("should not run while purge hangs");
      },
    };

    const warnings: unknown[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args); };
    let config;
    try {
      config = await buildReplicationConfig("did:pkh:eip155:1:0xcccc", loader, false, 25);
    } finally {
      console.warn = originalWarn;
      releasePurge();
    }
    expect(createStorageCalled).toBe(false);
    expect(warnings.length).toBe(1);
    expect(config).toBeUndefined();
  });

  test("App.tsx wires deadlines around capture handoff, renewal restore, and late restore cleanup", () => {
    const app = readFileSync(join(import.meta.dir, "../App.tsx"), "utf8");
    expect(app).toContain("withCaptureDeadline(captureEngineSettled())");
    expect(app).toContain("withCaptureDeadline(clearLocalResults())");
    expect(app).toContain("cleanupLateRestore: (client) => client.cleanup()");
    expect(app).toContain("caught instanceof DeadlineExceededError");
    expect(app).toContain("withDeadline(\n            RESTORE_SESSION_DEADLINE_MS");
  });
});
