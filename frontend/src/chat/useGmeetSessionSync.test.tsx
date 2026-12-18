// Contract for the once-per-session Google Meet sync trigger (plan §6 WP-B).
//
// The non-negotiables under test:
//
//   1. DARK IS A NO-OP — while the registry row is `coming-soon` (the entire
//      dark phase, and today's shipped state) the hook reads no connection, no
//      secret, mints no token and runs no sync, for every user;
//   2. once per session — a second trigger short-circuits on the latch;
//   3. a locked vault DEFERS silently: no throw, no prompt, no burned attempt,
//      and the next unlock retries;
//   4. abort on unmount — the mount's signal threads into the sync engine, and
//      an aborted signal stops the run before it starts;
//   5. failures stay contained — a rejecting or failing sync never propagates;
//   6. no credential material is ever logged, and the drainer's lane is not
//      touched.
//
// Logic-level throughout, no DOM harness (repo convention): fakes over the
// injected seams, and source assertions for component plumbing that cannot be
// exercised inside a bun test process — the idiom
// `useBackgroundDrain.test.tsx` / `ConnectorsCard.test.ts` established.

import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { SessionStore } from "@tinyboilerplate/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import {
  GMEET_CONNECTOR_ID,
  GOOGLE_OAUTH_REFRESH_PATH,
  GmeetSessionSync,
  hasGmeetSessionSyncRun,
  maybeStartGmeetSessionSync,
  mintGmeetAccessToken,
  resetGmeetSessionSyncForTests,
  type GmeetSessionSyncHooks,
  type GmeetSessionSyncOptions,
} from "./useGmeetSessionSync";
import { CONNECTORS } from "@/lib/connectors/registry";
import { GmeetClient } from "@/lib/connectors/gmeetClient";
import { __setInjectedBuildInfoForTests } from "@/lib/buildInfo";
import type { StoreResult } from "@/lib/connectors/connectorStore";
import {
  _resetGmeetSyncSingleFlightForTests,
  syncGoogleMeet,
  type GmeetSyncClient,
  type GmeetSyncOptions,
  type GmeetSyncResult,
  type GmeetSyncStore,
  type GmeetSyncSummary,
} from "@/lib/connectors/gmeetSync";
import { readStoredGmeetSyncLog } from "@/lib/connectors/gmeetSyncLogStore";
import { installDom } from "@/test/dom";
import type { ConnectorConnection, ConnectorDescriptor } from "@/lib/connectors/types";

// ── Fixtures ─────────────────────────────────────────────────────────

const BACKEND = "https://backend.example";
/** Obviously fake — no real credential material lives in this repo. */
const REFRESH_TOKEN = "test-refresh-token";
const ACCESS_TOKEN = "test-access-token";

const SESSION = {
  getToken: () => "session-token",
  isExpired: () => false,
  clear: () => {},
} as unknown as SessionStore;

/** The registry row, whatever its current status — read to prove the lane's id
 *  and the registry's agree, never to assert a status. The two rows below are
 *  what the behavioural tests drive, so this suite's verdicts do not move when
 *  the flip commit changes the shipped row. */
const shippedGmeetRow = CONNECTORS.find((c) => c.id === GMEET_CONNECTOR_ID)!;

/** The row BEFORE the flip — the dark phase, pinned as a fixture rather than
 *  read from the registry so the dark-safety verdicts stay assertable after the
 *  registry no longer supplies a `coming-soon` google-meet row. */
const comingSoonGmeetRow: ConnectorDescriptor = {
  ...shippedGmeetRow,
  status: "coming-soon",
  secretName: "API_KEY",
};

/** The row as it looks AFTER the flip — the only way this suite can exercise
 *  the connected path without touching the registry. */
const availableGmeetRow: ConnectorDescriptor = {
  ...shippedGmeetRow,
  status: "available",
  secretName: "REFRESH_TOKEN",
};

function connection(patch: Partial<ConnectorConnection> = {}): ConnectorConnection {
  return {
    connectorId: GMEET_CONNECTOR_ID,
    status: "connected",
    lastSyncedAt: null,
    lastSyncStatus: null,
    lastSyncError: null,
    itemCount: 0,
    ...patch,
  };
}

function syncOk(patch: Partial<GmeetSyncSummary> = {}) {
  return {
    ok: true as const,
    data: {
      windowStartIso: "2026-07-18T00:00:00.000Z",
      windowEndIso: "2026-08-17T00:00:00.000Z",
      total: 0,
      created: 0,
      updated: 0,
      skipped: 0,
      failed: 0,
      aborted: false,
      items: [],
      ...patch,
    },
  } satisfies GmeetSyncResult;
}

/**
 * A vault whose reads are COUNTED. The production gate asks whether the
 * session holds the connector keys' grant (`session` + `hasPermissions`);
 * `get` is what a real `getConnectorKey` calls, so a test that expects "zero
 * secret reads" is checking the real path.
 */
function vault(options: { unlocked: boolean; token?: string | null }) {
  let getCalls = 0;
  const tcw = {
    session: () => ({ address: "0x00000000000000000000000000000000000000a1", chainId: 1 }),
    hasPermissions: () => options.unlocked,
    secrets: {
      get: async () => {
        getCalls++;
        const token = options.token === undefined ? REFRESH_TOKEN : options.token;
        return token === null
          ? { ok: false, error: { code: "NOT_FOUND", message: "no secret" } }
          : { ok: true, data: token };
      },
    },
  } as unknown as TinyCloudWeb;
  return { tcw, getCalls: () => getCalls };
}

interface Harness {
  options: GmeetSessionSyncOptions;
  tcw: TinyCloudWeb;
  secretReads: () => number;
  connectionReads: () => number;
  mints: () => number;
  syncs: () => GmeetSyncOptions[];
}

/** The connected, unlocked, available happy path — every seam counted. */
function harness(
  overrides: {
    unlocked?: boolean;
    token?: string | null;
    connection?: ConnectorConnection | null;
    connectors?: readonly ConnectorDescriptor[];
    accessToken?: string | null;
    syncResult?: GmeetSyncResult | (() => Promise<GmeetSyncResult>);
    signal?: AbortSignal;
    hooks?: Partial<GmeetSessionSyncHooks>;
  } = {},
): Harness {
  const v = vault({ unlocked: overrides.unlocked ?? true, token: overrides.token });
  let connectionReads = 0;
  let mints = 0;
  const syncs: GmeetSyncOptions[] = [];

  const hooks: GmeetSessionSyncHooks = {
    connectors: overrides.connectors ?? [availableGmeetRow],
    getConnection: async () => {
      connectionReads++;
      const conn =
        overrides.connection === undefined ? connection() : overrides.connection;
      return { ok: true, data: conn };
    },
    mintAccessToken: async () => {
      mints++;
      return overrides.accessToken === undefined ? ACCESS_TOKEN : overrides.accessToken;
    },
    createClient: () => ({}) as never,
    runSync: async (opts) => {
      syncs.push(opts);
      const result = overrides.syncResult ?? syncOk();
      return typeof result === "function" ? await result() : result;
    },
    ...overrides.hooks,
  };

  return {
    options: {
      tcw: v.tcw,
      sessionStore: SESSION,
      backendUrl: BACKEND,
      signal: overrides.signal,
      hooks,
    },
    tcw: v.tcw,
    secretReads: v.getCalls,
    connectionReads: () => connectionReads,
    mints: () => mints,
    syncs: () => syncs,
  };
}

beforeEach(() => {
  resetGmeetSessionSyncForTests();
});

// ── 1. DARK-SAFETY (the whole dark phase) ────────────────────────────

describe("dark safety", () => {
  test("the registry carries a google-meet row for this lane to key off", () => {
    // Deliberately NOT an assertion about its status: the flip commit changes
    // that, and a suite that pinned today's value would have to move with it.
    // The dark-safety VERDICTS below are driven by `comingSoonGmeetRow`.
    expect(shippedGmeetRow.id).toBe(GMEET_CONNECTOR_ID);
    expect(shippedGmeetRow.source).toBe("google-meet");
  });

  test("an unavailable row means zero sync attempts and zero secret reads", async () => {
    const h = harness({ connectors: [comingSoonGmeetRow] });
    const outcome = await maybeStartGmeetSessionSync(h.options);
    expect(outcome).toBe("unavailable");
    expect(h.connectionReads()).toBe(0);
    expect(h.secretReads()).toBe(0);
    expect(h.mints()).toBe(0);
    expect(h.syncs()).toHaveLength(0);
    // And the session's one attempt is untouched.
    expect(hasGmeetSessionSyncRun()).toBe(false);
  });

  test("a registry with no google-meet row at all is the same no-op", async () => {
    const h = harness({ connectors: [] });
    expect(await maybeStartGmeetSessionSync(h.options)).toBe("unavailable");
    expect(h.syncs()).toHaveLength(0);
  });
});

// ── 2. Once per session ──────────────────────────────────────────────

describe("once per session", () => {
  test("the happy path runs the sync exactly once", async () => {
    const h = harness();
    expect(await maybeStartGmeetSessionSync(h.options)).toBe("synced");
    expect(h.syncs()).toHaveLength(1);
    expect(hasGmeetSessionSyncRun()).toBe(true);

    expect(await maybeStartGmeetSessionSync(h.options)).toBe("already-ran");
    expect(h.syncs()).toHaveLength(1);
    expect(h.secretReads()).toBe(1);
    expect(h.mints()).toBe(1);
  });

  test("two triggers arriving together JOIN one run — one secret read, one sync", async () => {
    const h = harness();
    const [a, b] = await Promise.all([
      maybeStartGmeetSessionSync(h.options),
      maybeStartGmeetSessionSync(h.options),
    ]);
    expect(a).toBe("synced");
    expect(b).toBe("synced");
    expect(h.syncs()).toHaveLength(1);
    expect(h.secretReads()).toBe(1);
    expect(h.mints()).toBe(1);
  });

  test("signed out is a free no-op that does not burn the attempt", async () => {
    const h = harness();
    const outcome = await maybeStartGmeetSessionSync({ ...h.options, tcw: null });
    expect(outcome).toBe("signed-out");
    expect(hasGmeetSessionSyncRun()).toBe(false);
    expect(h.syncs()).toHaveLength(0);
  });

  test("a connector that is not connected reads no secret and burns nothing", async () => {
    const h = harness({ connection: null });
    expect(await maybeStartGmeetSessionSync(h.options)).toBe("not-connected");
    expect(h.secretReads()).toBe(0);
    expect(h.syncs()).toHaveLength(0);
    expect(hasGmeetSessionSyncRun()).toBe(false);
  });

  test("a disconnected row is treated as not connected", async () => {
    const h = harness({ connection: connection({ status: "disconnected" }) });
    expect(await maybeStartGmeetSessionSync(h.options)).toBe("not-connected");
    expect(h.syncs()).toHaveLength(0);
  });
});

// ── 3. Locked vault: defer silently, stay retriable ──────────────────

describe("locked vault", () => {
  test("defers with no throw, no secret read, no request, no burned attempt", async () => {
    const h = harness({ unlocked: false });
    const outcome = await maybeStartGmeetSessionSync(h.options);
    expect(outcome).toBe("vault-locked");
    expect(h.secretReads()).toBe(0);
    expect(h.mints()).toBe(0);
    expect(h.syncs()).toHaveLength(0);
    expect(hasGmeetSessionSyncRun()).toBe(false);
  });

  test("the deferral is retriable — the next unlock runs the sync", async () => {
    const locked = harness({ unlocked: false });
    expect(await maybeStartGmeetSessionSync(locked.options)).toBe("vault-locked");

    // The same session, after the user unlocked: the latch was never burned.
    const unlocked = harness({ unlocked: true });
    expect(await maybeStartGmeetSessionSync(unlocked.options)).toBe("synced");
    expect(unlocked.syncs()).toHaveLength(1);
  });

  test("the module never reaches for the interactive unlock helper", () => {
    const source = readFileSync(join(import.meta.dir, "useGmeetSessionSync.ts"), "utf8");
    expect(source).not.toContain("unlockSecrets");
  });

  test("the session-start store gives the engine the preloaded association index and the snapshot checkpoint", () => {
    const source = readFileSync(join(import.meta.dir, "useGmeetSessionSync.ts"), "utf8");
    const store = source.slice(source.indexOf("const DEFAULT_STORE"), source.indexOf("};", source.indexOf("const DEFAULT_STORE")));
    for (const method of ["loadGmeetNotesIndex", "getDriveProgress", "putDriveProgress"]) expect(store).toContain(`  ${method},`);
  });
});

// ── 4. Abort ─────────────────────────────────────────────────────────

describe("abort", () => {
  test("an already-aborted signal stops before any credential is read", async () => {
    const controller = new AbortController();
    controller.abort();
    const h = harness({ signal: controller.signal });
    expect(await maybeStartGmeetSessionSync(h.options)).toBe("aborted");
    expect(h.secretReads()).toBe(0);
    expect(h.syncs()).toHaveLength(0);
  });

  test("the mount's signal is threaded into the sync engine", async () => {
    const controller = new AbortController();
    const h = harness({ signal: controller.signal });
    await maybeStartGmeetSessionSync(h.options);
    expect(h.syncs()[0]?.signal).toBe(controller.signal);
    // Aborting after the run started is visible to the engine's own checks.
    controller.abort();
    expect(h.syncs()[0]?.signal?.aborted).toBe(true);
  });

  test("an aborted run reports `aborted`, not a failure", async () => {
    const h = harness({ syncResult: syncOk({ aborted: true }) });
    expect(await maybeStartGmeetSessionSync(h.options)).toBe("aborted");
  });

  test("an abort landing between the mint and the client is honoured", async () => {
    const controller = new AbortController();
    const h = harness({
      signal: controller.signal,
      hooks: {
        mintAccessToken: async () => {
          controller.abort();
          return ACCESS_TOKEN;
        },
      },
    });
    expect(await maybeStartGmeetSessionSync(h.options)).toBe("aborted");
    expect(h.syncs()).toHaveLength(0);
  });
});

describe("deferred Notes (the foreground slot is held for the Meet records only)", () => {
  /** A harness that records the signal each client was built with. */
  function withClientSignals(overrides: Parameters<typeof harness>[0] = {}) {
    const clientSignals: Array<AbortSignal | undefined> = [];
    const h = harness({
      ...overrides,
      hooks: { ...overrides.hooks, createClient: (_token, _refresh, signal) => { clientSignals.push(signal); return {} as never; } },
    });
    return { h, clientSignals };
  }

  test("the session-start sync asks the engine to reconcile Notes in the background", async () => {
    const h = harness();
    await maybeStartGmeetSessionSync(h.options);
    expect(h.syncs()[0]?.deferNotes).toBe(true);
  });

  test("once the Notes are handed to the background, unmounting no longer cuts the client they run on", async () => {
    const controller = new AbortController();
    const { h, clientSignals } = withClientSignals({
      signal: controller.signal,
      syncResult: syncOk({ notesDeferred: true }),
    });
    expect(await maybeStartGmeetSessionSync(h.options)).toBe("synced");
    controller.abort();
    expect(clientSignals[0]?.aborted).toBe(false);
    // The engine still sees the mount's signal for the foreground part.
    expect(h.syncs()[0]?.signal).toBe(controller.signal);
  });

  test("until the hand-off, unmounting still stops the client", async () => {
    const controller = new AbortController();
    const release = Promise.withResolvers<void>();
    const { h, clientSignals } = withClientSignals({
      signal: controller.signal,
      syncResult: async () => { await release.promise; return syncOk({ notesDeferred: true }); },
    });
    const run = maybeStartGmeetSessionSync(h.options);
    for (let i = 0; i < 50 && clientSignals.length === 0; i++) await Promise.resolve();
    controller.abort();
    expect(clientSignals[0]?.aborted).toBe(true);
    release.resolve();
    await run;
  });
});

// ── 5. Failures stay contained ───────────────────────────────────────

describe("failures never propagate", () => {
  test("a failing sync resolves to `sync-error` instead of throwing", async () => {
    const h = harness({
      syncResult: {
        ok: false,
        error: { kind: "network", message: "Google is unreachable" },
        data: null,
      },
    });
    expect(await maybeStartGmeetSessionSync(h.options)).toBe("sync-error");
  });

  test("a REJECTING sync is caught — App never sees it", async () => {
    const h = harness({
      syncResult: () => Promise.reject(new Error("boom")),
    });
    expect(await maybeStartGmeetSessionSync(h.options)).toBe("sync-error");
  });

  test("a throwing connection read is contained", async () => {
    const h = harness({
      hooks: {
        getConnection: () => {
          throw new Error("space unreachable");
        },
      },
    });
    expect(await maybeStartGmeetSessionSync(h.options)).toBe("sync-error");
    expect(h.syncs()).toHaveLength(0);
  });

  test("a missing refresh token stops quietly after burning the attempt", async () => {
    const h = harness({ token: null });
    expect(await maybeStartGmeetSessionSync(h.options)).toBe("no-refresh-token");
    expect(h.mints()).toBe(0);
    expect(h.syncs()).toHaveLength(0);
    // A vault that holds no token will not grow one this session.
    expect(hasGmeetSessionSyncRun()).toBe(true);
  });

  test("a token that cannot be minted stops before the engine", async () => {
    const h = harness({ accessToken: null });
    expect(await maybeStartGmeetSessionSync(h.options)).toBe("token-unavailable");
    expect(h.syncs()).toHaveLength(0);
  });
});

// ── The access-token mint (the WP-A proxy) ───────────────────────────

describe("mintGmeetAccessToken", () => {
  function fetchStub(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const impl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return await handler(url, init);
    }) as unknown as typeof fetch;
    return { impl, calls };
  }

  test("POSTs the refresh token to the authed proxy and returns the access token", async () => {
    const stub = fetchStub(
      () => new Response(JSON.stringify({ access_token: ACCESS_TOKEN, expires_in: 3599 }), { status: 200 }),
    );
    const token = await mintGmeetAccessToken({
      backendUrl: BACKEND,
      sessionStore: SESSION,
      refreshToken: REFRESH_TOKEN,
      fetchImpl: stub.impl,
    });
    expect(token).toBe(ACCESS_TOKEN);
    expect(stub.calls).toHaveLength(1);
    const call = stub.calls[0]!;
    expect(call.url).toBe(`${BACKEND}${GOOGLE_OAUTH_REFRESH_PATH}`);
    expect(call.init.method).toBe("POST");
    const headers = call.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer session-token");
    // CSRF: the same header the house clients send on unsafe methods.
    expect(headers["X-Requested-With"]).toBe("XMLHttpRequest");
    expect(JSON.parse(String(call.init.body))).toEqual({ refreshToken: REFRESH_TOKEN });
  });

  test("a dark route (404), an invalid_grant (400) and a 5xx all resolve to null", async () => {
    for (const status of [404, 400, 401, 503]) {
      const stub = fetchStub(() => new Response(JSON.stringify({ error: "nope" }), { status }));
      expect(
        await mintGmeetAccessToken({
          backendUrl: BACKEND,
          sessionStore: SESSION,
          refreshToken: REFRESH_TOKEN,
          fetchImpl: stub.impl,
        }),
      ).toBeNull();
    }
  });

  test("a transport failure and malformed JSON resolve to null, never a throw", async () => {
    const boom = fetchStub(() => {
      throw new Error("offline");
    });
    expect(
      await mintGmeetAccessToken({
        backendUrl: BACKEND,
        sessionStore: SESSION,
        refreshToken: REFRESH_TOKEN,
        fetchImpl: boom.impl,
        retryDelayMs: 0,
      }),
    ).toBeNull();

    const garbage = fetchStub(() => new Response("not json", { status: 200 }));
    expect(
      await mintGmeetAccessToken({
        backendUrl: BACKEND,
        sessionStore: SESSION,
        refreshToken: REFRESH_TOKEN,
        fetchImpl: garbage.impl,
      }),
    ).toBeNull();
  });

  test("a request the network closed is sent once more, and a token from the second try is returned", async () => {
    let attempt = 0;
    const stub = fetchStub(() => {
      if (++attempt === 1) throw new TypeError("Failed to fetch");
      return new Response(JSON.stringify({ access_token: ACCESS_TOKEN }), { status: 200 });
    });
    const token = await mintGmeetAccessToken({
      backendUrl: BACKEND, sessionStore: SESSION, refreshToken: REFRESH_TOKEN, fetchImpl: stub.impl, retryDelayMs: 0,
    });
    expect(token).toBe(ACCESS_TOKEN);
    expect(stub.calls).toHaveLength(2);
  });

  test("the retry is bounded: two closed connections in a row give up with null", async () => {
    const stub = fetchStub(() => {
      throw new TypeError("Failed to fetch");
    });
    expect(await mintGmeetAccessToken({
      backendUrl: BACKEND, sessionStore: SESSION, refreshToken: REFRESH_TOKEN, fetchImpl: stub.impl, retryDelayMs: 0,
    })).toBeNull();
    expect(stub.calls).toHaveLength(2);
  });

  test("an answer is final: a 4xx or 5xx is never retried", async () => {
    for (const status of [400, 401, 404, 503]) {
      const stub = fetchStub(() => new Response("{}", { status }));
      expect(await mintGmeetAccessToken({
        backendUrl: BACKEND, sessionStore: SESSION, refreshToken: REFRESH_TOKEN, fetchImpl: stub.impl, retryDelayMs: 0,
      })).toBeNull();
      expect(stub.calls).toHaveLength(1);
    }
  });

  test("Stop during the wait before the retry sends nothing more", async () => {
    const controller = new AbortController();
    const stub = fetchStub(() => {
      queueMicrotask(() => controller.abort());
      throw new TypeError("Failed to fetch");
    });
    expect(await mintGmeetAccessToken({
      backendUrl: BACKEND, sessionStore: SESSION, refreshToken: REFRESH_TOKEN, fetchImpl: stub.impl,
      signal: controller.signal, retryDelayMs: 60_000,
    })).toBeNull();
    expect(stub.calls).toHaveLength(1);
  });

  test("a signed-out session sends no request at all", async () => {
    const stub = fetchStub(() => new Response("{}", { status: 200 }));
    const signedOut = {
      getToken: () => null,
      isExpired: () => false,
      clear: () => {},
    } as unknown as SessionStore;
    expect(
      await mintGmeetAccessToken({
        backendUrl: BACKEND,
        sessionStore: signedOut,
        refreshToken: REFRESH_TOKEN,
        fetchImpl: stub.impl,
      }),
    ).toBeNull();
    expect(stub.calls).toHaveLength(0);
  });
});

// ── The default client ───────────────────────────────────────────────

describe("default client", () => {
  test("the minted token builds a real GmeetClient handed to the engine", async () => {
    const h = harness({ hooks: { createClient: undefined } });
    expect(await maybeStartGmeetSessionSync(h.options)).toBe("synced");
    expect(h.syncs()[0]?.client).toBeInstanceOf(GmeetClient);
  });
});

// ── 6. Quiet by contract + wiring ────────────────────────────────────

describe("quiet by contract", () => {
  const read = (rel: string) => readFileSync(join(import.meta.dir, rel), "utf8");
  const source = read("useGmeetSessionSync.ts");

  test("nothing louder than a debug breadcrumb, and no credential interpolation", () => {
    expect(source).not.toContain("console.log(");
    expect(source).not.toContain("console.warn(");
    expect(source).not.toContain("console.error(");
    // No token, code or Google message body may ever reach a log line.
    expect(source).not.toContain("${refreshToken}");
    expect(source).not.toContain("${accessToken}");
    expect(source).not.toContain("error.message}");
  });

  test("it is a SEPARATE lane — the drainer is neither imported nor reused", () => {
    expect(source).not.toContain('from "./useBackgroundDrain"');
    expect(source).not.toContain("enqueueDrainWork");
    expect(source).not.toContain("backgroundSyncState");
  });

  test("the single-flight guard is the sync engine's, shared with Sync now", () => {
    expect(source).toContain("syncGoogleMeet");
  });

  test("the effect aborts its controller on unmount", () => {
    const at = source.indexOf("return () => {");
    expect(at).toBeGreaterThan(0);
    expect(source.slice(at, at + 120)).toContain("controller.abort()");
  });

  test("sign-out and an account change (a tcw-keyed cleanup) stop that account's background reconcile", () => {
    const at = source.indexOf("stopGmeetSyncForAccount(tcw)");
    expect(at).toBeGreaterThan(0);
    expect(source.slice(at, at + 80)).toContain("}, [tcw]);");
  });

  test("persisted run logs use diagnostic build provenance", () => {
    expect(source).toContain("resolveDiagnosticBuildInfo");
    expect(source).not.toContain("resolveBuildInfo(");
  });
});

describe("app wiring", () => {
  const read = (rel: string) => readFileSync(join(import.meta.dir, rel), "utf8");

  test("rendering the mount point emits nothing and starts nothing", () => {
    const tcw = vault({ unlocked: true }).tcw;
    const html = renderToStaticMarkup(
      <GmeetSessionSync tcw={tcw} sessionStore={SESSION} backendUrl={BACKEND} />,
    );
    expect(html).toBe("");
    expect(hasGmeetSessionSyncRun()).toBe(false);
  });

  test("App mounts it behind the SAME ready gate as the drainer, with shell deps", () => {
    const app = read("../App.tsx");
    const at = app.indexOf("<GmeetSessionSync");
    expect(at).toBeGreaterThan(0);
    expect(app.slice(at - 200, at)).toContain('state === "ready" && tcw &&');
    const usage = app.slice(at, app.indexOf("/>", at));
    expect(usage).toContain("tcw={tcw}");
    expect(usage).toContain("sessionStore={sessionStoreRef.current}");
    expect(usage).toContain("backendUrl={BACKEND_URL}");
    // Beside the drainer, not folded into it.
    expect(app).toContain("<BackgroundDrainer");
  });
});

describe("persisted run log provenance", () => {
  test("GmeetSessionSync persists full diagnostic build metadata on finished runs", async () => {
    class MemoryStorage implements Pick<Storage, "getItem" | "setItem" | "removeItem" | "clear" | "key" | "length"> {
      private readonly items = new Map<string, string>();
      get length() { return this.items.size; }
      clear() { this.items.clear(); }
      getItem(key: string) { return this.items.get(key) ?? null; }
      key(index: number) { return [...this.items.keys()][index] ?? null; }
      removeItem(key: string) { this.items.delete(key); }
      setItem(key: string, value: string) { this.items.set(key, value); }
    }
    const storage = new MemoryStorage();
    const restoreDom = installDom({ localStorage: storage });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    __setInjectedBuildInfoForTests({
      version: "0.30.0-beta.27",
      commit: "89936d5abcdef",
      channel: "beta",
    });
    try {
      const tcw = {
        did: "did:example:session-sync-build",
        session: () => ({ address: "0x00000000000000000000000000000000000000a1", chainId: 1 }),
        hasPermissions: () => false,
        secrets: {
          get: async () => ({ ok: false, error: { code: "DECRYPT_DENIED", message: "No grant for this secret's key" } }),
        },
      } as unknown as TinyCloudWeb;
      await act(async () => {
        root.render(
          <GmeetSessionSync
            tcw={tcw}
            sessionStore={SESSION}
            backendUrl={BACKEND}
            hooks={{ connectors: [comingSoonGmeetRow] }}
          />,
        );
      });
      await act(async () => {
        for (let i = 0; i < 20; i++) await Promise.resolve();
      });
      const ok = <T,>(data: T): StoreResult<T> => ({ ok: true, data });
      const client: GmeetSyncClient = {
        delayMs: 0,
        pace: async () => {},
        listConferenceRecords: async () => ({ ok: true, data: [] }),
        listParticipants: async () => ({ ok: true, data: [] }),
        listTranscripts: async () => ({ ok: true, data: [] }),
        listTranscriptEntries: async () => ({ ok: true, data: [] }),
      };
      const store: GmeetSyncStore = {
        isMeetingDeleted: async () => ok(false),
        deleteSourceMeeting: async () => ok(undefined),
        getConnection: async () => ok(null),
        putTranscriptBody: async () => ok(undefined),
        upsertMeeting: async () => ok({ id: "x", inserted: true, createdAt: "t" }),
        updateSyncState: async () => ok(undefined),
        countMeetings: async () => ok(0),
      };
      await syncGoogleMeet({ client, store, tcw });
      const persisted = readStoredGmeetSyncLog(tcw.did, storage);
      expect(persisted?.build).toBe("TinyCloud One 0.30.0-beta.27 · web · beta · 89936d5");
    } finally {
      await act(async () => { root.unmount(); });
      host.remove();
      __setInjectedBuildInfoForTests(null);
      _resetGmeetSyncSingleFlightForTests();
      resetGmeetSessionSyncForTests();
      restoreDom();
    }
  });
});
