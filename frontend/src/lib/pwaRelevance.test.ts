import { afterEach, describe, expect, test } from "bun:test";

import {
  __resetPwaForTests,
  __setPwaReloadForTests,
  applyUpdate,
  checkForWebUpdate,
  getPwaState,
  watchForUpdates,
  type ServiceWorkerEnvironment,
} from "./pwa";

const webEnv: ServiceWorkerEnvironment = {
  hasServiceWorker: true,
  isCapacitorNative: false,
  isTauri: false,
  protocol: "https:",
  hostname: "tinycloud.one",
  port: "",
  dev: false,
  devEnabled: false,
};

interface MockWorker {
  state: ServiceWorkerState;
  posted: unknown[];
  postMessage: (message: unknown) => void;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
  setState: (next: ServiceWorkerState) => void;
}

function createMockWorker(initialState: ServiceWorkerState = "installing"): MockWorker {
  const listeners = new Map<string, Set<() => void>>();
  const worker: MockWorker = {
    state: initialState,
    posted: [],
    postMessage(message: unknown) {
      worker.posted.push(message);
    },
    addEventListener(type: string, listener: () => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: () => void) {
      listeners.get(type)?.delete(listener);
    },
    setState(next: ServiceWorkerState) {
      worker.state = next;
      for (const listener of [...(listeners.get("statechange") ?? [])]) {
        listener();
      }
    },
  };
  return worker;
}

interface MockSwContainer {
  controller: ServiceWorker | null;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
  emit: (type: string) => void;
}

function createMockContainer(controller: ServiceWorker | null = createMockWorker("activated") as unknown as ServiceWorker): MockSwContainer {
  const listeners = new Map<string, Set<() => void>>();
  return {
    controller,
    addEventListener(type: string, listener: () => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: () => void) {
      listeners.get(type)?.delete(listener);
    },
    emit(type: string) {
      for (const listener of [...(listeners.get(type) ?? [])]) {
        listener();
      }
    },
  };
}

interface MockRegistration {
  waiting: ServiceWorker | null;
  installing: ServiceWorker | null;
  active: ServiceWorker | null;
  update: () => Promise<void>;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
  emit: (type: string) => void;
}

function createMockRegistration(init: { waiting?: ServiceWorker | null; installing?: ServiceWorker | null } = {}): MockRegistration {
  const listeners = new Map<string, Set<() => void>>();
  return {
    waiting: init.waiting ?? null,
    installing: init.installing ?? null,
    active: null,
    async update() {},
    addEventListener(type: string, listener: () => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: () => void) {
      listeners.get(type)?.delete(listener);
    },
    emit(type: string) {
      for (const listener of [...(listeners.get(type) ?? [])]) {
        listener();
      }
    },
  };
}

const flush = async (ticks = 4) => {
  for (let i = 0; i < ticks; i++) await Promise.resolve();
};

const originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  __resetPwaForTests();
  if (originalServiceWorker) {
    Object.defineProperty(navigator, "serviceWorker", originalServiceWorker);
  } else {
    delete (navigator as { serviceWorker?: unknown }).serviceWorker;
  }
});

describe("PWA update prompt relevance", () => {
  test("ignores an existing waiting SW at startup when /version.json matches the running commit", async () => {
    const waiting = createMockWorker("installed");
    const reg = createMockRegistration({ waiting: waiting as unknown as ServiceWorker });
    const container = createMockContainer();

    cleanups.push(
      watchForUpdates(reg as unknown as ServiceWorkerRegistration, {
        serviceWorker: container,
        commit: "aaa1111",
        fetch: (async () => new Response(JSON.stringify({ commit: "aaa1111" }), { status: 200 })) as unknown as typeof fetch,
        timers: false,
      }),
    );

    await flush();
    expect(getPwaState().updateReady).toBe(false);
  });

  test("shows updateReady at startup when waiting SW exists and /version.json names a newer commit", async () => {
    const waiting = createMockWorker("installed");
    const reg = createMockRegistration({ waiting: waiting as unknown as ServiceWorker });
    const container = createMockContainer();

    cleanups.push(
      watchForUpdates(reg as unknown as ServiceWorkerRegistration, {
        serviceWorker: container,
        commit: "aaa1111",
        fetch: (async () => new Response(JSON.stringify({ commit: "bbb2222" }), { status: 200 })) as unknown as typeof fetch,
        timers: false,
      }),
    );

    await flush();
    expect(getPwaState().updateReady).toBe(true);
  });

  test("suppresses prompt on updatefound when /version.json matches the running commit", async () => {
    const installing = createMockWorker("installing");
    const reg = createMockRegistration();
    const container = createMockContainer();

    cleanups.push(
      watchForUpdates(reg as unknown as ServiceWorkerRegistration, {
        serviceWorker: container,
        commit: "aaa1111",
        fetch: (async () => new Response(JSON.stringify({ commit: "aaa1111" }), { status: 200 })) as unknown as typeof fetch,
        timers: false,
      }),
    );

    reg.installing = installing as unknown as ServiceWorker;
    reg.emit("updatefound");
    reg.waiting = installing as unknown as ServiceWorker;
    installing.setState("installed");

    await flush();
    expect(getPwaState().updateReady).toBe(false);
  });

  test("does not stick open for a transient installed -> activated worker when /version.json is unavailable", async () => {
    const installing = createMockWorker("installing");
    const reg = createMockRegistration();
    const container = createMockContainer();
    let resolveFetch!: (response: Response) => void;
    const pendingFetch = (() =>
      new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      })) as unknown as typeof fetch;

    cleanups.push(
      watchForUpdates(reg as unknown as ServiceWorkerRegistration, {
        serviceWorker: container,
        commit: "aaa1111",
        fetch: pendingFetch,
        timers: false,
      }),
    );

    reg.installing = installing as unknown as ServiceWorker;
    reg.emit("updatefound");
    reg.waiting = installing as unknown as ServiceWorker;
    installing.setState("installed");

    // Auto-activating SW transitions before /version.json finishes.
    reg.waiting = null;
    installing.setState("activating");
    installing.setState("activated");

    resolveFetch(new Response("error", { status: 503 }));
    await flush(6);
    expect(getPwaState().updateReady).toBe(false);
  });

  test("falls back to offering updateReady when waiting SW is installed and /version.json fetch fails", async () => {
    const waiting = createMockWorker("installed");
    const reg = createMockRegistration({ waiting: waiting as unknown as ServiceWorker });
    const container = createMockContainer();

    cleanups.push(
      watchForUpdates(reg as unknown as ServiceWorkerRegistration, {
        serviceWorker: container,
        commit: "aaa1111",
        fetch: (async () => {
          throw new Error("offline");
        }) as unknown as typeof fetch,
        timers: false,
      }),
    );

    await flush();
    expect(getPwaState().updateReady).toBe(true);
  });

  test("clears SW-sourced prompt when waiting worker turns redundant while offline", async () => {
    const waiting = createMockWorker("installed");
    const reg = createMockRegistration({ waiting: waiting as unknown as ServiceWorker });
    const container = createMockContainer();

    cleanups.push(
      watchForUpdates(reg as unknown as ServiceWorkerRegistration, {
        serviceWorker: container,
        commit: "aaa1111",
        fetch: (async () => {
          throw new Error("offline");
        }) as unknown as typeof fetch,
        timers: false,
      }),
    );

    await flush();
    expect(getPwaState().updateReady).toBe(true);

    reg.waiting = null;
    waiting.setState("redundant");
    await flush();
    expect(getPwaState().updateReady).toBe(false);
  });

  test("clears stale prompt when /version.json matches running commit on controllerchange or manual check", async () => {
    const waiting = createMockWorker("installed");
    const reg = createMockRegistration({ waiting: waiting as unknown as ServiceWorker });
    const container = createMockContainer();
    let deployedCommit = "bbb2222";
    const fetchMock = (async () =>
      new Response(JSON.stringify({ commit: deployedCommit }), { status: 200 })) as unknown as typeof fetch;

    cleanups.push(
      watchForUpdates(reg as unknown as ServiceWorkerRegistration, {
        serviceWorker: container,
        commit: "aaa1111",
        fetch: fetchMock,
        timers: false,
      }),
    );

    await flush();
    expect(getPwaState().updateReady).toBe(true);

    deployedCommit = "aaa1111";
    reg.waiting = null;
    container.emit("controllerchange");
    await flush();
    expect(getPwaState().updateReady).toBe(false);

    // Repeat verification via checkForWebUpdate clearing a version-sourced prompt.
    deployedCommit = "ccc3333";
    expect(await checkForWebUpdate({ env: { ...webEnv, hasServiceWorker: false }, commit: "aaa1111", fetch: fetchMock })).toBe(
      "update_available",
    );
    expect(getPwaState().updateReady).toBe(true);

    deployedCommit = "aaa1111";
    expect(await checkForWebUpdate({ env: { ...webEnv, hasServiceWorker: false }, commit: "aaa1111", fetch: fetchMock })).toBe(
      "up_to_date",
    );
    expect(getPwaState().updateReady).toBe(false);
  });

  test("keeps prompt when another tab activates SW while running commit is behind, and Reload reloads directly", async () => {
    const waiting = createMockWorker("installed");
    const reg = createMockRegistration({ waiting: waiting as unknown as ServiceWorker });
    const container = createMockContainer();
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: container });
    let reloads = 0;
    __setPwaReloadForTests(() => {
      reloads += 1;
    });

    cleanups.push(
      watchForUpdates(reg as unknown as ServiceWorkerRegistration, {
        serviceWorker: container,
        commit: "aaa1111",
        fetch: (async () => new Response(JSON.stringify({ commit: "bbb2222" }), { status: 200 })) as unknown as typeof fetch,
        timers: false,
      }),
    );

    await flush();
    expect(getPwaState().updateReady).toBe(true);

    // Another tab activated the worker, so this registration no longer has waiting.
    reg.waiting = null;
    waiting.setState("activated");
    container.controller = waiting as unknown as ServiceWorker;
    container.emit("controllerchange");
    await flush();

    expect(getPwaState().updateReady).toBe(true);
    expect(reloads).toBe(0);

    applyUpdate();
    expect(waiting.posted).toEqual([]);
    expect(reloads).toBe(1);
  });

  test("applyUpdate prefers activeRegistration.waiting, sends SKIP_WAITING, and reloads once on controllerchange", async () => {
    const staleWaiting = createMockWorker("installed");
    const freshWaiting = createMockWorker("installed");
    const reg = createMockRegistration({ waiting: staleWaiting as unknown as ServiceWorker });
    const container = createMockContainer();
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: container });
    let reloads = 0;
    __setPwaReloadForTests(() => {
      reloads += 1;
    });

    cleanups.push(
      watchForUpdates(reg as unknown as ServiceWorkerRegistration, {
        serviceWorker: container,
        commit: "aaa1111",
        fetch: (async () => new Response(JSON.stringify({ commit: "bbb2222" }), { status: 200 })) as unknown as typeof fetch,
        timers: false,
      }),
    );

    await flush();
    reg.waiting = freshWaiting as unknown as ServiceWorker;

    applyUpdate();
    expect(staleWaiting.posted).toEqual([]);
    expect(freshWaiting.posted).toEqual([{ type: "SKIP_WAITING" }]);
    expect(reloads).toBe(0);

    container.emit("controllerchange");
    freshWaiting.setState("activated");
    expect(reloads).toBe(1);
  });

  test("applyUpdate reloads once via statechange fallback if worker turns redundant before controllerchange", async () => {
    const waiting = createMockWorker("installed");
    const reg = createMockRegistration({ waiting: waiting as unknown as ServiceWorker });
    const container = createMockContainer();
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: container });
    let reloads = 0;
    __setPwaReloadForTests(() => {
      reloads += 1;
    });

    cleanups.push(
      watchForUpdates(reg as unknown as ServiceWorkerRegistration, {
        serviceWorker: container,
        commit: "aaa1111",
        fetch: (async () => new Response(JSON.stringify({ commit: "bbb2222" }), { status: 200 })) as unknown as typeof fetch,
        timers: false,
      }),
    );

    await flush();
    applyUpdate();
    expect(waiting.posted).toEqual([{ type: "SKIP_WAITING" }]);
    expect(reloads).toBe(0);

    waiting.setState("redundant");
    expect(reloads).toBe(1);

    // Later controllerchange must not double-reload.
    container.emit("controllerchange");
    expect(reloads).toBe(1);
  });

  test("ignores out-of-order /version.json responses so a slower check cannot re-enable a cleared prompt", async () => {
    const waiting = createMockWorker("installed");
    const reg = createMockRegistration({ waiting: waiting as unknown as ServiceWorker });
    const container = createMockContainer();
    const pending: Array<(response: Response) => void> = [];
    const fetchMock = (() =>
      new Promise<Response>((resolve) => {
        pending.push(resolve);
      })) as unknown as typeof fetch;

    cleanups.push(
      watchForUpdates(reg as unknown as ServiceWorkerRegistration, {
        serviceWorker: container,
        commit: "aaa1111",
        fetch: fetchMock,
        timers: false,
      }),
    );

    expect(pending).toHaveLength(1);

    // A second verification starts (via updatefound -> installed) while the first is still in flight.
    const newer = createMockWorker("installing");
    reg.installing = newer as unknown as ServiceWorker;
    reg.emit("updatefound");
    reg.waiting = newer as unknown as ServiceWorker;
    newer.setState("installed");

    expect(pending).toHaveLength(2);

    // Newer check finishes first as up_to_date.
    pending[1]!(new Response(JSON.stringify({ commit: "aaa1111" }), { status: 200 }));
    await flush();
    expect(getPwaState().updateReady).toBe(false);

    // Older slower check returns behind and must be ignored.
    pending[0]!(new Response(JSON.stringify({ commit: "bbb2222" }), { status: 200 }));
    await flush();
    expect(getPwaState().updateReady).toBe(false);
  });
});
