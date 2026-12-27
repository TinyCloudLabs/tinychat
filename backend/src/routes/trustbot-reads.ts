// TrustBot's reads of the owner's data (TC-3792, TC-3794).
//
// Owner routes, under /api/bots/main/reads: the state of each area and turning one on (with a grant the owner signed in
// the browser) or off. The owner is always the authenticated session address.
//
// Internal route, POST /api/internal/bots/main/reads/<tool>: the bots gateway runs one read tool for Main. It is a
// signed call (bots-signed-call.ts, `to-backend`) whose claims name the owner; the body is `{ "args": {…} }`. Only the
// four meeting tools and the four feed and chat tools are served, and each read uses the owner's grant to TrustBot's
// read identity, checked again here.
// Details: TC-3792, TC-3794

import express, { Router, type Request, type RequestHandler } from "express";
import { scheduledMeetingQuery } from "@tinyboilerplate/core";
import { NonceGuard, verifyCall } from "../bots-signed-call.js";
import { createMcpMeetingTools } from "../mcp-meetings/dispatch.js";
import { compactLegacyMeetingResult } from "../transcripts/legacy-meeting-projection.js";
import { parseMeetingToolData } from "../transcripts/meeting-evidence.js";
import { readAuditArea, TRUSTBOT_MEETING_TOOLS, type ReadAudit, type ReadOutcome } from "../trustbot-reads/audit.js";
import { isReadArea, READ_AREA_NAMES } from "../trustbot-reads/areas.js";
import { ReadGrantInvalid, ReadGrantRefused, type ReadStatus, type TrustBotReadGrants } from "../trustbot-reads/grants.js";
import { delegatedFeedChatSql, FEED_CHAT_FIRST_DATABASE, FeedChatReadError, isFeedChatTool, listChats, readChat, runFeedChatTool } from "../trustbot-reads/feed-chat.js";
import { delegatedFilesKv, isVaultFileTool, runVaultFileTool, VAULT_FILES_PREFIX, VaultFileReadError } from "../trustbot-reads/files.js";
import type { StandingReadControl } from "../trustbot-reads/standing.js";
import { isStandingArea, type StandingArea } from "../trustbot-reads/standing-types.js";
import { delegatedMeetingPort } from "../trustbot-reads/meeting-port.js";
import { delegatedTelegramPort, isTelegramTool, listTelegramChats, runTelegramTool, TelegramReadError } from "../trustbot-reads/telegram.js";
import { botOwnerDid, botsServiceHeaders, enterBotsCalls, withBotsCallGate, type BotsConfig } from "./bots.js";
import { logSafeError } from "../log-safe-error.js";

export { TRUSTBOT_MEETING_TOOLS };
export const TRUSTBOT_READS_INTERNAL_PREFIX = "/api/internal/bots/main/reads";
/** The internal route's request body is `{ "args": {…} }`; meeting tool arguments are short. */
export const TRUSTBOT_READS_BODY_LIMIT = 16 * 1024;
/** Selection state for follow-ups ("read it") is kept per owner under this room; it holds a reference, never text. */
const TRUSTBOT_ROOM = "trustbot-main";
const MAX_REFUSAL_REPORTS_PER_OWNER_PER_DAY = 200;
/** Courier turns' refusals have their own bucket (the gateway's COURIER_READS_PER_DAY), so a peer cannot use up Main's. */
const MAX_COURIER_REFUSAL_REPORTS_PER_OWNER_PER_DAY = 50;
/** Reader failures that mean the node refused the grant. */
const GRANT_ENDED = new Set(["delegation_expired"]);
const GRANT_REFUSED = new Set(["delegation_revoked", "delegation_required", "access_denied"]);

export interface TrustBotReadsOptions {
  grants: TrustBotReadGrants;
  /** A separate sealed envelope and consent session; never renewed or revoked with the other areas. */
  telegramGrants?: TrustBotReadGrants;
  config: BotsConfig;
  auth: RequestHandler;
  /** Shared with the bots service's gateway (BOTS_BACKEND_CALL_SECRET). */
  callSecret: string;
  audit?: ReadAudit;
  standing?: StandingReadControl;
  standingEnabled?: boolean;
}

/** Tells the bots service which areas are on, so the gateway offers those tools. False when it did not answer. */
async function pushToService(config: BotsConfig, address: string, status: ReadStatus): Promise<boolean> {
  const url = `${config.serviceUrl}/v1/bots/main/reads`;
  const body = JSON.stringify({ areas: READ_AREA_NAMES.filter(area => status.areas[area] === "on") });
  let ok = false;
  try {
    // Also reached after a response has ended, so it holds the gate itself.
    await withBotsCallGate(config, address, async () => {
      const response = await (config.fetchImpl ?? fetch)(url, {
        method: "PUT", headers: botsServiceHeaders(config, botOwnerDid(address), "PUT", url, body), body, signal: AbortSignal.timeout(10_000),
      });
      ok = response.ok;
    });
  } catch { /* the push is not confirmed */ }
  return ok;
}

const view = (grants: TrustBotReadGrants, status: ReadStatus) => ({ serviceDid: grants.serviceDid, ...status });

const DAY_MS = 86_400_000;

/** Accept UTC timestamps and reject impossible dates before normalizing them for the audit store. */
function summaryTime(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19) ? ms : NaN;
}

async function readStatus(grants: TrustBotReadGrants, telegramGrants: TrustBotReadGrants | undefined, address: string) {
  const [status, telegram] = await Promise.all([
    grants.status(address),
    telegramGrants?.status(address),
  ]);
  return { ...status, areas: { ...status.areas, telegram: telegram?.areas.telegram ?? "off" as const },
    telegramGrantCid: telegram?.grantCid ?? null, telegramExpiresAt: telegram?.expiresAt ?? null };
}

export function createTrustBotReadsRouter(
  { grants, telegramGrants, config, auth, standingEnabled, standing: control, audit }:
    Pick<TrustBotReadsOptions, "grants" | "telegramGrants" | "config" | "auth" | "standingEnabled" | "standing" | "audit">,
) {
  const standing = standingEnabled ? control : undefined;
  const router = Router();
  router.use(auth);
  router.use((req, res, next) => {
    if (!req.user || !config.accountAllowed(req.user.address)) { res.status(404).end(); return; }
    if (!enterBotsCalls(config, req.user.address, res)) return;
    next();
  });
  const readView = (status: ReadStatus) => ({
    ...view(grants, status), ...(standing ? { standingAvailable: true } : {}),
  });
  router.get("/", async (req, res) => {
    try {
      const status = await readStatus(grants, telegramGrants, req.user!.address);
      // The service's copy of the setting goes with the bot's working state; it is given again whenever the owner looks.
      if (READ_AREA_NAMES.some(area => status.areas[area] === "on")) void pushToService(config, req.user!.address, status);
      res.json(readView(status));
    } catch (error) {
      console.warn(JSON.stringify({ event: "trustbot_reads_unavailable", route: "status", ...logSafeError(error) }));
      res.status(503).json({ error: "reads_unavailable" });
    }
  });
  router.get("/renewal", async (req, res) => {
    try {
      const owner = req.user!.address;
      const [renewal, status] = await Promise.all([
        grants.renewalStatus(owner),
        readStatus(grants, telegramGrants, owner),
      ]);
      res.json({ serviceDid: grants.serviceDid, ...renewal, ...status });
    } catch (error) {
      console.warn(JSON.stringify({ event: "trustbot_reads_unavailable", route: "renewal", ...logSafeError(error) }));
      res.status(503).json({ error: "reads_unavailable" });
    }
  });
  router.put("/renewal/revoked", express.json({ limit: "1kb" }), async (req, res) => {
    const cid: unknown = req.body?.cid;
    if (typeof cid !== "string") { res.status(400).json({ error: "invalid_reads" }); return; }
    try {
      await grants.acknowledgeRevokedGrant(req.user!.address, cid);
      res.status(204).end();
    } catch {
      res.status(503).json({ error: "reads_unavailable" });
    }
  });
  if (standingEnabled && audit) {
    router.get("/standing/summary", async (req, res) => {
      res.set("Cache-Control", "no-store");
      const to = req.query.to === undefined ? Date.now() : summaryTime(req.query.to);
      const from = req.query.from === undefined ? to - 7 * DAY_MS : summaryTime(req.query.from);
      if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to || to - from > 90 * DAY_MS) {
        res.status(400).json({ error: "invalid_range" });
        return;
      }
      try {
        res.json(await audit.summary(botOwnerDid(req.user!.address), new Date(from).toISOString(), new Date(to).toISOString()));
      } catch {
        res.status(503).json({ error: "reads_unavailable" });
      }
    });
  }
  if (standing) {
    const currentAreas = async (owner: string) => {
      const status = await grants.status(owner);
      return READ_AREA_NAMES.filter(isStandingArea).filter(area => status.areas[area] !== "off");
    };
    router.get("/standing", async (req, res) => {
      const owner = req.user!.address;
      try { res.json(await standing.view(owner, await currentAreas(owner))); }
      catch { res.status(503).json({ error: "reads_unavailable" }); }
    });
    router.post("/standing", async (req, res) => {
      const owner = req.user!.address;
      try {
        const areas = await currentAreas(owner);
        if (areas.length === 0) { res.status(409).json({ error: "no_read_areas" }); return; }
        res.json(await standing.request(owner, areas));
      } catch { res.status(503).json({ error: "reads_unavailable" }); }
    });
    router.delete("/standing/:cid", async (req, res) => {
      if (!/^[a-z0-9]{20,120}$/.test(req.params.cid)) { res.status(400).json({ error: "invalid_grant" }); return; }
      try {
        await standing.finishStop(req.user!.address, req.params.cid);
        res.status(204).end();
      } catch { res.status(503).json({ error: "reads_unavailable" }); }
    });
  }
  // The owner sees denied titles here so they can re-allow a chat. Never served to a bot or Courier peer.
  router.get("/telegram/chats", async (req, res) => {
    if (!telegramGrants) { res.json({ chats: [] }); return; }
    try {
      const address = req.user!.address;
      await telegramGrants.access(address, "telegram");
      const port = delegatedTelegramPort(() => telegramGrants.access(address, "telegram"));
      const result = await listTelegramChats(port, {}, new Set());
      await telegramGrants.assertAreaSelected(address, "telegram");
      res.json(result);
    } catch (error) {
      if ((error instanceof ReadGrantRefused && ["none", "off", "ended"].includes(error.code)) || (error instanceof TelegramReadError && error.code === "not_ready")) { res.json({ chats: [] }); return; }
      res.status(503).json({ error: "reads_unavailable" });
    }
  });
  router.get("/chats/denied", async (req, res) => {
    try {
      res.json({ deniedChatIds: [...await grants.deniedChatIds(req.user!.address)] });
    } catch {
      res.status(503).json({ error: "reads_unavailable" });
    }
  });
  router.put("/chats/:chat", express.json({ limit: "1kb" }), async (req, res) => {
    if (typeof req.body?.denied !== "boolean") { res.status(400).json({ error: "invalid_reads" }); return; }
    try {
      res.json({ deniedChatIds: [...await grants.setChatDenied(req.user!.address, req.params.chat, req.body.denied)] });
    } catch (error) {
      if (error instanceof ReadGrantInvalid) { res.status(400).json({ error: "invalid_reads" }); return; }
      res.status(503).json({ error: "reads_unavailable" });
    }
  });
  router.put("/bulk", express.json({ limit: "96kb" }), async (req, res) => {
    const input: unknown = req.body;
    if (!input || typeof input !== "object" || Array.isArray(input)) { res.status(400).json({ error: "invalid_reads" }); return; }
    const { enabled, areas, grant } = input as { enabled?: unknown; areas?: unknown; grant?: unknown };
    if (enabled !== true || !Array.isArray(areas) || areas.length === 0 || areas.some(area => !isReadArea(area) || area === "telegram")
      || !grant || typeof grant !== "object" || Array.isArray(grant)) {
      res.status(400).json({ error: "invalid_reads" });
      return;
    }
    const { serialized, siwe, signature } = grant as Record<string, unknown>;
    if (typeof serialized !== "string" || typeof siwe !== "string" || typeof signature !== "string") {
      res.status(400).json({ error: "invalid_reads" });
      return;
    }
    const address = req.user!.address;
    try {
      await grants.enableAreas(address, areas as StandingArea[], { serialized, siwe, signature }, req.user!.renewal);
      const status = await readStatus(grants, telegramGrants, address);
      if (!await pushToService(config, address, status)) console.warn("[trustbot-reads] service_push=failed");
      res.json(readView(status));
    } catch (error) {
      if (error instanceof ReadGrantInvalid) { res.status(400).json({ error: "invalid_grant", code: error.code }); return; }
      res.status(503).json({ error: "reads_unavailable" });
    }
  });
  router.put("/:area", express.json({ limit: "96kb" }), async (req, res) => {
    const area = req.params.area;
    const renewing = area === "renewal";
    const input: unknown = req.body;
    if ((!renewing && !isReadArea(area)) || !input || typeof input !== "object" || Array.isArray(input)) { res.status(400).json({ error: "invalid_reads" }); return; }
    const { enabled, grant, replaces } = input as { enabled?: unknown; grant?: unknown; replaces?: unknown };
    const address = req.user!.address;
    try {
      if (area === "telegram" && !telegramGrants) { res.status(503).json({ error: "reads_unavailable" }); return; }
      const selected = area === "telegram" ? telegramGrants! : grants;
      if (enabled === false && isReadArea(area)) {
        await standing?.beforeAreaOff(address, area);
        await selected.disable(address, area);
      }
      else if (enabled === true && grant && typeof grant === "object") {
        const { serialized, siwe, signature } = grant as Record<string, unknown>;
        if (typeof serialized !== "string" || typeof siwe !== "string" || typeof signature !== "string") { res.status(400).json({ error: "invalid_reads" }); return; }
        const envelope = { serialized, siwe, signature };
        // Renewal is strictly taken from the authenticated session bearer, never from the request body.
        const renewal = area === "telegram" ? undefined : req.user!.renewal;
        if (renewing && typeof replaces === "string") await grants.renew(address, replaces, envelope, renewal);
        else if (isReadArea(area)) await selected.enable(address, area, envelope, renewal);
        else { res.status(400).json({ error: "invalid_reads" }); return; }
      } else { res.status(400).json({ error: "invalid_reads" }); return; }
      const status = await readStatus(grants, telegramGrants, address);
      if (!await pushToService(config, address, status)) console.warn("[trustbot-reads] service_push=failed");
      res.json(readView(status));
    } catch (error) {
      if (error instanceof ReadGrantInvalid) { res.status(400).json({ error: "invalid_grant", code: error.code }); return; }
      res.status(503).json({ error: "reads_unavailable" });
    }
  });
  return router;
}

type ToolAnswer = { ok: true; text: string } | { ok: false; error: "off" | "ended" | "unavailable" | "invalid" | "not_found" | "denied" | "not_ready"; code?: string };

/** One line when a read answers "unavailable": the step that failed and its error class; never the owner, arguments or content. */
function logReadUnavailable(tool: string, step: "grant" | "read", error: unknown): void {
  const cause = error instanceof Error && error.cause !== undefined ? { cause: logSafeError(error.cause) } : {};
  console.warn(JSON.stringify({ event: "trustbot_reads_unavailable", route: "read", tool, step, ...logSafeError(error), ...cause }));
}

/** A refused grant as the gateway reports it: the owner's setting, an ended grant, or the service being down. */
function refusal(error: unknown): ToolAnswer {
  const code = error instanceof ReadGrantRefused ? error.code : "unavailable";
  return { ok: false, error: code === "none" || code === "off" ? "off" : code === "ended" || code === "rejected" ? "ended" : "unavailable" };
}

function grantAuditOutcome(error: unknown): ReadOutcome {
  if (!(error instanceof ReadGrantRefused)) return "error";
  const policy = "auditOutcome" in error ? error.auditOutcome : undefined;
  if (policy === "not_owner" || policy === "no_grant" || policy === "expired" || policy === "revoked" || policy === "unavailable") return policy;
  switch (error.code) {
    case "none": return "no_grant";
    case "off": return "off";
    case "ended": return "expired";
    case "rejected": return "unavailable";
    case "unavailable": return "unavailable";
  }
}

/** The text the model reads: the summary and one cited projection of the result, as meeting chat gives it. */
export function meetingToolText(result: { text?: unknown; data?: unknown }): string {
  const summary = typeof result.text === "string" ? result.text : "";
  const raw = result.data && typeof result.data === "object" && !Array.isArray(result.data) ? result.data as Record<string, unknown> : undefined;
  const typed = parseMeetingToolData(raw);
  const compact = raw && typed ? compactLegacyMeetingResult(raw, typed) : null;
  if (compact) return compact;
  const data = raw ? JSON.stringify(raw) : "";
  return summary && data ? `${summary}\n\nTool data:\n${data}` : summary || data;
}

// Keep the signed, tool-free review independent of chat formatting, participant lists,
// storage IDs and discovery timestamps. Only exact topic matches may leave the backend.
function scheduledExcerpts(data: unknown, query: string): string {
  const typed = parseMeetingToolData(data);
  if (!typed) throw new Error("invalid_meeting_evidence");
  if (typed.outcomes.some(row => row.state === "access_denied" || row.body.state === "access_denied")) {
    throw new ReadGrantRefused("rejected");
  }
  const meetingPrep = [];
  const phrase = query.replace(/\s+/gu, " ").toLowerCase();
  for (const row of typed.outcomes) {
    if (row.state === "unavailable" || row.state === "not_read" ||
      ["unavailable", "timeout", "cancelled"].includes(row.body.state)) throw new Error("incomplete_meeting_search");
    const { startedAt, title } = row.meeting;
    if (row.state !== "read" || row.source === "exo-voice-note" || row.coverage.purpose !== "topic" || row.search.state !== "matched" ||
      !startedAt || !(Date.parse(startedAt) < Date.now())) continue;
    const excerpts: string[] = [];
    for (const item of row.evidence) {
      if (item.kind === "metadata") continue;
      const text = item.text.replace(/\s+/gu, " ").trim();
      const index = text.toLowerCase().indexOf(phrase);
      if (index < 0) continue;
      const start = Math.max(0, Math.min(index - 140, text.length - 420));
      const excerpt = text.slice(start, start + 420);
      if (!excerpts.includes(excerpt)) excerpts.push(excerpt);
      if (excerpts.length === 2) break;
    }
    if (excerpts.length) meetingPrep.push({ title: title?.slice(0, 160) || "Untitled meeting", date: new Date(startedAt).toISOString().slice(0, 10), excerpts });
    if (meetingPrep.length === 4) break;
  }
  return JSON.stringify({ meetingPrep });
}

export function createTrustBotReadsInternalRouter(
  { grants, telegramGrants, config, callSecret, audit }: Pick<TrustBotReadsOptions, "grants" | "telegramGrants" | "config" | "callSecret" | "audit">,
) {
  const router = Router();
  const nonces = new NonceGuard();
  // Only Main can report refusals, so the signed owner is also the bot's budget key; Courier turns' reports have their own.
  const refusalReports = new Map<string, number>();
  let refusalDay = "";
  const bytesOf = (req: Request): Buffer => Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const verify = (req: Request) => verifyCall(req.headers.authorization, { method: req.method, path: req.originalUrl, body: bytesOf(req) }, {
    secret: callSecret, direction: "to-backend", environment: config.environment ?? "private", nonces,
  });

  router.post("/audit/refusal", express.raw({ type: () => true, limit: "1kb" }), async (req, res) => {
    const claims = verify(req);
    if (!claims || claims.bot !== "main") { res.status(401).end(); return; }
    let report: unknown;
    try { report = JSON.parse(bytesOf(req).toString("utf8")); } catch { /* Invalid report. */ }
    if (!report || typeof report !== "object") { res.status(400).end(); return; }
    const { owner, area, tool, outcome, source } = report as Record<string, unknown>;
    const courier = source === "courier";
    if (Object.keys(report).length !== (courier ? 5 : 4)) { res.status(400).end(); return; }
    const expectedArea = typeof tool === "string" ? readAuditArea(tool) : undefined;
    if (!expectedArea || area !== expectedArea || owner !== claims.owner || typeof tool !== "string" ||
      (outcome !== "off" && outcome !== "budget" && outcome !== "busy" && outcome !== "unavailable")) {
      res.status(400).end();
      return;
    }
    const allowed = config.accountAllowed(claims.owner.slice(claims.owner.lastIndexOf(":") + 1));
    try {
      if (audit) {
        const at = new Date().toISOString();
        const day = at.slice(0, 10);
        if (day !== refusalDay) {
          refusalReports.clear();
          refusalDay = day;
        }
        const bucket = courier ? `${claims.owner}\ncourier` : claims.owner;
        const reports = refusalReports.get(bucket) ?? 0;
        if (reports >= (courier ? MAX_COURIER_REFUSAL_REPORTS_PER_OWNER_PER_DAY : MAX_REFUSAL_REPORTS_PER_OWNER_PER_DAY)) {
          res.status(429).end();
          return;
        }
        refusalReports.set(bucket, reports + 1);
        const id = await audit.begin({ at, owner: claims.owner, area: expectedArea, tool });
        await audit.settle(id, allowed ? outcome : "not_owner");
      }
      res.status(allowed ? 204 : 404).end();
    } catch {
      res.status(503).end();
    }
  });
  // Every read goes through the owner's grant, checked again by grants.access; nothing about it is kept here.
  const tools = createMcpMeetingTools(owner =>
    delegatedMeetingPort(() => grants.access(owner.slice(owner.lastIndexOf(":") + 1), "meetings")));
  router.post("/:tool", express.raw({ type: () => true, limit: TRUSTBOT_READS_BODY_LIMIT }), async (req, res) => {
    const claims = verify(req);
    if (!claims || claims.bot !== "main") { res.status(401).end(); return; }
    const address = claims.owner.slice(claims.owner.lastIndexOf(":") + 1);
    if (req.params.tool === "read_status") {
      if (!config.accountAllowed(address)) { res.status(404).end(); return; }
      try {
        // One sealed record each: primary areas + denials, and the independent Telegram grant.
        const [status, telegram] = await Promise.all([grants.readStatus(address), telegramGrants?.status(address)]);
        const enabled = READ_AREA_NAMES.filter(area => area === "telegram" ? telegram?.areas.telegram === "on" : status.areas[area] === "on");
        res.json({ enabledReadAreas: enabled, deniedChatIds: [...status.deniedChatIds] });
      } catch {
        res.status(503).json({ error: "reads_unavailable" });
      }
      return;
    }
    const tool = req.params.tool;
    const telegram = isTelegramTool(tool) ? tool : undefined;
    // Primary reads are audited; Telegram uses its own grant.
    const area = readAuditArea(tool);
    if (!area && !telegram) { res.status(404).end(); return; }
    let id: string | undefined;
    try {
      id = area ? await audit?.begin({ at: new Date().toISOString(), owner: claims.owner, area, tool }) : undefined;
    } catch {
      res.status(200).json({ ok: false, error: "unavailable" });
      return;
    }
    const audited = id !== undefined;
    const settle = async (outcome: ReadOutcome) => {
      const auditId = id;
      id = undefined;
      if (auditId !== undefined) await audit!.settle(auditId, outcome);
    };
    let prepQuery: string | undefined;
    const answer = async (status: number, body: ToolAnswer, outcome: ReadOutcome, hasExcludedChat?: (denied: ReadonlySet<string>) => boolean) => {
      try { await settle(outcome); }
      catch { res.status(200).json({ ok: false, error: "unavailable" }); return; }
      if (body.ok && area) {
        try {
          if (prepQuery && audited) await grants.access(address, "meetings");
          // Take the final settings snapshot after audit and entitlement work.
          if (hasExcludedChat) {
            const denied = await grants.selectedChatDenials(address);
            if (denied.size > 0 && hasExcludedChat(denied)) {
              res.status(200).json({ ok: false, error: "not_found", code: "not_found" });
              return;
            }
          } else await grants.assertAreaSelected(address, area);
        } catch (error) { res.status(200).json(refusal(error)); return; }
      }
      res.status(status).json(body);
    };
    if (!config.accountAllowed(address)) {
      await settle("not_owner").catch(() => {});
      res.status(404).end();
      return;
    }
    const feedChat = isFeedChatTool(tool) ? tool : undefined;
    const vaultFile = isVaultFileTool(tool) ? tool : undefined;
    let args: unknown;
    try {
      const envelope = JSON.parse(bytesOf(req).toString("utf8")) as Record<string, unknown>;
      if (!("scheduledMeetingQuery" in envelope)) args = envelope.args;
      else if (config.environment !== "regular" && tool === "tinycloud_search_transcripts" && Object.keys(envelope).length === 1) {
        prepQuery = scheduledMeetingQuery.parse(envelope.scheduledMeetingQuery);
        args = { query: prepQuery, sort: "newest", to: new Date().toISOString().slice(0, 10) };
      }
    } catch { args = undefined; }
    if (!args || typeof args !== "object" || Array.isArray(args)) { await answer(400, { ok: false, error: "invalid" }, "error"); return; }
    // Checked before the tool runs, so a refusal answers with the owner's setting rather than a failed read.
    try {
      if (telegram) {
        if (!telegramGrants) throw new ReadGrantRefused("off");
        await telegramGrants.access(address, "telegram");
      } else if (feedChat) await grants.access(address, "feed_chats", FEED_CHAT_FIRST_DATABASE[feedChat]);
      else if (vaultFile) await grants.access(address, "files", VAULT_FILES_PREFIX);
      else await grants.access(address, "meetings");
    } catch (error) {
      const refused = refusal(error);
      if (refused.ok === false && refused.error === "unavailable") logReadUnavailable(tool, "grant", error);
      await answer(200, refused, grantAuditOutcome(error));
      return;
    }
    if (telegram) {
      // Not audited, so the reply needs no outcome.
      const reply = (body: ToolAnswer) => res.status(200).json(body);
      try {
        const denied = await grants.deniedChatIds(address);
        const port = delegatedTelegramPort(() => telegramGrants!.access(address, "telegram"));
        const text = await runTelegramTool(telegram, args as Record<string, unknown>, port, denied, () => grants.deniedChatIds(address));
        await telegramGrants!.assertAreaSelected(address, "telegram");
        reply({ ok: true, text });
      } catch (error) {
        if (error instanceof ReadGrantRefused) { reply(refusal(error)); return; }
        if (error instanceof TelegramReadError) {
          if (error.code === "rejected") telegramGrants!.forgetActivation(address);
          reply({ ok: false, error: error.code === "denied" || error.code === "not_ready" || error.code === "not_found" ? error.code : error.code === "invalid" ? "invalid" : "unavailable" });
        } else reply({ ok: false, error: "unavailable" });
      }
      return;
    }
    if (feedChat) {
      // Each query activates only the resource its database sits under (feed-chat.ts feedChatResource).
      try {
        const sql = delegatedFeedChatSql(resource => grants.access(address, "feed_chats", resource));
        if (feedChat === "list_chats" || feedChat === "read_chat") {
          const denied = await grants.deniedChatIds(address);
          const result = feedChat === "list_chats"
            ? await listChats(sql, args as Record<string, unknown>, denied)
            : await readChat(sql, args as Record<string, unknown>, denied);
          await answer(200, { ok: true, text: JSON.stringify(result) }, "ok", latest =>
            "chats" in result ? result.chats.some(chat => latest.has(chat.chat)) : latest.has(result.chat));
        } else {
          await answer(200, { ok: true, text: await runFeedChatTool(feedChat, args as Record<string, unknown>, sql) }, "ok");
        }
      } catch (error) {
        if (error instanceof ReadGrantRefused) { await answer(200, refusal(error), grantAuditOutcome(error)); return; }
        if (!(error instanceof FeedChatReadError)) { await answer(200, { ok: false, error: "unavailable" }, "error"); return; }
        if (error.code === "rejected") {
          grants.forgetActivation(address);
          await answer(200, { ok: false, error: "unavailable" }, "unavailable");
          return;
        }
        await answer(200, { ok: false, error: error.code === "not_found" ? "not_found" : "invalid", code: error.code }, error.code === "not_found" ? "not_found" : "error");
      }
      return;
    }
    if (vaultFile) {
      try {
        const kv = delegatedFilesKv(resource => grants.access(address, "files", resource));
        await answer(200, { ok: true, text: await runVaultFileTool(vaultFile, args as Record<string, unknown>, kv) }, "ok");
      } catch (error) {
        if (error instanceof ReadGrantRefused) {
          const refused = refusal(error);
          if (refused.ok === false && refused.error === "unavailable") logReadUnavailable(vaultFile, "grant", error);
          await answer(200, refused, grantAuditOutcome(error));
          return;
        }
        if (!(error instanceof VaultFileReadError)) {
          logReadUnavailable(vaultFile, "read", error);
          await answer(200, { ok: false, error: "unavailable" }, "error");
          return;
        }
        if (error.code === "rejected") {
          logReadUnavailable(vaultFile, "read", error);
          grants.forgetActivation(address);
          await answer(200, { ok: false, error: "unavailable" }, "unavailable");
          return;
        }
        await answer(200, { ok: false, error: error.code === "not_found" ? "not_found" : "invalid", code: error.code }, error.code === "not_found" ? "not_found" : "error");
      }
      return;
    }
    const owner = claims.owner;
    try {
      const result = await tools.run({ name: tool, args: args as Record<string, unknown>, owner,
        ...(prepQuery ? { context: { retrievalMode: "range" as const, scheduledBefore: Date.now() } } : { roomId: TRUSTBOT_ROOM }) });
      const body = result.body as { result?: { text?: unknown; data?: unknown }; error?: unknown; code?: unknown };
      if (result.status === 200 && body.result) {
        // A scheduled search must still be authorized when the last async storage read completes.
        if (prepQuery) await grants.access(address, "meetings");
        const text = prepQuery ? scheduledExcerpts(body.result.data, prepQuery) : meetingToolText(body.result);
        await answer(200, { ok: true, text }, "ok");
        return;
      }
      const code = typeof body.error === "string" ? body.error : typeof body.code === "string" ? body.code : "tool_failed";
      if (GRANT_ENDED.has(code) || GRANT_REFUSED.has(code)) {
        grants.forgetActivation(address);
        await answer(200, { ok: false, error: prepQuery || GRANT_ENDED.has(code) ? "ended" : "unavailable" },
          code === "delegation_expired" ? "expired" : code === "delegation_revoked" ? "revoked" :
          code === "delegation_required" ? "no_grant" : "unavailable");
        return;
      }
      await answer(200, { ok: false, error: result.status >= 500 ? "unavailable" : "invalid", code: /^[a-z0-9_]{1,64}$/.test(code) ? code : "tool_failed" },
        result.status === 404 ? "not_found" : code === "mcp_unavailable" ? "unavailable" : "error");
    } catch (error) {
      if (error instanceof ReadGrantRefused) { await answer(200, refusal(error), grantAuditOutcome(error)); return; }
      await answer(200, { ok: false, error: "unavailable" }, "error");
    }
  });
  return router;
}
