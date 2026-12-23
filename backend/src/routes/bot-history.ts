import express, { Router, type RequestHandler } from "express";
import type { SessionRenewal } from "@tinyboilerplate/server";
import { BotHistory, HISTORY_BOT_KEY, HistoryPermissionExpired, HistoryPermissionRevoked, historyOwner, type HistoryPermission } from "../bot-history.js";
import { HistoryKeyDescriptorExpired, HistoryKeyDescriptorRejected, isBaseKeyDescriptor } from "../bot-history-key.js";
import type { Bot, BotsRegistry } from "../bots-registry.js";
import { announceBot, botsServiceHeaders, enterBotsCalls, withBotsCallGate, type BotsConfig } from "./bots.js";
import { logSafeError } from "../log-safe-error.js";

/** What the history routes and the drain read from the registry: the owner's own record, never a key from a body. */
type OwnerRecords = Pick<BotsRegistry, "read">;

/** The owner's bot with this key when it is one of theirs other than Main; undefined for Main, a malformed or an unknown key. */
async function siblingOf(registry: OwnerRecords, address: string, key: string): Promise<Bot | undefined> {
  if (!HISTORY_BOT_KEY.test(key)) return undefined;
  return (await registry.read(address)).bots.find(bot => bot.key === key);
}

/** One signed call to the bots service, bounded at 10 s. `body` is sent as JSON, exactly as signed. */
function serviceCall(config: BotsConfig, address: string, method: string, url: string, body?: unknown) {
  const text = body === undefined ? undefined : JSON.stringify(body);
  return (config.fetchImpl ?? fetch)(url, {
    method, headers: botsServiceHeaders(config, historyOwner(address), method, url, text), body: text,
    ...(method === "GET" ? { cache: "no-store" as const } : {}), signal: AbortSignal.timeout(10_000),
  });
}

/** Keep the permission body readable by older bots. The request signature covers the query as well. */
function pushPermission(config: BotsConfig, address: string, key: string, kind: "extend" | "revoke" | "expire",
  body: { validUntil: number } | { expiresAt: number }, permission?: HistoryPermission) {
  const url = new URL(`${config.serviceUrl}/v1/bots/${key}/history/permission`);
  if (permission) {
    url.search = new URLSearchParams({ kind, cid: permission.cid, revision: String(permission.revision) }).toString();
  }
  return serviceCall(config, address, "PUT", url.href, body);
}

/** Restore only an existing node-verified delegation for this owner and bot. Never mint one here. */
export async function restoreHistoryPermission(history: Pick<BotHistory, "grantPermission">, config: BotsConfig,
  address: string, key: string): Promise<boolean> {
  try {
    const permission = await history.grantPermission(address, key);
    if (!permission || key === "main" || config.callGate?.stopped(address)) return false;
    const response = await pushPermission(config, address, key, "extend", { validUntil: permission.validUntil }, permission);
    return response.ok;
  } catch (error) {
    if (error instanceof HistoryPermissionRevoked && !config.callGate?.stopped(address)) {
      await pushPermission(config, address, key, "revoke", { expiresAt: Date.now() }, error.permission).catch(() => {});
    }
    return false;
  }
}

let replacedGrantRevokeFailures = 0;

/** `renewal` is the request's verify-renewal bearer's (`req.user.renewal`), never the body's. */
async function acceptAndPush(history: BotHistory, config: BotsConfig, address: string,
  envelope: Parameters<BotHistory["accept"]>[1], key: string, renewal: SessionRenewal | undefined,
  announceMissing?: () => Promise<boolean>) {
  const { active, replaced } = await history.accept(address, envelope, key, renewal);
  // The bot orders the two updates by revision (TC-4019), so the replaced grant's revoke runs beside the new extend.
  const retire = replaced ? history.revoke(replaced.cid).then(() => true, () => {
    console.warn(JSON.stringify({ event: "bot_history_replaced_grant_revoke_failed", count: ++replacedGrantRevokeFailures }));
    return false;
  }).then(async (revoked) => {
    if (revoked) await pushPermission(config, address, key, "revoke", { expiresAt: Date.now() }, replaced).catch(() => {});
  }) : Promise.resolve();
  const extend = () => pushPermission(config, address, key, "extend", { validUntil: active.validUntil }, active);
  let response = await extend().finally(() => retire);
  // On a replacement server the first signed call may precede the sibling's manifest.
  // Retry only that call, never the owner's grant acceptance or replacement.
  if (response.status === 404 && announceMissing && !config.callGate?.stopped(address)) {
    await response.body?.cancel();
    if (await announceMissing() && !config.callGate?.stopped(address)) response = await extend();
  }
  if (!response.ok) throw new Error("history_permission_unavailable");
}

/** Only mounted for the flagged history slice; the owner always comes from authentication. */
export function createBotHistoryRouter(history: BotHistory, config: BotsConfig, auth: RequestHandler) {
  const router = Router();
  router.use(auth);
  router.use((req, res, next) => {
    if (!req.user || !config.accountAllowed(req.user.address)) { res.status(404).end(); return; }
    if (!enterBotsCalls(config, req.user.address, res)) return;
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
  router.post("/key", express.json({ limit: "16kb" }), async (req, res) => {
    const { descriptor, descriptorSignature, signerDid, siwe, signature } = req.body ?? {};
    if (
      !descriptor || typeof descriptor !== "object" || Array.isArray(descriptor) ||
      typeof descriptorSignature !== "string" || typeof signerDid !== "string" ||
      typeof siwe !== "string" || typeof signature !== "string"
    ) {
      res.status(400).json({ error: "invalid_history_key_descriptor" });
      return;
    }
    try {
      const { address, renewal } = req.user!;
      const envelope = { descriptor, descriptorSignature, signerDid, siwe, signature };
      const validUntil = isBaseKeyDescriptor(descriptor)
        ? await history.checkBaseKeyDescriptor(address, envelope, renewal)
        : await history.acceptKeyDescriptor(address, envelope, renewal);
      res.status(200).json({ validUntil });
    } catch (error) {
      if (error instanceof HistoryKeyDescriptorRejected) {
        const conflict = ["history_key_version_downgrade", "history_key_mismatch", "history_key_descriptor_stale", "history_key_descriptor_conflict"].includes(error.reason);
        res.status(conflict ? 409 : 400).json({ error: error.reason });
        return;
      }
      if (error instanceof HistoryKeyDescriptorExpired) {
        res.status(400).json({ error: error.message });
        return;
      }
      res.status(503).json({ error: "history_key_descriptor_unavailable" });
    }
  });
  router.post("/grant", express.json({ limit: "96kb" }), async (req, res) => {
    const { serialized, siwe, signature } = req.body ?? {};
    if (typeof serialized !== "string" || typeof siwe !== "string" || typeof signature !== "string") { res.status(400).json({ error: "invalid_history_grant" }); return; }
    try {
      await acceptAndPush(history, config, req.user!.address, { serialized, siwe, signature }, "main", req.user!.renewal);
      res.status(204).end();
    }
    catch (error) {
      console.warn(JSON.stringify({ event: "bot_history_grant_unavailable", bot: "main", ...logSafeError(error) }));
      res.status(503).json({ error: "history_grant_unavailable" });
    }
  });
  return router;
}

/**
 * History for a bot other than Main, at /api/bots/:key/history. Only mounted with Main's. The owner comes from
 * authentication and the key from the URL, checked against that owner's record; the body names neither.
 */
export function createSiblingHistoryRouter(history: BotHistory, config: BotsConfig, auth: RequestHandler, registry: OwnerRecords) {
  const router = Router({ mergeParams: true });
  router.use(auth);
  router.use((req, res, next) => {
    if (!req.user || !config.accountAllowed(req.user.address)) { res.status(404).end(); return; }
    if (!enterBotsCalls(config, req.user.address, res)) return;
    next();
  });
  // A malformed key, "main", an unknown key and another owner's key all get the same empty 404.
  router.use(async (req, res, next) => {
    let bot: Bot | undefined;
    try { bot = await siblingOf(registry, req.user!.address, String(req.params.key)); }
    catch { res.status(503).json({ error: req.path === "/grant" ? "history_grant_unavailable" : "history_notice_unavailable" }); return; }
    if (!bot) { res.status(404).end(); return; }
    res.locals.historyBot = bot;
    next();
  });
  const botOf = (res: express.Response) => res.locals.historyBot as Bot;
  router.get("/notice", async (req, res) => {
    try {
      const response = await serviceCall(config, req.user!.address, "GET", `${config.serviceUrl}/v1/bots/${botOf(res).key}/history/notice`);
      if (!response.ok) throw new Error();
      res.json(await response.json());
    } catch { res.status(503).json({ error: "history_notice_unavailable" }); }
  });
  router.post("/notice/ack", express.json({ limit: "4kb" }), async (req, res) => {
    const receivedAt = Date.now();
    if (Object.hasOwn(req.body ?? {}, "deleteAt")) { res.status(400).json({ error: "invalid_notice_ack" }); return; }
    try {
      const response = await serviceCall(config, req.user!.address, "POST", `${config.serviceUrl}/v1/bots/${botOf(res).key}/history/notice`, { id: req.body?.id, receivedAt });
      if (!response.ok) throw new Error();
      res.json(await response.json());
    } catch { res.status(503).json({ error: "history_notice_unavailable" }); }
  });
  router.post("/grant", express.json({ limit: "96kb" }), async (req, res) => {
    const bot = botOf(res);
    // A bot being deleted takes no new permission; its notice and acknowledgement go on until it is gone.
    if (bot.state === "deleting") { res.status(409).json({ error: "bot_deleting" }); return; }
    if (bot.state !== "active" || bot.environment !== "private" || config.environment === "regular") {
      res.status(409).json({ error: "history_not_enabled" }); return;
    }
    const { serialized, siwe, signature } = req.body ?? {};
    if (typeof serialized !== "string" || typeof siwe !== "string" || typeof signature !== "string") { res.status(400).json({ error: "invalid_history_grant" }); return; }
    try {
      const { address, renewal } = req.user!;
      // The first grant changes which messages the supervisor lists. A legacy bot
      // may renew only an existing permission verified at its owner's node.
      if (bot.archiveHistory !== true) {
        const existing = await history.grantPermission(address, bot.key).catch((error: unknown) => {
          if (error instanceof HistoryPermissionRevoked || (error instanceof Error && error.message === "history_grant_missing")) return undefined;
          throw error;
        });
        if (!existing) { res.status(409).json({ error: "history_not_enabled" }); return; }
      }
      // The delegation must name this bot's own directory, so a grant made for one bot cannot be stored for another.
      await acceptAndPush(history, config, address, { serialized, siwe, signature }, bot.key, renewal, async () => {
        const row = await registry.read(address);
        const current = row.bots.find(entry => entry.key === bot.key);
        if (current?.state !== "active" || current.environment !== "private" || current.archiveHistory !== bot.archiveHistory ||
          config.callGate?.stopped(address)) return false;
        return announceBot(config, address, bot.key, "active", row.seq);
      });
      res.status(204).end();
    }
    catch (error) {
      console.warn(JSON.stringify({ event: "bot_history_grant_unavailable", bot: "sibling", ...logSafeError(error) }));
      res.status(503).json({ error: "history_grant_unavailable" });
    }
  });
  return router;
}

/**
 * How often a live bot's grant is sent to the bots service again. The service keeps a grant for a bot that has not run
 * yet in memory only, so one lost to a restart there is restored by the next send.
 */
export const GRANT_RESEND_MS = 300_000;

/**
 * Bounded, single-flight drain. Batches and challenges remain in the supervisor until it verifies a receipt.
 * Main's grants first, then, with a registry, each other bot's under its own grant once the owner's record still holds it.
 */
export function startBotHistoryDrain(history: BotHistory, config: BotsConfig, registry?: Pick<BotsRegistry, "read" | "oweRevoke">) {
  let running = false;
  let closing = false;
  const retries = new Map<string, { failures: number; after: number }>();
  /** Bots whose batch found no usable key descriptor in this pass. */
  let waitingForKey = 0;
  /** Up to 32 batches of one bot. `key` names a bot other than Main; Main's calls are the ones it always made. */
  const drainBot = async (address: string, key?: string) => {
    const id = key ? `${address}/${key}` : address;
    const url = `${config.serviceUrl}/v1/bots/${key ?? "main"}/history`;
    for (let i = 0; i < 32 && !closing && !config.callGate?.stopped(address); i++) {
      const response = await serviceCall(config, address, "GET", url);
      if (!response.ok) break;
      const { batch, needsGrantTag } = await response.json() as { batch: unknown; needsGrantTag?: boolean };
      if (i === 0 && key === undefined && needsGrantTag === true) {
        // Main's journal asks for its tag until a signed update reaches disk.
        try {
          const permission = await history.grantPermission(address);
          if (permission) await pushPermission(config, address, "main", "extend", { validUntil: permission.validUntil }, permission);
        } catch { /* read the journal's request again on the next pass */ }
      }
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
          await pushPermission(config, address, key ?? "main", "expire", { expiresAt: error.expiresAt }, error.permission);
        } else if (error instanceof HistoryPermissionRevoked) {
          await pushPermission(config, address, key ?? "main", "revoke", { expiresAt: Date.now() }, error.permission);
        }
        if (error instanceof Error && error.message === "history_recipient_unavailable") waitingForKey++;
        const failures = (retries.get(id)?.failures ?? 0) + 1;
        retries.set(id, { failures, after: Date.now() + Math.min(300_000, 1000 * 2 ** Math.min(failures, 12)) * (1 + Math.random() * 0.2) });
        break;
      } // next drain retries the same persisted batch, never a new generation
    }
  };
  const resendAt = new Map<string, number>();
  /** Recheck at the node even when there are no batches, and restore a sibling's in-memory permission. */
  const checkGrant = async (address: string, key: string) => {
    const id = `${address}/${key}`;
    const due = resendAt.get(id);
    if (due === undefined) { resendAt.set(id, Date.now() + GRANT_RESEND_MS); return; }
    if (due > Date.now()) return;
    resendAt.set(id, Date.now() + GRANT_RESEND_MS);
    await restoreHistoryPermission(history, config, address, key);
  };
  const drain = async () => {
    if (running || closing) return;
    running = true;
    waitingForKey = 0;
    // The lists below are read once. An address erased after this pass began is left alone, as is one being erased.
    const began = Date.now();
    const guarded = (address: string, work: () => Promise<void>) => withBotsCallGate(config, address, work, began);
    try {
      const { owners, siblings } = await history.listGrants();
      for (const address of owners) {
        await guarded(address, async () => {
          await checkGrant(address, "main");
          if ((retries.get(address)?.after ?? 0) <= Date.now()) await drainBot(address);
        });
      }
      if (registry) {
        for (const { address, key } of siblings) {
          if (closing) break;
          let bot: Bot | undefined;
          try { bot = await siblingOf(registry, address, key); } catch { continue; } // the record is read again next pass
          // A bot that is gone, or whose deletion has closed its permission, never has its grant used; Main's never stands in.
          if (!bot || bot.grantClosed) {
            // Its grant is removed only once its delegation is owed in the owner's record, for the owner's browser to
            // revoke: a node refuses a revocation from the backend. A key the record never held has nowhere to owe it and
            // was never this owner's bot, so its grant is removed as well. While another delegation is owed for the bot,
            // the grant stays stored and unused, and is looked at again on the next pass.
            try {
              const cid = await history.storedGrantCid(address, key);
              const owed = cid === undefined ? "owed" : await registry.oweRevoke(address, key, cid);
              if (owed === "owed" || owed === "unknown") await history.forget(address, key);
            } catch { /* tried again on a later pass */ }
            continue;
          }
          await guarded(address, async () => {
            await checkGrant(address, key);
            if ((retries.get(`${address}/${key}`)?.after ?? 0) <= Date.now()) await drainBot(address, key);
          });
        }
      }
    } catch { /* status remains pending; never advance the supervisor's receipt cursor on failure */ }
    finally {
      running = false;
      if (waitingForKey > 0) console.warn(JSON.stringify({ event: "bot_history_key_waiting", count: waitingForKey }));
    }
  };
  const timer = setInterval(() => void drain(), 10_000);
  timer.unref();
  void drain();
  return { drain, stop: () => { closing = true; clearInterval(timer); } };
}
