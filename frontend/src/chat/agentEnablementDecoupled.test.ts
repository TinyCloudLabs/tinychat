import { afterEach, describe, expect, it, vi } from "bun:test";
import { createAgentAccessController } from "./useAgentEnablement.js";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.useRealTimers();
});

function installBrowserEvents() {
  const names = ["window", "document", "BroadcastChannel"];
  const descriptors = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  const browserWindow = new EventTarget() as EventTarget & {
    navigator: { onLine: boolean };
    setTimeout: Window["setTimeout"];
    localStorage: Pick<Storage, "setItem">;
  };
  browserWindow.navigator = { onLine: true };
  browserWindow.localStorage = { setItem() {} };
  browserWindow.setTimeout = ((handler: TimerHandler, timeout?: number) =>
    globalThis.setTimeout(handler as () => void, timeout)) as Window["setTimeout"];
  const browserDocument = new EventTarget() as EventTarget & { visibilityState: DocumentVisibilityState };
  browserDocument.visibilityState = "visible";
  Object.defineProperty(globalThis, "window", { configurable: true, value: browserWindow });
  Object.defineProperty(globalThis, "document", { configurable: true, value: browserDocument });
  Object.defineProperty(globalThis, "BroadcastChannel", { configurable: true, value: undefined });
  return {
    window: browserWindow,
    document: browserDocument,
    restore() {
      for (const [name, descriptor] of descriptors) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

async function flushMicrotasks() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

describe("eliza-decoupled agent access controller", () => {
  it("makes zero GET /api/agent/session requests while inactive (Feed, Capture, Bots, Apps)", async () => {
    vi.useFakeTimers();
    const browser = installBrowserEvents();
    let probes = 0;
    globalThis.fetch = (async () => {
      probes++;
      return Response.json({ status: "none", revision: "mcp", mcp: { serviceDid: "did:key:z6MkMcp" } });
    }) as typeof fetch;
    const c = createAgentAccessController({
      backendUrl: "https://api.test",
      tcw: { address: () => "0xone" } as never,
      sessionStore: { getToken: () => "token" } as never,
      appName: "test",
      openkeyHost: "https://openkey.test",
      active: false,
    });
    const unlisten = c.listen();
    try {
      browser.window.dispatchEvent(new Event("focus"));
      browser.document.dispatchEvent(new Event("visibilitychange"));
      browser.window.dispatchEvent(new Event("online"));
      vi.advanceTimersByTime(600_000);
      await flushMicrotasks();
      expect(probes).toBe(0);

      // Activating (switching to Classic Chat or Settings) probes once.
      c.setActive(true);
      await flushMicrotasks();
      expect(probes).toBe(1);

      // Deactivating again stops all further timer/focus probes.
      c.setActive(false);
      browser.window.dispatchEvent(new Event("focus"));
      vi.advanceTimersByTime(600_000);
      await flushMicrotasks();
      expect(probes).toBe(1);
    } finally {
      unlisten();
      c.dispose();
      browser.restore();
      vi.clearAllTimers();
    }
  });

  it("stops polling completely after a 404 (disabled/non-MCP account) without retrying on timers or focus", async () => {
    vi.useFakeTimers();
    const browser = installBrowserEvents();
    let probes = 0;
    globalThis.fetch = (async () => {
      probes++;
      return new Response(JSON.stringify({ error: "agent_unavailable" }), { status: 404 });
    }) as typeof fetch;
    const c = createAgentAccessController({
      backendUrl: "https://api.test",
      tcw: { address: () => "0xone" } as never,
      sessionStore: { getToken: () => "token" } as never,
      appName: "test",
      openkeyHost: "https://openkey.test",
    });
    const unlisten = c.listen();
    try {
      await c.refresh();
      expect(probes).toBe(1);
      expect(c.getSnapshot()).toMatchObject({ capability: "unavailable", probeFailed: false });

      vi.advanceTimersByTime(600_000);
      browser.window.dispatchEvent(new Event("focus"));
      browser.document.dispatchEvent(new Event("visibilitychange"));
      await flushMicrotasks();
      expect(probes).toBe(1);
    } finally {
      unlisten();
      c.dispose();
      browser.restore();
      vi.clearAllTimers();
    }
  });

  it("never sends DELETE /api/agent/session or mints a legacy Eliza grant when mcp.serviceDid is absent", async () => {
    const methods: string[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      methods.push(init?.method ?? "GET");
      return Response.json({ status: "none", revision: "r0" });
    }) as typeof fetch;
    const c = createAgentAccessController({
      backendUrl: "https://api.test",
      tcw: { address: () => "0xone" } as never,
      sessionStore: { getToken: () => "token" } as never,
      appName: "test",
      openkeyHost: "https://openkey.test",
    });
    await c.refresh();
    await c.onEnable();
    expect(c.getSnapshot().enableError).toContain("Failed to connect private agent access");
    expect(methods).not.toContain("POST");

    await c.onDisconnect();
    expect(methods).not.toContain("DELETE");
    expect(c.getSnapshot().enableError).toContain("disconnect");
    c.dispose();
  });
});
