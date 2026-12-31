// Express routers, cold-start hydration helper (`hydrateBotState`), and background CAS sync loop
// (`startBotStateSync`) for per-bot sovereign durable state in the owner's TinyCloud space.

import express, { Router, type RequestHandler } from "express";
import { isOwnerOnlyStateFile } from "@tinyboilerplate/core/tcap";
import {
  BotStateConflictError,
  BotStateGrantMissing,
  BotStatePermissionExpired,
  BotStatePermissionRevoked,
  BotStateStore,
  BotStateValidationError,
  isSovereignContentFile,
  type PendingStateFileInput,
} from "../bot-state.js";
import { HISTORY_BOT_KEY, historyOwner } from "../bot-history.js";
import type { Bot, BotsRegistry } from "../bots-registry.js";
import { botsServiceHeaders, enterBotsCalls, withBotsCallGate, type BotsConfig } from "./bots.js";
import { logSafeError } from "../log-safe-error.js";

type OwnerRecords = Pick<BotsRegistry, "read">;

async function siblingOf(registry: OwnerRecords, address: string, key: string): Promise<Bot | undefined> {
  if (!HISTORY_BOT_KEY.test(key)) return undefined;
  return (await registry.read(address)).bots.find(bot => bot.key === key);
}

function serviceCall(config: BotsConfig, address: string, method: string, url: string, body?: unknown) {
  const text = body === undefined ? undefined : JSON.stringify(body);
  return (config.fetchImpl ?? fetch)(url, {
    method,
    headers: botsServiceHeaders(config, historyOwner(address), method, url, text),
    body: text,
    ...(method === "GET" ? { cache: "no-store" as const } : {}),
    signal: AbortSignal.timeout(10_000),
  });
}

const MAX_GRANT_SERIALIZED_CHARS = 64 * 1024;
const MAX_GRANT_SIWE_CHARS = 8 * 1024;
const MAX_GRANT_SIGNATURE_CHARS = 4 * 1024;

function parseGrantEnvelopeBody(body: unknown): { serialized: string; siwe: string; signature: string } | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const { serialized, siwe, signature } = body as Record<string, unknown>;
  if (
    typeof serialized !== "string" || serialized.length < 1 || serialized.length > MAX_GRANT_SERIALIZED_CHARS
    || typeof siwe !== "string" || siwe.length < 1 || siwe.length > MAX_GRANT_SIWE_CHARS
    || typeof signature !== "string" || signature.length < 1 || signature.length > MAX_GRANT_SIGNATURE_CHARS
  ) {
    return undefined;
  }
  return { serialized, siwe, signature };
}

function parsePendingList(raw: unknown): PendingStateFileInput[] {
  if (!raw || typeof raw !== "object" || !Array.isArray((raw as { pending?: unknown }).pending)) return [];
  const items: PendingStateFileInput[] = [];
  for (const entry of (raw as { pending: unknown[] }).pending) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    if (
      isSovereignContentFile(obj.file)
      && !isOwnerOnlyStateFile(obj.file)
      && typeof obj.content === "string"
      && typeof obj.contentSha256 === "string"
      && typeof obj.revision === "number"
      && Number.isSafeInteger(obj.revision)
      && obj.revision >= 1
    ) {
      items.push({
        file: obj.file,
        content: obj.content,
        contentSha256: obj.contentSha256,
        revision: obj.revision,
        ...(typeof obj.updatedAt === "string" ? { updatedAt: obj.updatedAt } : {}),
      });
    }
  }
  return items;
}

/**
 * Cold-start hydration callback wired into `BotsConfig.hydrateState` when the bots supervisor answers
 * `428 { error: "state_hydration_required" }` on an empty CVM or GKE host disk.
 *
 * - Reads validated sovereign state from the owner's TinyCloud space and pushes it via signed `PUT /v1/bots/:key/state`.
 * - If no state grant exists yet (`BotStateGrantMissing`), pushes an empty hydration marker so ungranted owners
 *   continue chatting seamlessly until the client silently attenuates a grant.
 * - On `BotStatePermissionRevoked`, expired grant, or transient node failure, returns `false` (fail closed so a
 *   temporary outage or revocation never silently starts an amnesic bot).
 */
export async function hydrateBotState(
  stateStore: Pick<BotStateStore, "readState">,
  config: BotsConfig,
  address: string,
  key: string,
): Promise<boolean> {
  if (config.callGate?.stopped(address)) return false;
  const botKey = key === "main" ? undefined : key;
  try {
    let payload: { owner: string; manifest?: unknown; files: Record<string, string> };
    try {
      const state = await stateStore.readState(address, botKey);
      payload = {
        owner: state.owner,
        ...(state.manifest ? { manifest: state.manifest } : {}),
        files: state.files as Record<string, string>,
      };
    } catch (error) {
      if (error instanceof BotStateGrantMissing) {
        payload = { owner: historyOwner(address), files: {} };
      } else if (error instanceof BotStatePermissionRevoked || error instanceof BotStatePermissionExpired) {
        return false;
      } else {
        return false;
      }
    }
    if (config.callGate?.stopped(address)) return false;
    const response = await serviceCall(config, address, "PUT", `${config.serviceUrl}/v1/bots/${key}/state`, payload);
    return response.ok;
  } catch {
    return false;
  }
}

function handleStateRouteError(res: express.Response, error: unknown, fallbackError: string): void {
  if (error instanceof BotStatePermissionRevoked) {
    res.status(401).json({ error: "state_permission_revoked" });
    return;
  }
  if (error instanceof BotStatePermissionExpired) {
    res.status(401).json({ error: "state_permission_expired" });
    return;
  }
  if (error instanceof BotStateGrantMissing) {
    res.status(404).json({ error: "state_grant_missing" });
    return;
  }
  if (error instanceof BotStateValidationError) {
    res.status(error.reason === "too_large" ? 413 : 400).json({ error: error.reason });
    return;
  }
  if (error instanceof BotStateConflictError) {
    res.status(409).json({ error: "state_cas_conflict" });
    return;
  }
  if (error instanceof Error && error.message === "state_grant_rejected") {
    res.status(400).json({ error: "invalid_state_grant" });
    return;
  }
  res.status(503).json({ error: fallbackError });
}

async function handleOwnerLawsUpdate(
  stateStore: BotStateStore,
  config: BotsConfig,
  address: string,
  key: string,
  content: unknown,
  res: express.Response,
): Promise<void> {
  if (typeof content !== "string") {
    res.status(400).json({ error: "invalid_laws" });
    return;
  }
  const botKey = key === "main" ? undefined : key;
  try {
    // 1. Persist authoritatively to the owner's TinyCloud space via CAS first.
    const saved = await stateStore.writeLaws(address, content, botKey);
    // 2. Push the synced owner laws immediately to the bots service (best-effort if supervisor is cold/migrating).
    if (!config.callGate?.stopped(address)) {
      await serviceCall(config, address, "PUT", `${config.serviceUrl}/v1/bots/${key}/state/laws`, {
        content,
        syncedSha256: saved.contentSha256,
        revision: saved.revision,
        updatedAt: saved.updatedAt,
      }).catch(() => {});
    }
    res.status(200).json({
      file: saved.file,
      contentSha256: saved.contentSha256,
      revision: saved.revision,
      updatedAt: saved.updatedAt,
    });
  } catch (error) {
    handleStateRouteError(res, error, "state_laws_unavailable");
  }
}

/** Mounted at `/api/bots/state` for Main's sovereign state grant, read, and owner-only laws update. */
export function createBotStateRouter(stateStore: BotStateStore, config: BotsConfig, auth: RequestHandler) {
  const router = Router();
  router.use(auth);
  router.use((req, res, next) => {
    if (!req.user || !config.accountAllowed(req.user.address)) {
      res.status(404).end();
      return;
    }
    if (!enterBotsCalls(config, req.user.address, res)) return;
    next();
  });

  router.get("/status", (_req, res) => {
    res.json({ enabled: true, backendDid: stateStore.node.did });
  });

  router.post("/grant", express.json({ limit: "96kb" }), async (req, res) => {
    const envelope = parseGrantEnvelopeBody(req.body);
    if (!envelope) {
      res.status(400).json({ error: "invalid_state_grant" });
      return;
    }
    try {
      await stateStore.accept(req.user!.address, envelope, "main", req.user!.renewal);
      res.status(204).end();
    } catch (error) {
      console.warn(JSON.stringify({ event: "bot_state_grant_unavailable", bot: "main", ...logSafeError(error) }));
      handleStateRouteError(res, error, "state_grant_unavailable");
    }
  });

  router.get("/", async (req, res) => {
    try {
      const state = await stateStore.readState(req.user!.address, "main");
      res.json({ owner: state.owner, botId: state.botId, manifest: state.manifest ?? null, files: state.files });
    } catch (error) {
      handleStateRouteError(res, error, "state_unavailable");
    }
  });

  router.put("/laws", express.json({ limit: "32kb" }), async (req, res) => {
    await handleOwnerLawsUpdate(stateStore, config, req.user!.address, "main", req.body?.content, res);
  });

  return router;
}

/**
 * Mounted at `/api/bots/:key/state` (before `/api/bots`).
 * Supports both `"main"` and verified sibling keys owned by the authenticated caller.
 */
export function createSiblingStateRouter(
  stateStore: BotStateStore,
  config: BotsConfig,
  auth: RequestHandler,
  registry: OwnerRecords,
) {
  const router = Router({ mergeParams: true });
  router.use(auth);
  router.use((req, res, next) => {
    if (!req.user || !config.accountAllowed(req.user.address)) {
      res.status(404).end();
      return;
    }
    if (!enterBotsCalls(config, req.user.address, res)) return;
    next();
  });

  router.use(async (req, res, next) => {
    const key = String(req.params.key);
    if (key === "main") {
      res.locals.stateBotKey = "main";
      res.locals.stateBot = undefined;
      next();
      return;
    }
    let bot: Bot | undefined;
    try {
      bot = await siblingOf(registry, req.user!.address, key);
    } catch {
      res.status(503).json({ error: "state_unavailable" });
      return;
    }
    if (!bot) {
      res.status(404).end();
      return;
    }
    res.locals.stateBotKey = bot.key;
    res.locals.stateBot = bot;
    next();
  });

  router.post("/grant", express.json({ limit: "96kb" }), async (req, res) => {
    const bot = res.locals.stateBot as Bot | undefined;
    const key = res.locals.stateBotKey as string;
    if (bot?.state === "deleting") {
      res.status(409).json({ error: "bot_deleting" });
      return;
    }
    if (bot && bot.state !== "active") {
      res.status(409).json({ error: "state_not_enabled" });
      return;
    }
    const envelope = parseGrantEnvelopeBody(req.body);
    if (!envelope) {
      res.status(400).json({ error: "invalid_state_grant" });
      return;
    }
    try {
      await stateStore.accept(req.user!.address, envelope, key, req.user!.renewal);
      res.status(204).end();
    } catch (error) {
      console.warn(JSON.stringify({ event: "bot_state_grant_unavailable", bot: key === "main" ? "main" : "sibling", ...logSafeError(error) }));
      handleStateRouteError(res, error, "state_grant_unavailable");
    }
  });

  router.get("/", async (req, res) => {
    const key = res.locals.stateBotKey as string;
    try {
      const state = await stateStore.readState(req.user!.address, key);
      res.json({ owner: state.owner, botId: state.botId, manifest: state.manifest ?? null, files: state.files });
    } catch (error) {
      handleStateRouteError(res, error, "state_unavailable");
    }
  });

  router.put("/laws", express.json({ limit: "32kb" }), async (req, res) => {
    const bot = res.locals.stateBot as Bot | undefined;
    const key = res.locals.stateBotKey as string;
    if (bot && bot.state !== "active") {
      res.status(409).json({ error: "bot_not_active" });
      return;
    }
    await handleOwnerLawsUpdate(stateStore, config, req.user!.address, key, req.body?.content, res);
  });

  return router;
}

/**
 * Bounded single-flight background sync loop: polls `GET /v1/bots/:key/state/pending`, persists dirty documents
 * to the owner's TinyCloud space via CAS (`BotStateStore.persistPending`), and acknowledges via
 * `POST /v1/bots/:key/state/ack`. Stops syncing immediately on `401` grant revocation.
 */
export function startBotStateSync(
  stateStore: Pick<BotStateStore, "listGrants" | "persistPending" | "forget">,
  config: BotsConfig,
  registry?: OwnerRecords,
  options?: { intervalMs?: number },
) {
  let inFlight: Promise<void> | undefined;
  let closing = false;
  const retries = new Map<string, { failures: number; after: number }>();

  const syncBot = async (address: string, key?: string) => {
    const id = key ? `${address}/${key}` : address;
    const routeKey = key ?? "main";
    if ((retries.get(id)?.after ?? 0) > Date.now() || closing || config.callGate?.stopped(address)) return;
    const base = `${config.serviceUrl}/v1/bots/${routeKey}/state`;
    try {
      const pendingRes = await serviceCall(config, address, "GET", `${base}/pending`);
      if (!pendingRes.ok) return;
      const pending = parsePendingList(await pendingRes.json());
      if (pending.length === 0) {
        retries.delete(id);
        return;
      }
      const { acked } = await stateStore.persistPending(address, pending, key);
      if (acked.length > 0 && !closing && !config.callGate?.stopped(address)) {
        const ackRes = await serviceCall(config, address, "POST", `${base}/ack`, { acked });
        if (!ackRes.ok) throw new Error("state_ack_unavailable");
      }
      retries.delete(id);
    } catch (error) {
      if (error instanceof BotStatePermissionRevoked) {
        // Revoked grant was already removed by BotStateStore; drop retry entry and stop syncing until re-granted.
        retries.delete(id);
        return;
      }
      if (error instanceof BotStateGrantMissing || error instanceof BotStatePermissionExpired) {
        retries.delete(id);
        return;
      }
      const failures = (retries.get(id)?.failures ?? 0) + 1;
      retries.set(id, {
        failures,
        after: Date.now() + Math.min(300_000, 1000 * 2 ** Math.min(failures, 10)) * (1 + Math.random() * 0.2),
      });
    }
  };

  const runSync = async () => {
    const began = Date.now();
    const guarded = (address: string, work: () => Promise<void>) => withBotsCallGate(config, address, work, began);
    try {
      const { owners, siblings } = await stateStore.listGrants();
      for (const address of owners) {
        if (closing) break;
        await guarded(address, () => syncBot(address));
      }
      if (registry) {
        for (const { address, key } of siblings) {
          if (closing) break;
          let bot: Bot | undefined;
          try {
            bot = await siblingOf(registry, address, key);
          } catch {
            continue;
          }
          if (!bot || bot.grantClosed) {
            await stateStore.forget(address, key).catch(() => {});
            continue;
          }
          await guarded(address, () => syncBot(address, key));
        }
      }
    } catch {
      // Transient listing failure: pending state stays on the supervisor for the next sync pass.
    }
  };

  const sync = (): Promise<void> => {
    if (closing) return Promise.resolve();
    if (inFlight) return inFlight;
    const promise = runSync().finally(() => {
      if (inFlight === promise) inFlight = undefined;
    });
    inFlight = promise;
    return promise;
  };

  const timer = setInterval(() => void sync(), options?.intervalMs ?? 15_000);
  timer.unref();
  void sync();
  return {
    sync,
    stop: () => {
      closing = true;
      clearInterval(timer);
    },
  };
}
