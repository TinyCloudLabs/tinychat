// A sibling's private Meetings switch is local to that bot. It cannot grant an area to the account,
// sign a delegation, or change Main's existing authority. A read also requires current owner authority.
import express, { Router, type RequestHandler } from "express";
import { BOT_KEY, type BotsRegistry } from "../bots-registry.js";
import { NonceGuard, verifyCall } from "../bots-signed-call.js";
import { isSiblingMeetingPath } from "../bots-service-routes.js";
import { createMcpMeetingTools } from "../mcp-meetings/dispatch.js";
import { ReadGrantRefused, type TrustBotReadGrants } from "../trustbot-reads/grants.js";
import { delegatedMeetingPort } from "../trustbot-reads/meeting-port.js";
import type { ReadAudit, ReadOutcome } from "../trustbot-reads/audit.js";
import { withBotsCallGate, type BotsConfig } from "./bots.js";
import { meetingToolText, TRUSTBOT_READS_BODY_LIMIT, type TrustBotReadsOptions } from "./trustbot-reads.js";

type Authority = Pick<TrustBotReadGrants, "access" | "status" | "forgetActivation">;
type Effective = "on" | "off" | "ended" | "unavailable";
interface Options {
  grants: Authority;
  registry: Pick<BotsRegistry, "meetingPermission" | "setMeetingReads">;
  config: BotsConfig;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function change(value: unknown) {
  if (!record(value) || Object.keys(value).length !== 2) return;
  const { allowed, expectedRevision } = value;
  if (typeof allowed === "boolean" && typeof expectedRevision === "number" && Number.isSafeInteger(expectedRevision) && expectedRevision >= 0) {
    return { allowed, expectedRevision };
  }
}
function readCall(value: unknown) {
  if (!record(value) || Object.keys(value).length !== 3) return;
  const { conversation, revision, args } = value;
  if (typeof conversation === "string" && /^[0-9a-f]{32}$/.test(conversation) && record(args)
    && typeof revision === "number" && Number.isSafeInteger(revision) && revision > 0) return { conversation, revision, args };
}

/** A standing approval may outlive the browser session. An explicit area-off overrides both. */
async function meetingsEnabled(grants: Authority, address: string): Promise<boolean> {
  const { areas, disabledAreas } = await grants.status(address);
  return (areas.meetings === "on" || areas.meetings === "ended") && !disabledAreas?.includes("meetings");
}

export async function meetingAuthority(grants: Authority, address: string): Promise<Effective> {
  try {
    if (!await meetingsEnabled(grants, address)) return "off";
    await grants.access(address, "meetings");
    return "on";
  } catch (error) {
    if (error instanceof ReadGrantRefused) {
      if (error.code === "off" || error.code === "none") return "off";
      if (error.code === "ended" || error.code === "rejected") return "ended";
    }
    return "unavailable";
  }
}

export function createSiblingMeetingRouter({ grants, registry, config, auth }: Options & Pick<TrustBotReadsOptions, "auth">) {
  const router = Router();
  const settings: RequestHandler = async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (!req.user) { res.status(401).end(); return; }
    const address = req.user.address;
    const key = req.params.key!;
    if (config.environment === "regular" || !config.accountAllowed(address) || !BOT_KEY.test(key)) { res.status(404).end(); return; }
    const update = req.method === "PUT" ? change(req.body) : undefined;
    if (req.url.includes("?") || (req.method === "PUT" && !update)) { res.status(400).json({ error: "invalid" }); return; }
    try {
      const ran = await withBotsCallGate(config, address, async () => {
        const current = await registry.meetingPermission(address, key);
        if (!current) { res.status(404).end(); return; }
        if (!update) {
          res.json({ ...current, effective: current.allowed ? await meetingAuthority(grants, address) : "off" });
          return;
        }
        const { allowed, expectedRevision } = update;
        if (current.revision !== expectedRevision) { res.status(409).json({ error: "conflict" }); return; }
        // Never require an available grant or a live bot service to turn access off.
        const effective = allowed ? await meetingAuthority(grants, address) : "off";
        if (allowed && effective !== "on") { res.status(409).json({ error: "meetings_" + effective }); return; }
        const saved = await registry.setMeetingReads(address, key, allowed, expectedRevision);
        if (saved === "not_found") { res.status(404).end(); return; }
        if (saved === "conflict") { res.status(409).json({ error: "conflict" }); return; }
        res.json({ ...saved, effective });
      });
      if (!ran) res.status(503).json({ error: "account_erasing" });
    } catch { res.status(503).json({ error: "unavailable" }); }
  };
  router.get("/:key/reads/meetings", auth, settings);
  router.put("/:key/reads/meetings", auth, settings);
  return router;
}

type Refusal = { ok: false; error: Exclude<Effective, "on"> | "invalid" };
type Answer = { outcome: ReadOutcome; body: { ok: true; text: string } | Refusal };
function refused(effective: Exclude<Effective, "on">): Answer {
  return { outcome: effective === "ended" ? "expired" : effective, body: { ok: false, error: effective } };
}

export function createSiblingMeetingInternalRouter({ grants, registry, config, callSecret, audit }: Options & { callSecret: string; audit: ReadAudit }) {
  const router = Router();
  const nonces = new NonceGuard();
  const tools = createMcpMeetingTools(owner => delegatedMeetingPort(() => grants.access(owner.slice(owner.lastIndexOf(":") + 1), "meetings")));
  router.post("/:key/reads/:tool", express.raw({ type: () => true, limit: TRUSTBOT_READS_BODY_LIMIT }), async (req, res) => {
    res.set("Cache-Control", "no-store");
    const { key, tool } = req.params;
    if (config.environment === "regular" || !isSiblingMeetingPath(req.originalUrl)) { res.status(404).end(); return; }
    const bytes: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const claims = verifyCall(req.headers.authorization, { method: req.method, path: req.originalUrl, body: bytes },
      { secret: callSecret, direction: "to-backend", environment: "private", nonces });
    if (!claims || claims.bot !== key) { res.status(401).end(); return; }
    const owner = claims.owner;
    const address = owner.slice(owner.lastIndexOf(":") + 1);
    if (!config.accountAllowed(address)) { res.status(404).end(); return; }
    let raw: unknown;
    try { raw = JSON.parse(bytes.toString("utf8")); } catch { /* Invalid signed input is refused. */ }
    const parsed = readCall(raw);
    if (!parsed) { res.status(400).json({ ok: false, error: "invalid" }); return; }
    const { revision, conversation, args } = parsed;
    const stillAllowed = async (): Promise<boolean> => {
      const current = await registry.meetingPermission(address, key);
      return !!current?.allowed && current.revision === revision && !config.callGate?.stopped(address);
    };
    const run = async (): Promise<Answer> => {
      // Check both switches first. The delegated port verifies and activates the grant at the first access.
      if (!await stillAllowed() || !await meetingsEnabled(grants, address)) return refused("off");
      // The meeting reader caches a selected reference by owner and room. A fresh chat, a separate bot
      // or a revocation followed by another allowance must all start with an empty selection.
      const roomId = [key, conversation, revision].join("/");
      const result = await tools.run({ name: tool, owner, roomId, args });
      const { result: value, error } = result.body;
      if (result.status === 200 && value && typeof value === "object") {
        if (!await stillAllowed()) return refused("off");
        return { outcome: "ok", body: { ok: true, text: meetingToolText(value) } };
      }
      if (error === "delegation_expired" || error === "delegation_revoked" || error === "delegation_required" || error === "access_denied") {
        grants.forgetActivation(address);
        return refused(error === "delegation_expired" ? "ended" : "unavailable");
      }
      return result.status >= 500 ? refused("unavailable") : { outcome: result.status === 404 ? "not_found" : "error", body: { ok: false, error: "invalid" } };
    };
    try {
      const ran = await withBotsCallGate(config, address, async () => {
        const id = await audit.begin({ at: new Date().toISOString(), owner, bot: key, area: "meetings", tool });
        const answer = await run().catch(() => refused("unavailable"));
        await audit.settle(id, answer.outcome);
        // Settlement writes to the remote store. A stop or deletion while it was pending wins.
        if (answer.body.ok) {
          const current = await meetingAuthority(grants, address);
          if (current !== "on" || !await stillAllowed()) { res.json(refused(current === "on" ? "off" : current).body); return; }
        }
        res.json(answer.body);
      });
      if (!ran) res.status(503).end();
    } catch { res.json({ ok: false, error: "unavailable" }); }
  });
  return router;
}
