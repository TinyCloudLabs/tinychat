// Unit tests for the probeAgentCapability helper extracted from useAgentEnablement.
// Tests the C3 capability-off branch (404→unavailable), 401 treatment,
// network error handling, and the 200+active→enabled / 200+other→available paths.

import { afterEach, describe, expect, it, vi } from "bun:test";
import { agentAccessStatusLabel, connectErrorMessage, createAgentAccessController, probeAgentCapability, probeAgentSession } from "./useAgentEnablement.js";
import { AgentOwnerMismatchError } from "../lib/agentDelegation.js";
import type { AgentAccessController } from "./useAgentEnablement.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { AgentAccessControls } from "./AgentEnablementBanner.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

// The unconfirmed-disconnect error state as Settings renders it: an alert, and both
// actions (Connect and the Disconnect retry) offered and enabled. No wording is matched.
function expectUnconfirmedDisconnect(c: AgentAccessController) {
  const snapshot = c.getSnapshot();
  expect(snapshot.status).toBe(null);
  expect(snapshot.enableError).toBeTruthy();
  const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(AgentAccessControls, {
    ...snapshot, onEnable: c.onEnable, onDisconnect: c.onDisconnect, onDelegationError: c.onDelegationError,
  })));
  expect(html).toContain('role="alert"');
  const buttons = html.match(/<button\b[^>]*>/g) ?? [];
  expect(buttons).toHaveLength(2);
  expect(buttons.filter(tag => /\sdisabled(=""|\s|>)/.test(tag))).toEqual([]);
}

describe("probeAgentCapability", () => {
  it("returns 'unavailable' on 404 (route absent)", async () => {
    globalThis.fetch = (async () => new Response(null, { status: 404 })) as typeof fetch;
    expect(await probeAgentCapability("https://api.test", "tok")).toBe("unavailable");
  });

  it("returns 'unavailable' on other non-2xx non-401 status", async () => {
    globalThis.fetch = (async () => new Response(null, { status: 503 })) as typeof fetch;
    expect(await probeAgentCapability("https://api.test", "tok")).toBe("unavailable");
  });

  it("returns 'available' on 401 (route exists, token stale)", async () => {
    globalThis.fetch = (async () => new Response(null, { status: 401 })) as typeof fetch;
    expect(await probeAgentCapability("https://api.test", "tok")).toBe("available");
  });

  it("returns 'unavailable' on network error", async () => {
    globalThis.fetch = (async () => {
      throw new TypeError("Failed to fetch");
    }) as typeof fetch;
    expect(await probeAgentCapability("https://api.test", "tok")).toBe("unavailable");
  });

  it("returns 'enabled' on 200 with status='active'", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ status: "active", transcriptStatus: "active", revision: "r1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    expect(await probeAgentCapability("https://api.test", "tok")).toBe("enabled");
  });

  it("returns 'available' on 200 with non-active status", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ status: "none" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    expect(await probeAgentCapability("https://api.test", "tok")).toBe("available");
  });

  it("preserves an expired status so the UI can offer Reconnect", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ status: "expired" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

    expect(await probeAgentSession("https://api.test", "tok")).toEqual({
      capability: "available",
      status: "expired",
      revision: null,
      probeFailed: false,
      mcpServiceDid: undefined,
    });
  });

  it("reports the MCP service DID for an account served by the MCP, and leaves it unknown when the probe fails", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ status: "none", mcp: { serviceDid: "did:key:z6MkService" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    expect(await probeAgentSession("https://api.test", "tok")).toMatchObject({ status: "none", mcpServiceDid: "did:key:z6MkService" });

    globalThis.fetch = (async () => new Response(null, { status: 502 })) as typeof fetch;
    expect("mcpServiceDid" in (await probeAgentSession("https://api.test", "tok"))).toBe(false);
  });

  it("distinguishes a disabled route from an unhealthy backend probe", async () => {
    globalThis.fetch = (async () => new Response(null, { status: 404 })) as typeof fetch;
    expect(await probeAgentSession("https://api.test", "tok")).toMatchObject({
      capability: "unavailable",
      probeFailed: false,
    });

    globalThis.fetch = (async () => new Response(null, { status: 503 })) as typeof fetch;
    expect(await probeAgentSession("https://api.test", "tok")).toMatchObject({
      capability: "unavailable",
      probeFailed: true,
    });

    globalThis.fetch = (async () => { throw new TypeError("Failed to fetch"); }) as typeof fetch;
    expect(await probeAgentSession("https://api.test", "tok")).toMatchObject({
      capability: "unavailable",
      probeFailed: true,
    });
  });

  it("keeps 401 as a reachable route with stale credentials", async () => {
    globalThis.fetch = (async () => new Response(null, { status: 401 })) as typeof fetch;
    expect(await probeAgentSession("https://api.test", "tok")).toMatchObject({
      capability: "available",
      probeFailed: false,
    });
  });

  it("strips trailing slash from backendUrl before calling /api/agent/session", async () => {
    let calledUrl = "";
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      calledUrl = String(url);
      return new Response(JSON.stringify({ status: "none" }), { status: 200 });
    }) as typeof fetch;
    await probeAgentCapability("https://api.test/", "tok");
    expect(calledUrl).toBe("https://api.test/api/agent/session");
  });
});


function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
const MCP_SERVICE_DID = "did:key:z6MkMcpTestService";
const MCP_LISTING = [{
  cid: "MCP-TEST-GRANT",
  delegateDid: MCP_SERVICE_DID,
  status: "active",
  resources: [
    { resource: "tinycloud:pkh:eip155:1:0xone:applications/kv/xyz.tinycloud.tinychat/connectors/" },
    { resource: "tinycloud:pkh:eip155:1:0xone:applications/sql/xyz.tinycloud.tinychat/connectors" },
  ],
}];
function controller(
  mint: () => Promise<any> = async () => ({ mcp: { delegation: "t" } }),
  revoke?: (cid: string) => Promise<{ ok: boolean; data?: unknown; error?: unknown }>,
) {
  return createAgentAccessController({
    backendUrl: "https://api.test",
    tcw: {
      address: () => "0xone",
      delegations: { query: async () => ({ ok: true, data: { items: MCP_LISTING } }) },
      revokeDelegation: revoke ?? (async (cid: string) => ({ ok: true, data: { revoked: true, cid } })),
    } as never,
    sessionStore: { getToken: () => "token" } as never,
    appName: "test", openkeyHost: "https://openkey.test", _mint: mint,
  });
}
const active = { status: "active", transcriptStatus: "active", revision: "mcp", mcp: { serviceDid: MCP_SERVICE_DID } };
const disconnected = { status: "none", transcriptStatus: "none", revision: "mcp", mcp: { serviceDid: MCP_SERVICE_DID } };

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

describe("agent access connectivity monitoring", () => {
  it("shows Disconnected immediately offline and probes again online", async () => {
    vi.useFakeTimers();
    const browser = installBrowserEvents();
    let probes = 0;
    globalThis.fetch = (async () => { probes++; return Response.json(active); }) as typeof fetch;
    const c = controller();
    const unlisten = c.listen();
    try {
      await c.refresh();
      expect(c.getSnapshot().capability).toBe("enabled");
      browser.window.navigator.onLine = false;
      browser.window.dispatchEvent(new Event("offline"));
      expect(agentAccessStatusLabel(c.getSnapshot())).toBe("Disconnected");
      expect(probes).toBe(1);

      browser.window.navigator.onLine = true;
      browser.window.dispatchEvent(new Event("online"));
      await flushMicrotasks();
      expect(probes).toBe(2);
      expect(c.getSnapshot().capability).toBe("enabled");
    } finally {
      unlisten();
      c.dispose();
      browser.restore();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
  it("keeps polling when a streamed delegation error invalidates a pending probe", async () => {
    vi.useFakeTimers();
    const browser = installBrowserEvents();
    const pending = deferred<Response>();
    let probes = 0;
    globalThis.fetch = (async () => {
      probes++;
      return probes === 2 ? pending.promise : Response.json(active);
    }) as typeof fetch;
    const c = controller();
    const unlisten = c.listen();
    try {
      await c.refresh();
      vi.advanceTimersByTime(60_000);
      await flushMicrotasks();
      expect(probes).toBe(2);

      c.onDelegationError("delegation_unverified");
      expect(agentAccessStatusLabel(c.getSnapshot())).toBe("Access could not be verified");
      pending.resolve(Response.json(active));
      await flushMicrotasks();
      expect(c.getSnapshot().reconnectReason).toBe("delegation_unverified");

      vi.advanceTimersByTime(60_000);
      await flushMicrotasks();
      expect(probes).toBe(3);
      expect(c.getSnapshot().capability).toBe("enabled");
    } finally {
      unlisten();
      c.dispose();
      browser.restore();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("keeps polling when a timer tick is skipped during disconnect", async () => {
    vi.useFakeTimers();
    const browser = installBrowserEvents();
    const revocation = deferred<{ ok: boolean; data?: unknown }>();
    const revokeStarted = deferred<void>();
    let probes = 0;
    let revoked = false;
    globalThis.fetch = (async () => {
      probes++;
      // Probe 1 = initial active, probe 2 = read-back after revoke, probe 3 = next scheduled poll.
      return Response.json(probes === 2 && revoked ? disconnected : active);
    }) as typeof fetch;
    const c = controller(undefined, async (cid) => {
      revokeStarted.resolve();
      const result = await revocation.promise;
      revoked = result.ok;
      return { ...result, data: { revoked: true, cid } };
    });
    const unlisten = c.listen();
    let stopping: Promise<void> | undefined;
    try {
      await c.refresh();
      stopping = c.onDisconnect();
      await revokeStarted.promise;
      vi.advanceTimersByTime(60_000);
      await flushMicrotasks();
      expect(probes).toBe(1);

      revocation.resolve({ ok: true });
      await stopping;
      expect(probes).toBe(2);
      vi.advanceTimersByTime(60_000);
      await flushMicrotasks();
      expect(probes).toBe(3);
      expect(c.getSnapshot().capability).toBe("enabled");
    } finally {
      revocation.resolve({ ok: true });
      await stopping;
      unlisten();
      c.dispose();
      browser.restore();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });


  it("re-probes when visible and pauses its timer while hidden", async () => {
    vi.useFakeTimers();
    const browser = installBrowserEvents();
    let probes = 0;
    globalThis.fetch = (async () => { probes++; return Response.json(active); }) as typeof fetch;
    const c = controller();
    const unlisten = c.listen();
    try {
      await c.refresh();
      expect(probes).toBe(1);
      browser.document.visibilityState = "hidden";
      browser.document.dispatchEvent(new Event("visibilitychange"));
      vi.advanceTimersByTime(120_000);
      expect(probes).toBe(1);

      browser.document.visibilityState = "visible";
      browser.document.dispatchEvent(new Event("visibilitychange"));
      await flushMicrotasks();
      expect(probes).toBe(2);
      vi.advanceTimersByTime(60_000);
      expect(probes).toBe(3);
    } finally {
      unlisten();
      c.dispose();
      browser.restore();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("recovers from Agent unavailable on a backed-off visible probe", async () => {
    vi.useFakeTimers();
    const browser = installBrowserEvents();
    let probes = 0;
    globalThis.fetch = (async () => {
      probes++;
      return probes === 1 ? new Response(null, { status: 503 }) : Response.json(active);
    }) as typeof fetch;
    const c = controller();
    const unlisten = c.listen();
    try {
      await c.refresh();
      expect(agentAccessStatusLabel(c.getSnapshot())).toBe("Agent unavailable");
      vi.advanceTimersByTime(9_999);
      expect(probes).toBe(1);
      vi.advanceTimersByTime(1);
      await flushMicrotasks();
      expect(probes).toBe(2);
      expect(c.getSnapshot().capability).toBe("enabled");
      expect(agentAccessStatusLabel(c.getSnapshot())).toBe("Connected");
    } finally {
      unlisten();
      c.dispose();
      browser.restore();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("backs off consecutive failed probes and resets to one minute after recovery", async () => {
    vi.useFakeTimers();
    const browser = installBrowserEvents();
    let probes = 0;
    globalThis.fetch = (async () => {
      probes++;
      return probes < 3 ? new Response(null, { status: 503 }) : Response.json(active);
    }) as typeof fetch;
    const c = controller();
    const unlisten = c.listen();
    try {
      await c.refresh();
      vi.advanceTimersByTime(9_999);
      expect(probes).toBe(1);
      vi.advanceTimersByTime(1);
      await flushMicrotasks();
      expect(probes).toBe(2);

      vi.advanceTimersByTime(239_999);
      expect(probes).toBe(2);
      vi.advanceTimersByTime(1);
      await flushMicrotasks();
      expect(probes).toBe(3);
      expect(c.getSnapshot().capability).toBe("enabled");

      vi.advanceTimersByTime(59_999);
      expect(probes).toBe(3);
      vi.advanceTimersByTime(1);
      await flushMicrotasks();
      expect(probes).toBe(4);
    } finally {
      unlisten();
      c.dispose();
      browser.restore();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});
describe("shared private access controller", () => {
  it("coalesces immediate repeated clicks into one ceremony", async () => {
    const mint = deferred<any>(); let count = 0;
    globalThis.fetch = (async () => Response.json(active)) as typeof fetch;
    const c = controller(() => { count++; return mint.promise; });
    const first = c.onEnable(); const second = c.onEnable();
    expect(first).toBe(second);
    await Promise.resolve(); await Promise.resolve();
    mint.resolve({ version: 2, delegations: { memory: "m", transcripts: "t" } });
    await first;
    expect(count).toBe(1);
    expect(c.getSnapshot().capability).toBe("enabled");
    c.dispose();
  });

  it("disconnect invalidates a pending ceremony before its POST and keeps public routing", async () => {
    const mint = deferred<any>(); const started = deferred<void>(); let posts = 0; let revoked = false;
    globalThis.fetch = (async (_url, init) => {
      if (init?.method === "POST") posts++;
      return Response.json(revoked ? disconnected : active);
    }) as typeof fetch;
    const c = controller(() => { started.resolve(); return mint.promise; }, async (cid) => {
      revoked = true;
      return { ok: true, data: { revoked: true, cid } };
    });
    await c.refresh();
    const connecting = c.onEnable(); await started.promise;
    const stopping = c.onDisconnect();
    expect(c.privateAccessRef.current.active).toBe(false);
    expect(c.agentEnabledRef.current).toBe(true);
    await stopping;
    mint.resolve({ mcp: { delegation: "t" } });
    await connecting;
    expect(posts).toBe(0);
    expect(c.getSnapshot().capability).toBe("available");
    c.dispose();
  });

  it("gates browser private context while server replacement is pending", async () => {
    const post = deferred<Response>(); const posted = deferred<void>();
    globalThis.fetch = (async (_url, init) => {
      if (init?.method === "POST") { posted.resolve(); return post.promise; }
      return Response.json(active);
    }) as typeof fetch;
    const c = controller(); await c.refresh();
    const replacing = c.onEnable(); await posted.promise;
    expect(c.privateAccessRef.current.active).toBe(false);
    expect(c.getSnapshot().status).toBe(null);
    post.resolve(Response.json(active)); await replacing;
    expect(c.privateAccessRef.current.active).toBe(true);
    c.dispose();
  });
  it("broadcasts access invalidation before replacement and disconnect requests", async () => {
    vi.useFakeTimers();
    const names = ["window", "document", "BroadcastChannel"];
    const descriptors = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
    const messages: unknown[] = [];
    class TestBroadcastChannel {
      onmessage: ((event: MessageEvent) => void) | null = null;
      constructor(readonly name: string) {}
      postMessage(message: unknown) { messages.push(message); }
      close() {}
    }
    Object.defineProperty(globalThis, "window", { configurable: true, value: {
      navigator: { onLine: true }, setTimeout: globalThis.setTimeout,
      addEventListener() {}, removeEventListener() {},
    } });
    Object.defineProperty(globalThis, "document", { configurable: true, value: {
      addEventListener() {}, removeEventListener() {}, visibilityState: "visible",
    } });
    Object.defineProperty(globalThis, "BroadcastChannel", { configurable: true, value: TestBroadcastChannel });

    const post = deferred<Response>(); const posted = deferred<void>();
    const revocation = deferred<{ ok: boolean }>(); const revokeStarted = deferred<void>();
    let revoked = false;
    globalThis.fetch = (async (_url, init) => {
      if (init?.method === "POST") { posted.resolve(); return post.promise; }
      return Response.json(revoked ? disconnected : active);
    }) as typeof fetch;
    const c = controller(undefined, async (cid) => {
      revokeStarted.resolve();
      const result = await revocation.promise;
      revoked = result.ok;
      return { ...result, data: { revoked: true, cid } };
    });
    const unlisten = c.listen();
    try {
      await c.refresh();
      const enabling = c.onEnable();
      await posted.promise;
      expect(messages).toEqual(["changed"]);
      post.resolve(Response.json(active));
      await enabling;
      expect(messages).toEqual(["changed", "changed"]);

      const disconnecting = c.onDisconnect();
      await revokeStarted.promise;
      expect(messages).toEqual(["changed", "changed", "changed"]);
      revocation.resolve({ ok: true });
      await disconnecting;
      expect(messages).toEqual(["changed", "changed", "changed", "changed"]);
    } finally {
      unlisten();
      c.dispose();
      for (const [name, descriptor] of descriptors) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("rejects an old status response after disconnect", async () => {
    const old = deferred<Response>();
    let calls = 0;
    let revoked = false;
    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1) return old.promise;
      return Response.json(revoked ? disconnected : active);
    }) as typeof fetch;
    const c = controller(undefined, async (cid) => {
      revoked = true;
      return { ok: true, data: { revoked: true, cid } };
    });
    const pending = c.refresh(); await c.onDisconnect();
    old.resolve(Response.json(active)); await pending;
    expect(c.privateAccessRef.current.active).toBe(false);
    expect(c.getSnapshot().capability).toBe("available");
    c.dispose();
  });

  it("does not let a focus probe during disconnect restore old active access", async () => {
    const stop = deferred<{ ok: boolean }>(); let gets = 0; let revoked = false;
    globalThis.fetch = (async () => {
      gets++;
      return Response.json(revoked ? { ...disconnected, revision: "stopped" } : active);
    }) as typeof fetch;
    const c = controller(undefined, async (cid) => {
      const result = await stop.promise;
      revoked = result.ok;
      return { ...result, data: { revoked: true, cid } };
    });
    await c.refresh();
    const stopping = c.onDisconnect();
    await c.refresh();
    expect(gets).toBe(1);
    stop.resolve({ ok: true }); await stopping;
    expect(c.privateAccessRef.current.active).toBe(false);
    expect(c.getSnapshot().revision).toBe("stopped");
    c.dispose();
  });

  it("reports unknown when service does not confirm disconnect", async () => {
    globalThis.fetch = (async () => new Response(null, { status: 503 })) as typeof fetch;
    const c = controller(); await c.onDisconnect();
    expect(c.getSnapshot().status).toBe(null);
    expectUnconfirmedDisconnect(c);
    expect(c.privateAccessRef.current.active).toBe(false);
    c.dispose();
  });

  describe("Disconnect for an account served by the MCP", () => {
    const SERVICE = "did:key:z6MkMcpService";
    const resource = (service: string, path: string) => `tinycloud:pkh:eip155:1:0xone:applications/${service}/${path}`;
    const grant = (cid: string, delegateDid: string, resources: string[]) => ({ cid, delegateDid, status: "active", resources: resources.map(entry => ({ resource: entry })) });
    const listing = [
      grant("MCP-GRANT", SERVICE, [resource("kv", "xyz.tinycloud.tinychat/connectors/"), resource("sql", "xyz.tinycloud.tinychat/connectors")]),
      grant("OTHER-APP-GRANT", "did:key:z6MkOtherApp", [resource("kv", "xyz.tinycloud.tinychat/connectors/")]),
      grant("SAME-DID-OTHER-DATA", SERVICE, [resource("kv", "xyz.other.app/notes/")]),
    ];
    function mcpController(revokeOk: boolean, revoked: string[], items: unknown[] = listing, mint?: () => Promise<any>) {
      return createAgentAccessController({
        backendUrl: "https://api.test",
        tcw: {
          address: () => "0xone",
          delegations: { query: async () => ({ ok: true, data: { items } }) },
          revokeDelegation: async (cid: string) => { if (revokeOk) revoked.push(cid); return revokeOk ? { ok: true, data: { revoked: true, cid } } : { ok: false, error: { code: "x" } }; },
        } as never,
        sessionStore: { getToken: () => "token" } as never,
        appName: "test", openkeyHost: "https://openkey.test",
        ...(mint ? { _mint: mint } : {}),
      });
    }
    const mcpActive = { ...active, revision: "mcp", mcp: { serviceDid: SERVICE } };

    it("revokes only the grant to the MCP service DID over the connectors data, then shows Disconnected once the MCP agrees", async () => {
      const revoked: string[] = [];
      const methods: string[] = [];
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        methods.push(init?.method ?? "GET");
        return Response.json(revoked.length ? { status: "none", transcriptStatus: "none", revision: "mcp", mcp: { serviceDid: SERVICE } } : mcpActive);
      }) as typeof fetch;
      const c = mcpController(true, revoked); await c.refresh();
      expect(c.getSnapshot().capability).toBe("enabled");
      await c.onDisconnect();
      expect(revoked).toEqual(["MCP-GRANT"]);
      expect(methods).not.toContain("DELETE");
      expect(c.getSnapshot()).toMatchObject({ capability: "available", status: "none", enableError: null });
      expect(c.privateAccessRef.current.active).toBe(false);
      c.dispose();
    });

    it("never shows Disconnected when the revoke fails", async () => {
      globalThis.fetch = (async () => Response.json(mcpActive)) as typeof fetch;
      const c = mcpController(false, []); await c.refresh();
      await c.onDisconnect();
      expect(c.getSnapshot().status).toBe(null);
      expectUnconfirmedDisconnect(c);
      c.dispose();
    });

    it("never shows Disconnected when the MCP still reads the grant as active after the revoke", async () => {
      globalThis.fetch = (async () => Response.json(mcpActive)) as typeof fetch;
      const c = mcpController(true, []); await c.refresh();
      await c.onDisconnect();
      expect(c.getSnapshot().capability).not.toBe("enabled");
      expect(c.getSnapshot().status).toBe(null);
      expectUnconfirmedDisconnect(c);
      c.dispose();
    });

    it("does not call a connected account disconnected when no grant matched, even if the MCP then answers none", async () => {
      const revoked: string[] = [];
      let connected = true;
      globalThis.fetch = (async () => Response.json(connected ? mcpActive : { status: "none", transcriptStatus: "none", revision: "mcp", mcp: { serviceDid: SERVICE } })) as typeof fetch;
      const c = mcpController(true, revoked, [listing[1]]); await c.refresh();
      expect(c.getSnapshot().capability).toBe("enabled");
      connected = false; // an unrelated 401 now reads as none
      await c.onDisconnect();
      expect(revoked).toEqual([]);
      expect(c.getSnapshot().status).toBe(null);
      expectUnconfirmedDisconnect(c);
      c.dispose();
    });

    it("lets a connect already on the wire land before it revokes, so the new grant is revoked too", async () => {
      const post = deferred<Response>(); const posted = deferred<void>();
      const revoked: string[] = [];
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        if (init?.method === "POST") { posted.resolve(); return post.promise; }
        return Response.json(revoked.length ? { status: "none", transcriptStatus: "none", revision: "mcp", mcp: { serviceDid: SERVICE } } : mcpActive);
      }) as typeof fetch;
      const c = mcpController(true, revoked, listing, async () => ({ mcp: { delegation: "d" } })); await c.refresh();
      const connecting = c.onEnable(); await posted.promise;
      const stopping = c.onDisconnect();
      // Every step before the revoke is a resolved promise, so a revoke that did not wait for the connect would be done within these ticks.
      for (let tick = 0; tick < 50; tick++) await Promise.resolve();
      expect(revoked).toEqual([]);
      post.resolve(Response.json(mcpActive)); await connecting; await stopping;
      expect(revoked).toEqual(["MCP-GRANT"]);
      expect(c.getSnapshot()).toMatchObject({ capability: "available", status: "none" });
      c.dispose();
    });

    it("does not hang Disconnect on a connect that is still at the sign-in step and has posted nothing", async () => {
      const mint = deferred<any>(); const started = deferred<void>();
      const revoked: string[] = []; const posts: string[] = [];
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        if (init?.method === "POST") posts.push("POST");
        return Response.json(revoked.length ? { status: "none", transcriptStatus: "none", revision: "mcp", mcp: { serviceDid: SERVICE } } : mcpActive);
      }) as typeof fetch;
      const c = mcpController(true, revoked, listing, () => { started.resolve(); return mint.promise; }); await c.refresh();
      const connecting = c.onEnable(); await started.promise;
      await c.onDisconnect();
      expect(revoked).toEqual(["MCP-GRANT"]);
      expect(c.getSnapshot()).toMatchObject({ status: "none", disconnecting: false });
      mint.resolve({ mcp: { delegation: "d" } }); await connecting;
      expect(posts).toEqual([]);
      c.dispose();
    });
  });

  it("cancelled reconnect refreshes the old connected state and reports failure", async () => {
    globalThis.fetch = (async () => Response.json(active)) as typeof fetch;
    const c = controller(async () => { throw new DOMException("cancel", "NotAllowedError"); });
    await c.onEnable();
    expect(c.getSnapshot().capability).toBe("enabled");
    expect(c.getSnapshot().enableError).toContain("cancelled");
    c.dispose();
  });
});

describe("turn admission reports", () => {
  it("flips a connected browser to reconnect when a turn had no private access", async () => {
    globalThis.fetch = (async () => Response.json(active)) as typeof fetch;
    const c = controller(); await c.refresh();
    expect(c.getSnapshot().capability).toBe("enabled");
    c.onDelegationError("delegation_required");
    expect(c.getSnapshot()).toMatchObject({ capability: "available", status: "stale", reconnectReason: "delegation_required" });
    expect(c.privateAccessRef.current.active).toBe(false);
    c.dispose();
  });

  it("reports a failed check as unknown, not as an expired or missing grant", async () => {
    globalThis.fetch = (async () => Response.json(active)) as typeof fetch;
    const c = controller(); await c.refresh();
    c.onDelegationError("delegation_unverified");
    expect(c.getSnapshot()).toMatchObject({ capability: "available", status: null, reconnectReason: "delegation_unverified" });
    expect(c.privateAccessRef.current.active).toBe(false);
    // A later healthy probe clears the prompt.
    await c.refresh();
    expect(c.getSnapshot()).toMatchObject({ capability: "enabled", reconnectReason: null });
    c.dispose();
  });

  it("keeps Connect copy when the browser already knows access is off", async () => {
    globalThis.fetch = (async () => Response.json({ status: "none", revision: "r0" })) as typeof fetch;
    const c = controller(); await c.refresh();
    const before = c.privateAccessRef.current;
    c.onDelegationError("delegation_required");
    c.onDelegationError("delegation_unverified");
    expect(c.getSnapshot()).toMatchObject({ capability: "available", status: "none", reconnectReason: null });
    expect(c.privateAccessRef.current).toBe(before);
    c.onDelegationError("delegation_expired");
    expect(c.getSnapshot()).toMatchObject({ status: "expired", reconnectReason: "delegation_expired" });
    c.dispose();
  });
  it("names the server's rejection code instead of a generic Connect failure", async () => {
    for (const [code, copy] of [
      ["delegation_expiry_too_long", "device clock"],
      ["transcript_policy_exceeded", "Failed to connect private agent access (transcript_policy_exceeded)"],
    ] as const) {
      globalThis.fetch = (async (_url, init) => init?.method === "POST"
        ? Response.json({ error: code, message: "free text the UI must not echo" }, { status: 400 })
        : Response.json({ status: "none", revision: "r0" })) as typeof fetch;
      const c = controller(); await c.refresh();
      await c.onEnable();
      expect(c.getSnapshot().enableError).toContain(code);
      expect(c.getSnapshot().enableError).toContain(copy);
      expect(c.getSnapshot().enableError).not.toContain("free text");
      c.dispose();
    }
  });
});

describe("agent access status labels", () => {
  const state = { status: null, reconnectReason: null, disconnecting: false, probeFailed: false };

  it("maps each shared controller state to a visible label", () => {
    expect(agentAccessStatusLabel({ ...state, capability: "enabled", status: "active" })).toBe("Connected");
    expect(agentAccessStatusLabel({ ...state, capability: "available", status: "none" })).toBe("Disconnected");
    expect(agentAccessStatusLabel({ ...state, capability: "available", reconnectReason: "delegation_unverified" }))
      .toBe("Access could not be verified");
    expect(agentAccessStatusLabel({ ...state, capability: "unavailable", probeFailed: false })).toBe("Disconnected");
    expect(agentAccessStatusLabel({ ...state, capability: "unavailable", probeFailed: true })).toBe("Agent unavailable");
    expect(agentAccessStatusLabel({ ...state, capability: "probing" })).toBe("Checking…");
  });
});
describe("connectErrorMessage", () => {
  it("shows the wrong-key message as is", () => {
    const message = "You picked a different OpenKey key (0xbbbb…bbbb) than the one you're signed in with (0xaaaa…aaaa). To connect the agent, choose 0xaaaa…aaaa in OpenKey.";
    expect(connectErrorMessage(new AgentOwnerMismatchError(message))).toBe(message);
  });
});
