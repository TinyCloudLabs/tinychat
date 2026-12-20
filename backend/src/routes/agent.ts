// /api/agent — MCP grant courier and agent chat router.
//
// Endpoints:
//   POST   /api/agent/session  — courier a freshly minted transcript grant to the hosted MCP
//   GET    /api/agent/session  — check grant liveness on the hosted MCP (bounded timeout)
//   DELETE /api/agent/session  — returns 409 disconnect_unsupported (owners revoke MCP grants directly on the node)
//   POST   /api/agent/session/revoked — the owner reports grants it revoked on the node; the backend stops listing those ids
//   POST   /api/agent/chat     — tool-calling orchestration around RedPill + hosted MCP / web_search

import { SESSION_EXPIRATION_MS } from "@tinyboilerplate/core";
import { Router } from "express";
import type { Request, RequestHandler, Response } from "express";
import { addressToEntityId, TINYCHAT_AGENT_ID } from "../entity-id.js";
import { createAgentChatHandler, type AgentChatConfig } from "./agent-chat.js";
import { McpPortError } from "../mcp-meetings/port.js";
import type { McpChatWiring } from "../mcp-meetings/config.js";
import type { McpMeetingTools } from "../mcp-meetings/dispatch.js";
import type { AgentGrantStore } from "../services/agent-grant-store.js";
import {
  deserializePortableDelegationSet,
  extractPortableDelegationIdentity,
  normalizeAddress,
  type PortableDelegationSet,
} from "../portable-delegation.js";

/** A delegation id as the node writes it: multibase base32, lower case. */
const GRANT_CID_SHAPE = /^b[a-z2-7]{40,120}$/;
/** The most ids one report names: an owner holds a handful of live grants. */
const MAX_REVOKED_GRANT_IDS = 20;

const TRANSCRIPT_SQL = "xyz.tinycloud.tinychat/connectors";
const TRANSCRIPT_KV = `${TRANSCRIPT_SQL}/`;
const MAX_TRANSCRIPT_EXPIRY_MS = SESSION_EXPIRATION_MS;
/**
 * Bound on the MCP status call behind GET /session. Stays under the MCP port's own 10 s timeout.
 */
const MCP_STATUS_TIMEOUT_MS = 8_000;
/**
 * How long GET /session reuses an owner's "active" answer. Display only: a chat turn asks the MCP itself, and a new
 * or revoked grant reported through these routes clears the owner's entry at once.
 */
const ACTIVE_STATUS_REUSE_MS = 60_000;

export interface AgentRoutesConfig {
  /** MCP chat wiring (MCP_CHAT_ENABLED). */
  mcp?: McpChatWiring;
  authMiddleware: RequestHandler;
  /** The paid-chat rate limiter (`applyRateLimiters`), run before the chat handler. */
  paidLimiter?: RequestHandler;
  /** Frozen tinychat agent id used to derive the per-account turn key. */
  agentId?: string;
  /** Injectable deserializer (tests pass JSON.parse). */
  deserializeDelegationSet?: (serialized: string) => PortableDelegationSet;
  /** Timeout for session status reads (default 8s; tests shorten it). */
  sessionStatusTimeoutMs?: number;
  /**
   * When provided, mounts POST /chat (the tool-calling orchestration around the
   * RedPill relay). Omitted when REDPILL_API_KEY is absent.
   */
  chat?: AgentChatConfig;
  /**
   * Keeps the ids of each owner's agent grants so the owner can revoke them with their own signature. Absent: nothing is
   * stored and GET /session returns no ids.
   */
  grants?: {
    store: Pick<AgentGrantStore, "add" | "current" | "remove">;
    /** The node's id for a delegation: the raw-codec hash of its signed authorization, without the `Bearer ` prefix. */
    computeDelegationCid(authorization: string): string;
  };
}

/**
 * One line per MCP failure answered as 502 mcp_unavailable: the route, the port error code, the upstream HTTP status
 * and the milliseconds spent in the MCP call.
 * The code is lowercased so the log shipper's `code=` token accepts it. No message, header, address or grant is logged.
 */
function logMcpUnavailable(route: "get" | "post", error: unknown, startedAt: number): void {
  let code = "non_port_error";
  let upstream = "";
  if (error instanceof McpPortError) {
    const lower = error.code.toLowerCase();
    code = /^[a-z][a-z0-9_]{0,59}$/.test(lower) ? lower : "invalid_code";
    if (Number.isInteger(error.status) && error.status! >= 100 && error.status! <= 599) upstream = ` upstream_status=${error.status}`;
  }
  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
  console.error(`[agent] mcp_unavailable route=${route} code=${code}${upstream} duration_ms=${durationMs}`);
}

export function createAgentRouter(config: AgentRoutesConfig) {
  const router = Router();
  router.use(config.authMiddleware);

  const agentId = config.agentId ?? TINYCHAT_AGENT_ID;
  const deserialize = config.deserializeDelegationSet ?? deserializePortableDelegationSet;

  // Each running turn belongs to one account generation. Invalidation is local
  // and synchronous; the MCP remains the authority for private admission.
  const turns = new Map<string, { current: boolean; callbacks: Set<() => void> }>();
  const invalidate = (entityId: string) => {
    const entry = turns.get(entityId);
    if (!entry) return;
    entry.current = false;
    turns.delete(entityId);
    for (const callback of entry.callbacks) callback();
  };
  if (config.chat) {
    router.post("/chat", config.paidLimiter ?? ((_req, _res, next) => next()), createAgentChatHandler(config.chat, {
      capture(entityId) {
        const entry = turns.get(entityId) ?? { current: true, callbacks: new Set<() => void>() };
        turns.set(entityId, entry);
        return { isCurrent: () => entry.current, onInvalidate(callback) {
          entry.callbacks.add(callback);
          return () => { entry.callbacks.delete(callback); if (!entry.callbacks.size && turns.get(entityId) === entry) turns.delete(entityId); };
        } };
      },
      async status() {
        // MCP turns query config.mcpMeetings.status(owner) directly inside createAgentChatHandler.
        return { status: "none" };
      },
    }));
  }

  /** Owner DID -> its last "active" status (until `until`) or the status read in flight, shared by concurrent probes. */
  const statusReads = new Map<string, { until: number; read: ReturnType<McpMeetingTools["status"]> }>();
  const forgetStatus = (ownerDid: string) => statusReads.delete(ownerDid);
  const readStatus = (mcp: NonNullable<ReturnType<typeof mcpWiring>>, ownerDid: string) => {
    const now = Date.now();
    const known = statusReads.get(ownerDid);
    if (known && known.until > now) return known.read;
    const entry = { until: Number.POSITIVE_INFINITY, read: mcp.mcpMeetings.status(ownerDid, AbortSignal.timeout(config.sessionStatusTimeoutMs ?? MCP_STATUS_TIMEOUT_MS)) };
    statusReads.set(ownerDid, entry);
    entry.read.then((status) => {
      if (statusReads.get(ownerDid) !== entry) return;
      if (status.status === "active") entry.until = Date.now() + ACTIVE_STATUS_REUSE_MS;
      else statusReads.delete(ownerDid);
    }, () => { if (statusReads.get(ownerDid) === entry) statusReads.delete(ownerDid); });
    return entry.read;
  };

  /** The MCP serves an account only when the operator's flag and account list say so. */
  const mcpWiring = (address: string) => {
    const mcp = config.mcp;
    return mcp?.mcpGrants && mcp.mcpMeetings && mcp.mcpOwnerDidFor && mcp.mcpChatAccountAllowed?.(address) === true
      ? { mcpGrants: mcp.mcpGrants, mcpMeetings: mcp.mcpMeetings, mcpOwnerDidFor: mcp.mcpOwnerDidFor } : null;
  };

  router.post("/session", async (req: Request, res: Response) => {
    const user = requireUser(req, res);
    if (!user) return;
    const mcp = mcpWiring(user.address);
    if (!mcp) {
      res.status(404).json({ error: "agent_unavailable" });
      return;
    }
    const delegation = (req.body as { mcp?: { delegation?: unknown } } | undefined)?.mcp?.delegation;
    if (typeof delegation !== "string" || delegation.length === 0) {
      res.status(400).json({ error: "invalid_body", message: "Request body must include mcp.delegation" });
      return;
    }
    let mcpIdentity;
    try {
      mcpIdentity = extractPortableDelegationIdentity(deserialize(delegation));
    } catch {
      res.status(400).json({ error: "malformed", message: "Failed to parse delegation" });
      return;
    }
    if (!mcpIdentity) { res.status(400).json({ error: "invalid_delegation_identity" }); return; }
    if (normalizeAddress(mcpIdentity.ownerAddress) !== normalizeAddress(user.address)) { res.status(400).json({ error: "wrong_delegator" }); return; }
    const checked = validateSignedMcpGrant(delegation, mcp.mcpOwnerDidFor(user.address), mcp.mcpGrants.serviceDid);
    if (!checked.ok) { res.status(400).json({ error: checked.error }); return; }
    // The id the owner will revoke comes from the signed authorization, never from the unsigned summary field alone.
    const grantCid = config.grants ? signedGrantCid(delegation, config.grants.computeDelegationCid) : null;
    if (config.grants && grantCid === null) { res.status(400).json({ error: "grant_cid_mismatch" }); return; }
    // The id is written BEFORE the MCP is asked to accept, next to the earlier unexpired ids. So no grant is ever live
    // without a row naming it, and a failed accept cannot replace the id of a grant that is already live. If the accept
    // fails the row may name an id the MCP never took: the owner's revoke of it is harmless (the node treats a revoke of
    // an unknown or already-revoked id as ok), and the id drops from the row when its expiry passes.
    if (config.grants && grantCid !== null) {
      try {
        await config.grants.store.add(user.address, grantCid, grantExpiryMs(delegation));
      } catch {
        console.error("[agent] grant_cid_store_failed route=post");
        res.status(503).json({ error: "agent_grant_store_unavailable" });
        return;
      }
    }
    invalidate(addressToEntityId(user.address, agentId));
    forgetStatus(mcp.mcpOwnerDidFor(user.address));
    const startedAt = performance.now();
    try {
      const accepted = await mcp.mcpGrants.accept(delegation);
      // The MCP derives the owner from the signed grant: it must be this session's owner and our service DID.
      if (accepted.ownerDid !== mcp.mcpOwnerDidFor(user.address) || accepted.serviceDid !== mcp.mcpGrants.serviceDid) {
        res.status(502).json({ error: "mcp_grant_mismatch" });
        return;
      }
      res.status(200).json({ status: "active", transcriptStatus: "active", revision: "mcp", expiresAt: accepted.expiresAt });
    } catch (error) {
      const code = error instanceof McpPortError ? error.code : "";
      if (code === "GRANT_EXPIRED") res.status(400).json({ error: "delegation_expired" });
      else if (code === "GRANT_REJECTED" || code === "GRANT_REQUIRED") res.status(400).json({ error: "delegation_rejected" });
      else {
        logMcpUnavailable("post", error, startedAt);
        res.status(502).json({ error: "mcp_unavailable" });
      }
    }
  });

  router.delete("/session", async (req: Request, res: Response) => {
    const user = requireUser(req, res);
    if (!user) return;
    if (!mcpWiring(user.address)) {
      res.status(404).json({ error: "agent_unavailable" });
      return;
    }
    // The MCP has no revoke route: its grant ends at expiry, or when the owner revokes it on the node.
    res.status(409).json({ error: "disconnect_unsupported" });
  });

  // The owner has revoked these grants on the node, with its own signature. Their ids come out of the caller's own row so a
  // later Disconnect does not ask the owner to sign for them again. Nothing is revoked here and nothing else is changed:
  // the owner comes from the session, never from the body, and an id the row does not hold is ignored.
  router.post("/session/revoked", async (req: Request, res: Response) => {
    const user = requireUser(req, res);
    if (!user) return;
    const wiring = mcpWiring(user.address);
    if (!wiring || !config.grants) {
      res.status(404).json({ error: "agent_unavailable" });
      return;
    }
    const grantCids = (req.body as { grantCids?: unknown } | undefined)?.grantCids;
    if (!Array.isArray(grantCids) || grantCids.length === 0 || grantCids.length > MAX_REVOKED_GRANT_IDS
      || !grantCids.every((cid): cid is string => typeof cid === "string" && GRANT_CID_SHAPE.test(cid))) {
      res.status(400).json({ error: "invalid_body", message: "Request body must include 1 to 20 grantCids" });
      return;
    }
    forgetStatus(wiring.mcpOwnerDidFor(user.address));
    try {
      await config.grants.store.remove(user.address, grantCids);
    } catch {
      console.error("[agent] grant_cid_store_failed route=revoked");
      res.status(503).json({ error: "agent_grant_store_unavailable" });
      return;
    }
    res.status(204).end();
  });

  router.get("/session", async (req: Request, res: Response) => {
    const user = requireUser(req, res);
    if (!user) return;
    const mcp = mcpWiring(user.address);
    if (!mcp) {
      res.status(404).json({ error: "agent_unavailable" });
      return;
    }
    const startedAt = performance.now();
    // The grant ids are read beside the MCP's status, not after it.
    const ids = config.grants ? config.grants.store.current(user.address).catch(() => {
      // The ids are an addition: without them the owner's disconnect takes its other path.
      console.error("[agent] grant_cid_read_failed route=get");
      return [] as string[];
    }) : Promise.resolve([] as string[]);
    try {
      const status = await readStatus(mcp, mcp.mcpOwnerDidFor(user.address));
      const grantCids = await ids;
      res.status(200).json({ ...status, mcp: { serviceDid: mcp.mcpGrants.serviceDid, ...(grantCids.length > 0 ? { grantCids } : {}) } });
    } catch (error) {
      logMcpUnavailable("get", error, startedAt);
      res.status(502).json({ error: "mcp_unavailable" });
    }
  });

  return router;
}

/**
 * The node's id of the delegation carried by a serialized grant, or null when the grant's own `cid` field does not agree with it.
 * A grant whose authorization is a signed UCAN is hashed here; one that carries only the `Bearer <cid>` form names its id in the
 * authorization itself, which the node resolves on use. Either way the unsigned `cid` summary must equal the derived id.
 */
function signedGrantCid(serialized: string, computeDelegationCid: (authorization: string) => string): string | null {
  try {
    const parsed = JSON.parse(serialized) as { cid?: unknown; delegationHeader?: { Authorization?: unknown } };
    const auth = parsed.delegationHeader?.Authorization;
    if (typeof auth !== "string" || typeof parsed.cid !== "string" || parsed.cid.length === 0) return null;
    const bearer = auth.replace(/^Bearer\s+/i, "");
    const derived = bearer.includes(".") ? computeDelegationCid(bearer) : bearer;
    return derived === parsed.cid ? derived : null;
  } catch {
    return null;
  }
}

/** When the grant ends, as the validator reads it: the later of the signed expiry and the summary expiry (unix ms). */
function grantExpiryMs(serialized: string): number {
  const summary = Date.parse((JSON.parse(serialized) as { expiry?: string }).expiry ?? "");
  const signed = signedPayload(serialized)?.exp;
  return Math.max(Number.isFinite(summary) ? summary : 0, signed === null || signed === undefined ? 0 : signed * 1_000);
}

/**
 * Decode the (unverified) UCAN payload carried by a serialized delegation.
 *
 * The node verifies the signature on use; decoding here only lets the courier
 * read the SIGNED capability claim instead of the forgeable top-level
 * `resources`/`actions`/`expiry` summary. Never echo any part of it.
 */
function signedPayload(serialized: string): { att: Record<string, unknown>; exp: number | null } | null {
  try {
    const parsed = JSON.parse(serialized) as { delegationHeader?: { Authorization?: unknown } };
    const auth = parsed.delegationHeader?.Authorization;
    if (typeof auth !== "string") return null;
    const segment = auth.replace(/^Bearer\s+/i, "").split(".")[1];
    if (!segment) return null;
    const payload = JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as { att?: unknown; exp?: unknown };
    if (!payload.att || typeof payload.att !== "object" || Array.isArray(payload.att)) return null;
    return {
      att: payload.att as Record<string, unknown>,
      exp: typeof payload.exp === "number" && Number.isFinite(payload.exp) ? payload.exp : null,
    };
  } catch {
    return null;
  }
}

/**
 * Split a UCAN att resource URI into its parts.
 *
 * The canonical form is `<space>/<serviceShort>/<path...>`, where `<space>` is
 * the colon-form space id (`tinycloud:pkh:eip155:1:0x...:default`). A path may
 * itself contain slashes, so only the first two segments are positional.
 */
function parseAttUri(uri: string): { owner: string; space: string; service: string; path: string } | null {
  const segments = uri.split("/");
  const space = segments[0] ?? "";
  const service = segments[1] ?? "";
  const owner = space.split(":")[4] ?? "";
  if (!service || !owner) return null;
  return { owner, space, service, path: segments.slice(2).join("/") };
}

function attGrants(att: Record<string, unknown>): Array<{ owner: string; space: string; service: string; path: string; actions: string[] }> | null {
  const grants: Array<{ owner: string; space: string; service: string; path: string; actions: string[] }> = [];
  for (const [uri, abilities] of Object.entries(att)) {
    if (!abilities || typeof abilities !== "object" || Array.isArray(abilities)) return null;
    const actions = Object.keys(abilities as Record<string, unknown>);
    if (actions.length === 0) continue;
    const parsed = parseAttUri(uri);
    if (!parsed) return null;
    grants.push({ ...parsed, actions });
  }
  return grants;
}

/**
 * Read the exact child attenuation carried by the SDK's `Bearer <cid>` form.
 * The TinyCloud host verifies this attenuation against the signed CID parent
 * when the agent activates it; a wider forgery cannot activate, while a
 * narrower one only reduces the resulting child session.
 */
function cidBackedGrants(serialized: string): Array<{ owner: string; space: string; service: string; path: string; actions: string[] }> | null {
  try {
    const parsed = JSON.parse(serialized) as {
      cid?: unknown;
      delegationHeader?: { Authorization?: unknown };
      resources?: unknown;
    };
    const auth = parsed.delegationHeader?.Authorization;
    if (typeof auth !== "string" || typeof parsed.cid !== "string") return null;
    const bearer = auth.replace(/^Bearer\s+/i, "");
    if (bearer.includes(".") || bearer !== parsed.cid || !Array.isArray(parsed.resources)) return null;

    const grants: Array<{ owner: string; space: string; service: string; path: string; actions: string[] }> = [];
    for (const resource of parsed.resources) {
      if (!resource || typeof resource !== "object") return null;
      const entry = resource as { service?: unknown; space?: unknown; path?: unknown; actions?: unknown };
      if (
        typeof entry.service !== "string" ||
        typeof entry.space !== "string" ||
        typeof entry.path !== "string" ||
        !Array.isArray(entry.actions) ||
        !entry.actions.every((action) => typeof action === "string")
      ) return null;
      const owner = entry.space.split(":")[4] ?? "";
      if (!owner) return null;
      grants.push({
        owner,
        space: entry.space,
        service: entry.service.replace(/^tinycloud\./, ""),
        path: entry.path,
        actions: [...entry.actions],
      });
    }
    return grants.length > 0 ? grants : null;
  } catch {
    return null;
  }
}

/**
 * The exact grant the MCP accepts (js-sdk packages/mcp native-auth): SQL read on the connectors db and KV get/list on its
 * prefix, both in the owner's `applications` space, delegated to the MCP service DID, at most SESSION_EXPIRATION_MS (90 days
 * since TC-4601; the MCP's own native-auth ceiling must allow the same). The MCP re-verifies
 * the signature and the node enforces it on use; this courier gate stops a wrong audience, owner, space or scope before
 * anything is forwarded.
 */
const MCP_GRANT_CEILING: Array<{ service: string; path: string; actions: Set<string> }> = [
  { service: "sql", path: TRANSCRIPT_SQL, actions: new Set(["tinycloud.sql/read"]) },
  { service: "kv", path: TRANSCRIPT_KV, actions: new Set(["tinycloud.kv/get", "tinycloud.kv/list"]) },
];
const MCP_OWNER_DID = /^did:pkh:eip155:([1-9][0-9]*):(0x[0-9a-fA-F]{40})$/;

export function validateSignedMcpGrant(serialized: string, ownerDid: string, serviceDid: string): { ok: true } | { ok: false; error: string } {
  let parsed: { delegateDID?: unknown; expiry?: unknown; chainId?: unknown };
  try {
    parsed = JSON.parse(serialized) as { delegateDID?: unknown; expiry?: unknown; chainId?: unknown };
  } catch {
    return { ok: false, error: "malformed" };
  }
  if (typeof parsed.delegateDID !== "string" || parsed.delegateDID !== serviceDid) return { ok: false, error: "wrong_delegatee" };
  // The complete owner DID, chain included, is the authenticated session's; the grant's signed spaces and its chain must match it.
  const expectedOwner = MCP_OWNER_DID.exec(ownerDid);
  if (!expectedOwner || parsed.chainId !== Number(expectedOwner[1])) return { ok: false, error: "wrong_delegator" };
  const summaryExpiry = new Date(parsed.expiry as string);
  if (!Number.isFinite(summaryExpiry.getTime()) || summaryExpiry <= new Date()) return { ok: false, error: "delegation_expired" };
  const payload = signedPayload(serialized);
  const signedExpiryMs = payload?.exp === null || payload === null ? null : payload.exp * 1_000;
  if (signedExpiryMs !== null && signedExpiryMs <= Date.now()) return { ok: false, error: "delegation_expired" };
  const effectiveExpiryMs = signedExpiryMs === null ? summaryExpiry.getTime() : Math.max(summaryExpiry.getTime(), signedExpiryMs);
  if (effectiveExpiryMs - Date.now() > MAX_TRANSCRIPT_EXPIRY_MS) return { ok: false, error: "delegation_expiry_too_long" };

  // Exactly the two connector entries. Any other entry, including a capabilities entry, is refused: the MCP accepts exactly
  // these two effective permissions, and a real SDK delegation for them carries nothing else.
  const grants = payload ? attGrants(payload.att) : cidBackedGrants(serialized);
  if (!grants || grants.length !== MCP_GRANT_CEILING.length) return { ok: false, error: "mcp_grant_policy_exceeded" };
  const seen = new Set<string>();
  for (const grant of grants) {
    const expectedSpace = `tinycloud:pkh:eip155:${expectedOwner[1]}:${expectedOwner[2]}:applications`;
    if (grant.space.toLowerCase() !== expectedSpace.toLowerCase()) return { ok: false, error: "wrong_delegator" };
    const allowed = MCP_GRANT_CEILING.find((entry) => entry.service === grant.service && entry.path === grant.path);
    if (!allowed || seen.has(allowed.service)) return { ok: false, error: "mcp_grant_policy_exceeded" };
    if (grant.actions.length !== allowed.actions.size || grant.actions.some((action) => !allowed.actions.has(action))) {
      return { ok: false, error: "mcp_grant_policy_exceeded" };
    }
    seen.add(allowed.service);
  }
  return { ok: true };
}

function requireUser(req: Request, res: Response): { address: string } | null {
  if (!req.user) {
    res.status(401).json({ error: "unauthenticated", message: "Authentication required" });
    return null;
  }
  return req.user;
}
