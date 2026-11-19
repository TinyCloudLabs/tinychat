import express, { Router, type Request, type RequestHandler, type Response } from "express";
import { BotHistory, HistoryPermissionExpired, historyOwner } from "../bot-history.js";
import { BOT_KEY, type BotsRegistry } from "../bots-registry.js";
import { botsServiceHeaders, type BotsConfig } from "./bots.js";

/** One signed call to the bots service, bounded at 10 s. `body` is sent as JSON, exactly as signed. */
function serviceCall(config: BotsConfig, address: string, method: string, url: string, body?: unknown) {
  const text = body === undefined ? undefined : JSON.stringify(body);
  return (config.fetchImpl ?? fetch)(url, {
    method, headers: botsServiceHeaders(config, historyOwner(address), method, url, text), body: text,
    ...(method === "GET" ? { cache: "no-store" as const } : {}), signal: AbortSignal.timeout(10_000),
  });
}

/** Only mounted for the flagged history slice; the owner always comes from authentication. */
export function createBotHistoryRouter(history: BotHistory, config: BotsConfig, auth: RequestHandler) {
  const router = Router();
  router.use(auth);
  router.use((req, res, next) => {
    if (!req.user || !config.accountAllowed(req.user.address)) { res.status(404).end(); return; }
    next();
  });
  router.get("/notice", async (req, res) => {
    try {
      const response = await serviceCall(config, req.user!.address, "GET", `${config.serviceUrl}/v1/bots/main/history/notice`);
      if (!response.ok) throw new Error();
      res.json(await response.json());
    } catch { res.status(503).json({ error: "history_notice_unavailable" }); }
  });
  router.post("/notice/ack", express.json({ limit: "4kb" }), async (req, res) => {
    const receivedAt = Date.now();
    if (Object.hasOwn(req.body ?? {}, "deleteAt")) { res.status(400).json({ error: "invalid_notice_ack" }); return; }
    try {
      const response = await serviceCall(config, req.user!.address, "POST", `${config.serviceUrl}/v1/bots/main/history/notice`, { id: req.body?.id, receivedAt });
      if (!response.ok) throw new Error();
      res.json(await response.json());
    } catch { res.status(503).json({ error: "history_notice_unavailable" }); }
  });
  router.get("/status", (_req, res) => res.json({ enabled: true, backendDid: history.node.did }));
  router.post("/grant", express.json({ limit: "96kb" }), async (req, res) => {
    const { serialized, siwe, signature } = req.body ?? {};
    if (typeof serialized !== "string" || typeof siwe !== "string" || typeof signature !== "string") { res.status(400).json({ error: "invalid_history_grant" }); return; }
    try {
      const validUntil = await history.accept(req.user!.address, { serialized, siwe, signature });
      const response = await serviceCall(config, req.user!.address, "PUT", `${config.serviceUrl}/v1/bots/main/history/permission`, { validUntil });
      if (!response.ok) throw new Error();
      res.status(204).end();
    }
    catch { res.status(503).json({ error: "history_grant_unavailable" }); }
  });
  return router;
}

/**
 * A history permission for a bot other than Main. The bot's key comes from the path and is looked up in the signed-in
 * owner's own record before anything about the grant is read. Main keeps its own routes above.
 */
export function createBotKeyedHistoryRouter(opts: { history: BotHistory; config: BotsConfig; registry: BotsRegistry; auth: RequestHandler }) {
  const { history, config, registry } = opts;
  const router = Router();
  const notFound = (res: Response) => { res.status(404).json({ error: "not_found" }); };
  /**
   * Whether the caller has a bot with this key that may still be given a permission. One whose deletion has gone past
   * its working state may not, and neither may a deleted one: a node does not let the backend revoke a permission,
   * so refusing it here is what keeps one from coming back.
   */
  const accepts = async (address: string, key: string): Promise<boolean> => {
    const bot = (await registry.read(address)).bots.find(candidate => candidate.key === key);
    return bot !== undefined && !bot.grantClosed;
  };

  router.post("/:key/history/grant", opts.auth, express.json({ limit: "96kb" }), async (req, res) => {
    if (!req.user || !config.accountAllowed(req.user.address)) { res.status(404).end(); return; }
    const address = req.user.address;
    const key = req.params.key;
    // The key's form first, then the caller's own record. Nothing about the grant is read before both have passed.
    if (!BOT_KEY.test(key)) { notFound(res); return; }
    try {
      if (!(await accepts(address, key))) { notFound(res); return; }
    } catch {
      res.status(503).json({ error: "history_grant_unavailable" });
      return;
    }
    const { serialized, siwe, signature } = req.body ?? {};
    if (typeof serialized !== "string" || typeof siwe !== "string" || typeof signature !== "string") { res.status(400).json({ error: "invalid_history_grant" }); return; }
    try {
      const validUntil = await history.accept(address, { serialized, siwe, signature }, key);
      // A deletion may have closed the bot while its grant was being stored. Looked at again, a grant stored for a
      // bot that no longer accepts one is removed, and the answer is never 204.
      if (!(await accepts(address, key))) {
        await history.forget(address, key);
        notFound(res);
        return;
      }
      const response = await serviceCall(config, address, "PUT", `${config.serviceUrl}/v1/bots/${key}/history/permission`, { validUntil });
      if (!response.ok) throw new Error();
      res.status(204).end();
    } catch {
      res.status(503).json({ error: "history_grant_unavailable" });
    }
  });

  /** The caller's own bot, if it may still be given a permission; otherwise the 404 is answered here. */
  const ownBot = async (req: Request, res: Response): Promise<{ address: string; key: string } | undefined> => {
    if (!req.user || !config.accountAllowed(req.user.address)) { res.status(404).end(); return undefined; }
    const key = req.params.key ?? "";
    if (!BOT_KEY.test(key) || !(await accepts(req.user.address, key))) { notFound(res); return undefined; }
    return { address: req.user.address, key };
  };

  router.get("/:key/history/notice", opts.auth, async (req, res) => {
    try {
      const own = await ownBot(req, res);
      if (!own) return;
      const response = await serviceCall(config, own.address, "GET", `${config.serviceUrl}/v1/bots/${own.key}/history/notice`);
      if (!response.ok) throw new Error();
      res.json(await response.json());
    } catch { res.status(503).json({ error: "history_notice_unavailable" }); }
  });

  // As for Main: the time the acknowledgement is received is the backend's own, and a client's deadline is refused.
  router.post("/:key/history/notice/ack", opts.auth, express.json({ limit: "4kb" }), async (req, res) => {
    const receivedAt = Date.now();
    try {
      const own = await ownBot(req, res);
      if (!own) return;
      if (Object.hasOwn(req.body ?? {}, "deleteAt")) { res.status(400).json({ error: "invalid_notice_ack" }); return; }
      const response = await serviceCall(config, own.address, "POST", `${config.serviceUrl}/v1/bots/${own.key}/history/notice`, { id: req.body?.id, receivedAt });
      if (!response.ok) throw new Error();
      res.json(await response.json());
    } catch { res.status(503).json({ error: "history_notice_unavailable" }); }
  });
  return router;
}

/** What one pass of saving history needs. Without `registry` only Main's history is saved, as before. */
export interface BotHistoryDrainDeps {
  history: Pick<BotHistory, "owners" | "siblingGrants" | "archive" | "forget">;
  config: BotsConfig;
  registry?: Pick<BotsRegistry, "peek">;
}

/**
 * One pass: Main's waiting history for every owner, then each other bot's, each under that bot's own grant. A stored
 * grant is used only for a bot that is in its owner's record and still accepts one. `retries` holds, per bot, when a
 * bot that failed may be tried again.
 */
export async function botHistoryDrainPass(deps: BotHistoryDrainDeps, retries: Map<string, { failures: number; after: number }>, closing: () => boolean = () => false): Promise<void> {
  const { history, config, registry } = deps;
  /** One bot's waiting batches, oldest first, until none is left, one fails or 32 are done. `key` is absent for Main. */
  const drainBot = async (address: string, key?: string): Promise<void> => {
    const id = key ? `${address}/${key}` : address;
    if ((retries.get(id)?.after ?? 0) > Date.now()) return;
    const url = `${config.serviceUrl}/v1/bots/${key ?? "main"}/history`;
    for (let i = 0; i < 32 && !closing(); i++) {
      const response = await serviceCall(config, address, "GET", url);
      if (!response.ok) break;
      const { batch } = await response.json() as { batch: unknown };
      if (!batch) break;
      try {
        const receipt = await history.archive(address, batch, async staged => {
          const response = await serviceCall(config, address, "POST", url + "/stage", staged);
          if (!response.ok) throw new Error("history_stage_unavailable");
        }, key);
        const accepted = await serviceCall(config, address, "POST", url, receipt);
        if (!accepted.ok) throw new Error("history_receipt_unavailable");
        retries.delete(id);
      } catch (error) {
        if (error instanceof HistoryPermissionExpired) {
          await serviceCall(config, address, "PUT", `${url}/permission`, { expiresAt: error.expiresAt });
        }
        const failures = (retries.get(id)?.failures ?? 0) + 1;
        retries.set(id, { failures, after: Date.now() + Math.min(300_000, 1000 * 2 ** Math.min(failures, 12)) * (1 + Math.random() * 0.2) });
        break;
      } // the next pass retries the same persisted batch, never a new generation
    }
  };

  for (const address of await history.owners()) await drainBot(address);
  if (!registry) return;
  for (const { address, key } of await history.siblingGrants()) {
    if (closing()) return;
    try {
      // The key is used only if its owner's own record has it. Looking never creates a record.
      const row = await registry.peek(address);
      const bot = row?.bots.find(candidate => candidate.key === key);
      if (bot && !bot.grantClosed) {
        await drainBot(address, key);
      } else if (bot || row?.deleted.some(entry => entry.key === key)) {
        // Its deletion has gone past its working state, or it is deleted: the stored grant must not stay.
        await history.forget(address, key);
      } else {
        console.warn("[bots] a stored history grant names a bot that is not in its owner's record; it is left alone and not used");
      }
    } catch {
      // This bot, or its owner's record, could not be dealt with now. The others are still done; a later pass tries again.
    }
  }
}

/** Bounded, single-flight drain. Batches and challenges remain in the supervisor until it verifies a receipt. */
export function startBotHistoryDrain(history: BotHistory, config: BotsConfig) {
  let running = false;
  let closing = false;
  const retries = new Map<string, { failures: number; after: number }>();
  const drain = async () => {
    if (running || closing) return;
    running = true;
    try {
      for (const address of await history.owners()) {
        if ((retries.get(address)?.after ?? 0) > Date.now()) continue;
        for (let i = 0; i < 32 && !closing; i++) {
          const url = `${config.serviceUrl}/v1/bots/main/history`;
          const response = await serviceCall(config, address, "GET", url);
          if (!response.ok) break;
          const { batch } = await response.json() as { batch: unknown };
          if (!batch) break;
          try {
            const receipt = await history.archive(address, batch, async staged => {
              const response = await serviceCall(config, address, "POST", url + "/stage", staged);
              if (!response.ok) throw new Error("history_stage_unavailable");
            });
            const accepted = await serviceCall(config, address, "POST", url, receipt);
            if (!accepted.ok) throw new Error("history_receipt_unavailable");
            retries.delete(address);
          } catch (error) {
            if (error instanceof HistoryPermissionExpired) {
              await serviceCall(config, address, "PUT", `${config.serviceUrl}/v1/bots/main/history/permission`, { expiresAt: error.expiresAt });
            }
            const failures = (retries.get(address)?.failures ?? 0) + 1;
            retries.set(address, { failures, after: Date.now() + Math.min(300_000, 1000 * 2 ** Math.min(failures, 12)) * (1 + Math.random() * 0.2) });
            break;
          } // next drain retries the same persisted batch, never a new generation
        }
      }
    } catch { /* status remains pending; never advance the supervisor's receipt cursor on failure */ }
    finally { running = false; }
  };
  const timer = setInterval(() => void drain(), 10_000);
  timer.unref();
  void drain();
  return { drain, stop: () => { closing = true; clearInterval(timer); } };
}
