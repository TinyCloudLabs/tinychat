import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { pathToFileURL } from "node:url";
import { EventEmitter } from "node:events";
import type { Server } from "node:http";
import express from "express";

// TC-4416: the account erase switch (ACCOUNT_ERASE_ENABLED), through the real entry point. The harness below is the entry-point
// test's own (index-wiring.test.ts): the entry point is compiled and run with its imports replaced at the require boundary.
// replaced at the require boundary so a boot never opens a real TinyCloud connection.
const indexPath = resolve(import.meta.dir, "../index.ts");
const load = createRequire(indexPath);
const build = await Bun.build({
  entrypoints: [indexPath], target: "node", format: "cjs", external: ["*"],
  plugins: [{
    name: "isolated-index",
    setup(builder) {
      builder.onLoad({ filter: /\/index\.ts$/ }, async () => ({
        contents: (await Bun.file(indexPath).text()).replaceAll("import.meta.url", JSON.stringify(pathToFileURL(indexPath).href)) + "\nexport { main as runMain };",
        loader: "ts",
      }));
    },
  }],
});
if (!build.success) throw new Error("Cannot compile backend startup test fixture");
const compiled = await build.outputs[0]!.text();

const envBase = {
  BACKEND_PRIVATE_KEY: "test-only-private-key",
  PORT: "0",
};
const privateCloud = load("./services/private-cloud-transcription.ts");
const hosted = load("./services/assemblyai-hosted.ts");
const transcription = load("./services/transcription-api.ts");
const google = load("./services/google-oauth.ts");
const credentialStore = load("./services/credential-store.ts");
const { createApiBodyParser } = load("./body-parsing.ts");
const { createTranscriberWebhookRouter } = load("./routes/transcriber-webhook.ts");
const { createGoogleOAuthRouter, normalizeAppOrigin } = load("./routes/google-oauth.ts");
const { createServerInfoRouter } = load("./routes/server-info.ts");
const exoMailbox = load("./exo/mailbox.ts");
const exoGrant = load("./routes/exo-grant.ts");
const { ASSEMBLYAI_HOSTED_MOUNT, createAssemblyAiHostedRouter } = load("./routes/assemblyai-hosted.ts");
const { createPrivateCloudTranscriptionRouter } = load("./routes/private-cloud-transcription.ts");
const transcriberRoutes = load("./routes/transcriber.ts");
const privateCloudPurge = load("./services/private-cloud-purge.ts");
const granolaProxyModule = load("./routes/granola-proxy.ts");

interface Boot {
  url: string | null;
  logs: string[];
  exits: number[];
  signals: EventEmitter;
  server: Server | null;
  close(): Promise<void>;
}

const servers = new Set<Boot>();
afterEach(async () => {
  for (const boot of servers) await boot.close();
  servers.clear();
});

async function bootIndex(patch: Record<string, string | undefined> = {}, options: {
  stop?: Record<string, () => Promise<void>>;
  billingEvent?: (body: Buffer) => void | Promise<void>;
  onExit?: (code: number) => void;
  requestHandler?: express.RequestHandler;
  capture?: (name: string, config: Record<string, unknown>) => void;
  processLogSink?: boolean;
  realCsrf?: boolean;
  connectorControl?: object;
  erase?: { calls: string[]; unreadable?: boolean };
} = {}): Promise<Boot> {
  const env: Record<string, string | undefined> = { ...envBase, ...patch };
  const logs: string[] = [];
  const exits: number[] = [];
  const signals = new EventEmitter();
  let server: Server | null = null;
  let bootComplete = false;
  const sentinel = new Error("startup-exit-intercepted");
  const router = () => express.Router();
  const stop = options.stop ?? {};
  const expressFactory = Object.assign(() => {
    const app = express();
    const originalListen = app.listen.bind(app);
    app.listen = ((_opts: unknown, listener?: () => void) => {
      server = originalListen(0, "127.0.0.1", listener);
      return server;
    }) as typeof app.listen;
    return app;
  }, express);
  const noop = () => {};
  const auth = () => (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.headers.authorization === "Bearer test-session") {
      req.user = { address: "0x" + "a".repeat(40) };
      next();
    }
    else res.sendStatus(401);
  };
  const known: Record<string, unknown> = {
    fs: { existsSync: () => false, readFileSync: () => "{}" },
    path: load("node:path"), url: load("node:url"),
    express: expressFactory,
    cors: () => (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
    "@tinyboilerplate/server": {
      DelegationStore: class {}, DelegationCache: class {}, createNonceStore: () => ({}),
      createCsrfMiddleware: options.realCsrf
        ? load("@tinyboilerplate/server").createCsrfMiddleware
        : () => (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
      createDelegationMiddleware: () => (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
    },
    "@tinyboilerplate/core": { APP_ID: "test-backend" },
    "./startup.js": { createTinychatBackendIdentity: async () => ({ node: { kv: { list: async () => ({ data: { keys: [] } }) } }, did: "did:test:backend" }) },
    "./build-info.js": { readBackendBuildInfo: () => ({ backendRevision: "test-revision", backendVersion: "0.5.6" }) },
    "./body-parsing.js": { createApiBodyParser },
    "./request-context.js": {
      ...load("./request-context.ts"),
      createRequestContextMiddleware: () => load("./request-context.ts").createRequestContextMiddleware(
        options.processLogSink ? undefined : (event: unknown) => logs.push(JSON.stringify(event)),
      ),
    },
    "./services/transcription-api.js": {
      transcriptDeliveryConfigFromEnv: (e: object) => transcription.transcriptDeliveryConfigFromEnv(e),
      transcriptionApiConfigFromEnv: () => transcription.transcriptionApiConfigFromEnv(env),
      createTranscriptionApiClient: () => ({}),
    },
    "./services/private-cloud-transcription.js": privateCloud,
    "./routes/private-cloud-transcription.js": { createPrivateCloudTranscriptionRouter },
    "./routes/transcriber.js": transcriberRoutes,
    "./services/private-cloud-purge.js": privateCloudPurge,
    "./services/assemblyai-hosted.js": { ...hosted, HostedUploadStore: class {
      init() { return Promise.resolve(); }
      shutdown() { return stop.hosted?.() ?? Promise.resolve(); }
      dailyBytesRemaining() { return hosted.DEFAULT_DAILY_BYTES; }
      onExpireDelete() {}
    } },
    "./services/google-oauth.js": {
      googleMeetOAuthEnabled: () => google.googleMeetOAuthEnabled(env),
      googleOAuthConfigFromEnv: () => google.googleOAuthConfigFromEnv(env),
      GoogleOAuthClient: google.GoogleOAuthClient,
    },
    // Account erase wiring: every call is recorded so a switch that is off can be shown to have run none of it.
    "./services/erase-wiring.js": {
      createEraseState: () => {
        options.erase?.calls.push("state");
        return { kv: {}, store: {
          async loadTombstones() { options.erase?.calls.push("loadTombstones"); if (options.erase?.unreadable) throw new Error("synthetic"); },
          async listPending() { options.erase?.calls.push("listPending"); },
          erasedSince: () => false, isPending: () => false,
        } };
      },
      createAccountEraseService: () => {
        options.erase?.calls.push("service");
        return { start() { options.erase?.calls.push("start"); }, stop() { options.erase?.calls.push("stop"); } };
      },
    },
    "./routes/account-erase.js": { createAccountEraseRouter: () => {
      options.erase?.calls.push("router");
      const mounted = express.Router();
      mounted.post("/", (_req, res) => res.status(202).json({ mounted: true }));
      return mounted;
    } },
    "./routes/billing.js": { createBillingRouter: (config: Record<string, unknown>) => {
      options.capture?.("billing", config);
      return express.Router();
    } },
    // The REAL flag parser reads the harness env (the same contract google-oauth uses), and the
    // fallback's class-per-property stub would otherwise call a class for `granolaProxyEnabled`.
    "./routes/granola-proxy.js": {
      granolaProxyEnabled: () => granolaProxyModule.granolaProxyEnabled(env),
      createGranolaProxyRouter: router,
    },
    "./routes/google-oauth.js": {
      createGoogleOAuthRouter: (options: Parameters<typeof createGoogleOAuthRouter>[0]) => createGoogleOAuthRouter({
        ...options,
        config: google.googleOAuthConfigFromEnv(env),
      }),
      normalizeAppOrigin,
    },
    "./routes/transcriber-webhook.js": { createTranscriberWebhookRouter },
    "./services/transcript-delivery.js": {
      TranscriptDeliveryWorker: class {
        start() {}
        stop() { return stop.transcript?.() ?? Promise.resolve(); }
        hasSchemaMissing() { return false; }
        async wake() {}
      },
      WriteGovernor: class {},
    },
    "./services/calendar-autojoin-store.js": {
      TenantCoordinator: class {},
      kvCalendarAutojoinStores: () => ({ request: {}, worker: { listConnections: async () => [] } }),
    },
    "./services/credential-store.js": {
      validateCredentialCustodyConfig: (env: Record<string, string | undefined>) => credentialStore.validateCredentialCustodyConfig(env),
      CredentialStore: class {},
      KvCredentialRowStore: class {},
    },
    "./services/calendar-autojoin-connection.js": { CalendarAutojoinConnection: class {
      constructor(config: Record<string, unknown>) { options.capture?.("calendar", config); }
    } },
    "./routes/billing-webhook.js": { createBillingWebhookHandler: () => async (req: express.Request, res: express.Response) => {
      if (!Buffer.isBuffer(req.body)) return res.sendStatus(415);
      const signature = createHmac("sha256", "isolated-stripe-key").update(req.body).digest("hex");
      if (req.headers["stripe-signature"] !== signature) return res.sendStatus(401);
      await options.billingEvent?.(req.body);
      res.sendStatus(202);
    } },
    "./routes/connector-webhooks.js": {
      createConnectorPurgeRouter: load("./routes/connector-webhooks.ts").createConnectorPurgeRouter,
      createConnectorWebhookCompanionRouter: (config: Record<string, unknown>) => {
        options.capture?.("connectorWebhooks", config);
        return express.Router();
      },
      ConnectorControlStore: class {
        constructor() { if (options.connectorControl) return options.connectorControl; }
      }, ConnectorWebhookLimiters: class {
        ipPreLimiter(_req: express.Request, _res: express.Response, next: express.NextFunction) { next(); }
      },
      createConnectorWebhookParserErrorHandler: () => (error: unknown, _req: express.Request, _res: express.Response, next: express.NextFunction) => next(error),
      createConnectorWebhookHandler: () => (req: express.Request, res: express.Response) => {
        res.sendStatus(Buffer.isBuffer(req.body) ? 202 : 415);
      },
    },
    "./routes/route-unavailable.js": load("./routes/route-unavailable.ts"),
    "./services/webhook-tokens.js": { assertStrongSecret: () => {}, WebhookTokenService: class {} },
    "./routes/delegations.js": { createDelegationRouter: (config: Record<string, unknown>) => {
      options.capture?.("delegation", config);
      return router();
    } },
    "./routes/manifest.js": { createManifestRouter: () => {
      const result = express.Router();
      if (options.requestHandler) result.get("/canary/:id", options.requestHandler);
      return result;
    } },
    "./routes/server-info.js": { createServerInfoRouter },
    "./middleware/auth.js": { createAuthMiddleware: auth },
    "./rate-limits.js": { applyRateLimiters: () => ({ globalRoutes: { top: () => ({}) }, paidChatLimiter: noop }), logGlobalBucketRoutes: noop },
    // TC-1013 S4b: the real flag parser reads the harness env, so the flag is tested, not stubbed.
    "./exo/mailbox.js": { exoCapabilitiesEnabled: (env: Record<string, string | undefined>) => exoMailbox.exoCapabilitiesEnabled(env, () => {}) },
    // TC-1013 S4b: the real grant router, so a flag-on request reaches auth instead of 404.
    "./routes/exo-grant.js": { createExoGrantRouter: (config: Record<string, unknown>) => {
      options.capture?.("exoGrant", config);
      return exoGrant.createExoGrantRouter({ ...config, node: { computeDelegationCid: () => {} } } as never);
    } },
    // TC-1013 S4b: owner teardown wiring builds the grant opener at startup, outside the flag.
    "./exo/stores.js": { createOwnerGrantOpener: () => async () => null, createExoStorePorts: () => ({}) },
    // TC-1013 S4b: flag-on startup builds these; this test only checks the grant mount.
    "./exo/wake-intake.js": { WakeQueue: class WakeQueue { async drain() {} } },
    "./exo/retention-sweep.js": { startExoRetentionSweepTimer: () => ({ stop: async () => {} }) },
    "./routes/exo-mailbox.js": { createExoMailboxRouter: router },
    // TC-2808: the bots routes are off unless BOTS_* are set; this test doesn't arm them.
    "./routes/bots.js": { botsFromEnv: () => undefined, createBotsRouter: router },
    "./renewal-verify.js": { renewalVerifyConfigFromEnv: () => undefined },
    // TC-1013 S4b: startup wires the grant-holder index and tracked grant store outside the flag.
    "./exo/grant-holders.js": { GrantHolderIndex: class GrantHolderIndex { async refresh() {} }, createTrackedGrantStore: (store: unknown) => store },
    "./security.js": { applySecurityDefaults: noop },
    "./routes/nras-proxy.js": { createNrasProxyRouter: router },
    "./routes/assemblyai-hosted.js": { ASSEMBLYAI_HOSTED_MOUNT, createAssemblyAiHostedRouter, reconcileHostedJobs: async () => {} },
    "./routes/assemblyai-delete.js": { ASSEMBLYAI_DELETE_MOUNT: "/api/assemblyai/delete", createAssemblyAiDeleteRouter: router },
    "./billing/ledger-flusher.js": { LedgerFlusher: class { start() {} stop() {} } },
    "./billing/ledger-rehydrate.js": { LedgerRehydrator: class {} },
    "./services/connector-drain.js": {
      ConnectorDrainWorker: class { stop() {} },
      startConnectorQueueMaintenanceTimer: (config: Record<string, unknown>) => {
        options.capture?.("queueMaintenance", config);
        return { stop() {} };
      },
      drainIntervalFromEnv: () => 60_000,
      createWebhookConfigDirectory: noop,
      createWebhookQueueDirectory: () => async () => [],
      createWebhookPurgeLedgerDirectory: () => async () => [],
    },
    "./services/connector-queue.js": { ConnectorQueue: class {} },
    "./services/backend-storage-lane.js": { BackendStorageLane: class {} },
    "./services/transcriber-index.js": { KvJsonKv: class {}, KvTranscriberIndexStore: class {} },
    "./services/google-calendar.js": { ExternalOperationLimiter: class {}, GoogleCalendarClient: class {} },
    "./services/calendar-autojoin-worker.js": { CalendarAutojoinWorker: class { start() {} stop() { return stop.calendar?.() ?? Promise.resolve(); } } },
    "./routes/chat.js": { createChatRouter: router, defaultModel: "test-model" },
    "./agent-stream-policy.js": load("./agent-stream-policy.ts"),
    "./mcp-meetings/config.js": { mcpChatFromEnv: () => ({}) },
    "./redpill-aci.js": load("./redpill-aci.ts"),
    "./transcripts/meeting-rollout.js": load("./transcripts/meeting-rollout.ts"),
    "./local-validation.js": { localValidationFromEnv: () => false, localValidationGuard: noop },
    "./cors-origins.js": {
      appCorsOptions: () => ({ origin: [], exposedHeaders: ["Retry-After", "RateLimit", "RateLimit-Policy"] }),
      frontendOriginsFromEnv: load("./cors-origins.ts").frontendOriginsFromEnv,
    },
    "js-yaml": { load: () => ({}) },
    "@scalar/express-api-reference": { apiReference: router },
  };
  const fallback = new Proxy({}, { get: (_target, key) => {
    if (key === "__esModule") return false;
    if (typeof key === "string" && key.startsWith("create") && key.endsWith("Router")) return router;
    return class { start() {} stop() { return Promise.resolve(); } };
  } });
  const exports = {};
  const context = {
    module: { exports }, exports, Buffer, URL, Promise, setTimeout,
    setInterval: () => ({ unref() {} }),
    process: {
      env, argv: [], cwd: () => "/test-startup", on: signals.on.bind(signals),
      exit: (code: number) => {
        exits.push(code);
        options.onExit?.(code);
        if (!bootComplete) throw sentinel;
      },
    },
    console: {
      log: noop, warn: noop,
      error: (...args: unknown[]) => logs.push(args.map(arg => typeof arg === "string" ? arg : JSON.stringify(arg)).join(" ")),
    },
    require: (id: string) => id in known ? known[id] : fallback,
  };
  runInNewContext(compiled, context);
  try {
    await (context.module.exports as { runMain(): Promise<void> }).runMain();
  } catch (error) {
    if (error !== sentinel) throw error;
  }
  bootComplete = true;
  // app.listen assigns inside its callback; the compiler cannot see that mutation through VM execution.
  const listeningServer = server as Server | null;
  if (listeningServer && !listeningServer.listening) {
    const ready = Promise.withResolvers<void>();
    listeningServer.once("listening", ready.resolve);
    await ready.promise;
  }
  const address = listeningServer?.address();
  if (listeningServer && (!address || typeof address === "string")) {
    throw new Error("Isolated backend did not listen on a TCP port");
  }
  const result: Boot = {
    url: address && typeof address !== "string" ? `http://127.0.0.1:${address.port}` : null,
    server: listeningServer, logs, exits, signals,
    close: async () => {
      if (listeningServer?.listening) {
        const closed = Promise.withResolvers<void>();
        listeningServer.close(closed.resolve);
        listeningServer.closeIdleConnections();
        await closed.promise;
      }
    },
  };
  servers.add(result);
  return result;
}


const ERASE_PATH = "/api/account/erase";
const signedIn = { "content-type": "application/json", authorization: "Bearer test-session", "x-requested-with": "XMLHttpRequest" };
const callErase = (base: string) => fetch(base + ERASE_PATH, { method: "POST", headers: signedIn, body: "{}" });

async function bootWith(value: string | undefined, erase: { calls: string[]; unreadable?: boolean }) {
  let billing: Record<string, unknown> | undefined;
  const boot = await bootIndex(
    { ACCOUNT_ERASE_ENABLED: value },
    { erase, capture: (name, config) => { if (name === "billing") billing = config; } },
  );
  return { boot, billing: () => billing };
}

async function shutDown(boot: Boot) {
  boot.signals.emit("SIGTERM");
  for (let waited = 0; boot.exits.length === 0 && waited < 2000; waited += 20) await new Promise(done => setTimeout(done, 20));
  expect(boot.exits).toEqual([0]);
}

describe("account erase switch (ACCOUNT_ERASE_ENABLED), default off", () => {
  // The exact value "true" is the only way on: anything else, including a different case or a stray space, is off.
  for (const value of [undefined, "", "false", "0", "1", "yes", "on", "TRUE", "True", "true ", " true"]) {
    test(`${JSON.stringify(value)} is off: 404, no erase service, no erase read at boot, no timer, config says off`, async () => {
      const calls: string[] = [];
      // Unreadable erase rows would stop a boot that reads them; with the switch off nothing reads them.
      const { boot, billing } = await bootWith(value, { calls, unreadable: true });
      expect((await callErase(boot.url!)).status).toBe(404);
      expect(billing()?.accountEraseEnabled).toBe(false);
      await shutDown(boot);
      expect(calls).toEqual(["state"]);
    });
  }

  test("an unrouted erase path answers like any other unregistered path", async () => {
    const { boot } = await bootWith("false", { calls: [] });
    const erase = await callErase(boot.url!);
    const other = await fetch(`${boot.url}/api/account/not-a-route`, { method: "POST", headers: signedIn, body: "{}" });
    expect(erase.status).toBe(other.status);
    expect(await erase.text()).toBe((await other.text()).replace("/api/account/not-a-route", ERASE_PATH));
  });

  test("\"true\" is on: the erase rows are read before listening, the service is built and started, the route answers and stops with the process", async () => {
    const calls: string[] = [];
    const { boot, billing } = await bootWith("true", { calls });
    expect(billing()?.accountEraseEnabled).toBe(true);
    const response = await callErase(boot.url!);
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ mounted: true });
    await shutDown(boot);
    expect(calls).toEqual(["state", "loadTombstones", "listPending", "service", "router", "start", "stop"]);
  });

  test("on, a boot that cannot read the erase rows refuses to start (the existing fail-closed rule)", async () => {
    const calls: string[] = [];
    await expect(bootWith("true", { calls, unreadable: true })).rejects.toThrow("erase_tombstones_unreadable");
    expect(calls).toEqual(["state", "loadTombstones"]);
  });
});
