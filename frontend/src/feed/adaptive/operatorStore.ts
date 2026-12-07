import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { appendFeedMessage, type FeedDatabase } from "@tinycloud/sdk-services/feed";
import { storageScopeFor, trackStorageWrites } from "../../lib/storageStatus";
import { cardMdAgents } from "../cardMd";
import { HOME_FEED_RESOURCE } from "../feedStore";
import { privateFeedDatabase } from "../privateFeedDatabase";
import type {
  CourierHandshakeRecord,
  FeedAgentRole,
  FeedOnboardingBrief,
  FeedOperatorStatus,
} from "./types";
import { FEED_AGENT_ROLES } from "./types";

export const OPERATOR_READY_KV_KEY = "xyz.tinycloud.tinychat/feed/operator_ready";
export const ONBOARDING_BRIEF_KV_KEY = "xyz.tinycloud.tinychat/feed/onboarding_brief";
export const COURIER_HANDSHAKE_KV_KEY = "xyz.tinycloud.tinychat/feed/courier_handshake";

/** SQL table in `xyz.tinycloud.tinychat/home_feed` where an onboarded Feed Agent sets `ready = 1`. */
export const FEED_OPERATOR_STATUS_SCHEMA = `CREATE TABLE IF NOT EXISTS feed_operator_status (
  agent_id TEXT PRIMARY KEY,
  ready INTEGER NOT NULL,
  label TEXT,
  peer_handle TEXT,
  roles_json TEXT,
  note TEXT,
  updated_at TEXT NOT NULL
)`;

/** SQL table in `home_feed` and each connected agent's `feed_responses_<id>` holding the user's onboarding brief. */
export const FEED_ONBOARDING_BRIEF_SCHEMA = `CREATE TABLE IF NOT EXISTS feed_onboarding_brief (
  id INTEGER PRIMARY KEY,
  brief_id TEXT NOT NULL,
  text TEXT NOT NULL,
  input_mode TEXT NOT NULL,
  target_mode TEXT NOT NULL,
  roles_json TEXT NOT NULL,
  peer_handle TEXT,
  created_at TEXT NOT NULL
)`;

const DISMISSED_CARD_KEY = "tinychat:adaptive-onboarding-card-dismissed:v1";

export function readOnboardingCardDismissed(accountKey?: string | null): boolean {
  try {
    if (typeof window === "undefined" || !window.localStorage) return false;
    const raw = window.localStorage.getItem(DISMISSED_CARD_KEY);
    if (!raw) return false;
    if (!accountKey) return raw === "1";
    const parsed = JSON.parse(raw) as unknown;
    return Boolean(parsed && typeof parsed === "object" && (parsed as Record<string, unknown>)[accountKey] === true);
  } catch {
    return false;
  }
}

export function saveOnboardingCardDismissed(dismissed: boolean, accountKey?: string | null): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    if (!accountKey) {
      if (dismissed) window.localStorage.setItem(DISMISSED_CARD_KEY, "1");
      else window.localStorage.removeItem(DISMISSED_CARD_KEY);
      return;
    }
    let map: Record<string, boolean> = {};
    try {
      const existing = JSON.parse(window.localStorage.getItem(DISMISSED_CARD_KEY) || "{}") as unknown;
      if (existing && typeof existing === "object" && !Array.isArray(existing)) {
        map = existing as Record<string, boolean>;
      }
    } catch {
      map = {};
    }
    if (dismissed) map[accountKey] = true;
    else delete map[accountKey];
    window.localStorage.setItem(DISMISSED_CARD_KEY, JSON.stringify(map));
  } catch {
    /* ignore storage limits */
  }
}

function parseRolesJson(raw: unknown): FeedAgentRole[] | undefined {
  let arr: unknown = raw;
  if (typeof arr === "string") {
    try {
      arr = JSON.parse(arr);
    } catch {
      return undefined;
    }
  }
  if (!Array.isArray(arr)) return undefined;
  const filtered = FEED_AGENT_ROLES.filter((r) => arr.includes(r));
  return filtered.length > 0 ? filtered : undefined;
}

/**
 * Unwraps TinyCloud SDK `tcw.kv.get()` responses, which return `{ data: <payload>, metadata? }`
 * (and `<payload>` itself may be a JSON string or already-parsed object).
 */
export function unwrapKvRecord(raw: unknown): Record<string, unknown> | null {
  let current: unknown = raw;
  if (current && typeof current === "object" && !Array.isArray(current) && "data" in (current as Record<string, unknown>)) {
    const inner = (current as Record<string, unknown>).data;
    if (inner !== undefined && inner !== null) {
      current = inner;
    }
  }
  if (typeof current === "string") {
    try {
      current = JSON.parse(current);
    } catch {
      return null;
    }
  }
  if (current && typeof current === "object" && !Array.isArray(current)) {
    return current as Record<string, unknown>;
  }
  return null;
}

function dbFor(tcw: TinyCloudWeb, resource: string): FeedDatabase {
  return privateFeedDatabase(trackStorageWrites(tcw.sql.db(resource) as FeedDatabase, storageScopeFor(tcw)));
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * Checks whether an onboarded Feed Agent has signaled readiness in TinyCloud via:
 * 1. KV beacon `xyz.tinycloud.tinychat/feed/operator_ready` (`{ ready: true, pairArtifact?, ... }`)
 * 2. `feed_operator_status` SQL table in `xyz.tinycloud.tinychat/home_feed` (`ready = 1`)
 * 3. Newly registered agent in `home_feed.feed_agents` compared to `baselineAgentIds`
 */
export async function checkFeedOperatorReady(
  tcw: TinyCloudWeb,
  options?: { baselineAgentIds?: ReadonlySet<string> },
): Promise<FeedOperatorStatus | null> {
  // 1. Check live KV beacon from network so we never miss a freshly written agent ready flag.
  try {
    const kvRes = await tcw.kv.get(OPERATOR_READY_KV_KEY, { source: "network" });
    if (kvRes.ok && kvRes.data !== undefined && kvRes.data !== null) {
      const rec = unwrapKvRecord(kvRes.data);
      if (rec && (rec.ready === true || rec.ready === 1 || rec.ready === "true")) {
        const label = nonEmptyString(rec.label);
        const peerHandle = nonEmptyString(rec.peerHandle);
        const note = nonEmptyString(rec.note);
        const pairArtifact = nonEmptyString(rec.pairArtifact ?? rec.pairCode ?? rec.courierPairCode);
        const finalArtifact = nonEmptyString(rec.finalArtifact ?? rec.finalCode);
        const roles = parseRolesJson(rec.roles);
        return {
          agentId: nonEmptyString(rec.agentId) ?? "feed-agent",
          ready: true,
          ...(label ? { label } : {}),
          ...(peerHandle ? { peerHandle } : {}),
          ...(roles ? { roles } : {}),
          ...(note ? { note } : {}),
          ...(pairArtifact ? { pairArtifact } : {}),
          ...(finalArtifact ? { finalArtifact } : {}),
          updatedAt: nonEmptyString(rec.updatedAt) ?? new Date().toISOString(),
        };
      }
    }
  } catch {
    /* ignore missing KV key */
  }

  // 2. Check `feed_operator_status` SQL table in `home_feed`.
  try {
    const homeDb = dbFor(tcw, HOME_FEED_RESOURCE);
    const probe = await homeDb.query<string>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'feed_operator_status'",
    );
    if (probe.ok && probe.data.rows.length > 0) {
      const res = await homeDb.query<unknown>(
        "SELECT agent_id, ready, label, peer_handle, roles_json, note, updated_at FROM feed_operator_status WHERE ready = 1 ORDER BY updated_at DESC LIMIT 1",
      );
      const row = res.ok ? res.data.rows[0] : undefined;
      if (row) {
        const roles = parseRolesJson(row[4]);
        return {
          agentId: String(row[0] ?? "feed-agent"),
          ready: true,
          ...(row[2] ? { label: String(row[2]) } : {}),
          ...(row[3] ? { peerHandle: String(row[3]) } : {}),
          ...(roles ? { roles } : {}),
          ...(row[5] ? { note: String(row[5]) } : {}),
          updatedAt: String(row[6] ?? new Date().toISOString()),
        };
      }
    }

    // 3. Detect a newly registered feed agent since onboarding opened.
    if (options?.baselineAgentIds) {
      const agentsRes = await homeDb.query<string>(
        "SELECT agent_id, label FROM feed_agents ORDER BY agent_id",
      );
      if (agentsRes.ok) {
        for (const row of agentsRes.data.rows) {
          const agentId = String(row[0] ?? "");
          if (agentId && !options.baselineAgentIds.has(agentId)) {
            return {
              agentId,
              ready: true,
              label: String(row[1] ?? agentId),
              updatedAt: new Date().toISOString(),
            };
          }
        }
      }
    }
  } catch {
    /* ignore read errors during polling */
  }

  return null;
}

/** Reads the TinyCloud KV Courier auto-pairing handshake record, if present. */
export async function readCourierHandshake(tcw: TinyCloudWeb): Promise<CourierHandshakeRecord | null> {
  try {
    const res = await tcw.kv.get(COURIER_HANDSHAKE_KV_KEY, { source: "network" });
    if (!res.ok || res.data === undefined || res.data === null) return null;
    const rec = unwrapKvRecord(res.data);
    if (!rec) return null;
    const phase = rec.phase;
    const handle = nonEmptyString(rec.handle);
    if ((phase !== "accept" && phase !== "final" && phase !== "paired") || !handle) return null;
    const acceptArtifact = nonEmptyString(rec.acceptArtifact);
    const finalArtifact = nonEmptyString(rec.finalArtifact ?? rec.finalCode);
    const pendingExpiresAt = typeof rec.pendingExpiresAt === "number" && Number.isFinite(rec.pendingExpiresAt)
      ? rec.pendingExpiresAt
      : undefined;
    return {
      phase,
      handle,
      ...(acceptArtifact ? { acceptArtifact } : {}),
      ...(finalArtifact ? { finalArtifact } : {}),
      ...(pendingExpiresAt !== undefined ? { pendingExpiresAt } : {}),
      updatedAt: nonEmptyString(rec.updatedAt) ?? new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

/** Writes the owner's Courier handshake response (`accept` or `paired`) to TinyCloud KV so the agent completes pairing automatically. */
export async function saveCourierHandshake(
  tcw: TinyCloudWeb,
  record: CourierHandshakeRecord,
): Promise<void> {
  await tcw.kv.put(COURIER_HANDSHAKE_KV_KEY, record);
}

const BRIEF_UPSERT_SQL = `INSERT INTO feed_onboarding_brief (id, brief_id, text, input_mode, target_mode, roles_json, peer_handle, created_at)
  VALUES (1, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    brief_id = excluded.brief_id,
    text = excluded.text,
    input_mode = excluded.input_mode,
    target_mode = excluded.target_mode,
    roles_json = excluded.roles_json,
    peer_handle = excluded.peer_handle,
    created_at = excluded.created_at`;

function briefParams(brief: FeedOnboardingBrief): Array<string | null> {
  return [
    brief.id,
    brief.text,
    brief.inputMode,
    brief.targetMode,
    JSON.stringify(brief.roles),
    brief.peerHandle ?? null,
    brief.createdAt,
  ];
}

/**
 * Persists the user's ideal-feed brief (text or speech transcript) into TinyCloud so an
 * onboarding or newly connected Feed Agent can read it immediately:
 * - KV `xyz.tinycloud.tinychat/feed/onboarding_brief`
 * - `home_feed.feed_onboarding_brief`
 * - Each connected agent's `feed_responses_<id>.feed_onboarding_brief` (isolated best-effort)
 */
export async function saveFeedOnboardingBrief(
  tcw: TinyCloudWeb,
  brief: FeedOnboardingBrief,
): Promise<void> {
  const params = briefParams(brief);
  await Promise.allSettled([
    tcw.kv.put(ONBOARDING_BRIEF_KV_KEY, brief),
    dbFor(tcw, HOME_FEED_RESOURCE).batch([
      { sql: FEED_ONBOARDING_BRIEF_SCHEMA },
      { sql: BRIEF_UPSERT_SQL, params },
    ]),
  ]);

  try {
    const agents = await cardMdAgents(dbFor(tcw, HOME_FEED_RESOURCE));
    await Promise.allSettled(
      agents.map((agent) =>
        dbFor(tcw, agent.responses).batch([
          { sql: FEED_ONBOARDING_BRIEF_SCHEMA },
          { sql: BRIEF_UPSERT_SQL, params },
        ]),
      ),
    );
  } catch {
    /* best-effort fan-out */
  }
}

/** SQL table in each connected agent's `feed_responses_<id>` holding direct prompts sent from Home's AskBox. */
export const FEED_INBOX_SCHEMA = `CREATE TABLE IF NOT EXISTS feed_inbox (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT NOT NULL UNIQUE,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL
)`;

export interface RegisteredFeedAgent {
  agentId: string;
  label: string;
  outputResource: string;
  responseResource: string;
}

/** Lists all connected Feed agents registered in `home_feed.feed_agents`. */
export async function listRegisteredFeedAgents(tcw: TinyCloudWeb): Promise<RegisteredFeedAgent[]> {
  try {
    const homeDb = dbFor(tcw, HOME_FEED_RESOURCE);
    const res = await homeDb.query<string>(
      "SELECT agent_id, label, output_resource, response_resource FROM feed_agents ORDER BY label",
    );
    if (!res.ok) return [];
    const agents: RegisteredFeedAgent[] = [];
    for (const row of res.data.rows) {
      const agentId = nonEmptyString(row[0]);
      const label = nonEmptyString(row[1]) ?? agentId;
      const outputResource = nonEmptyString(row[2]);
      const responseResource = nonEmptyString(row[3]);
      if (!agentId || !label || !outputResource || !responseResource) continue;
      agents.push({ agentId, label, outputResource, responseResource });
    }
    return agents;
  } catch {
    return [];
  }
}

/**
 * Sends a direct prompt from the Home AskBox to a connected Feed agent via TinyCloud:
 * 1. Always writes to `feed_inbox` inside the agent's `feed_responses_<id>` DB (triggering its live SQL hook).
 * 2. Also appends a `feed.direct_message` against the agent's latest published card (when one exists) so
 *    standard `listenFeedResponses` watchers receive it immediately with zero re-onboarding.
 */
export async function sendDirectMessageToFeedAgent(
  tcw: TinyCloudWeb,
  agent: RegisteredFeedAgent,
  rawText: string,
): Promise<{ messageId: string; deliveredViaCard: boolean }> {
  const text = rawText.trim();
  if (!text) throw new Error("Message cannot be empty");
  const messageId =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const createdAt = new Date().toISOString();
  const responsesDb = dbFor(tcw, agent.responseResource);
  const inboxRes = await responsesDb.batch([
    { sql: FEED_INBOX_SCHEMA },
    {
      sql: "INSERT INTO feed_inbox (message_id, text, created_at) VALUES (?, ?, ?)",
      params: [messageId, text, createdAt],
    },
  ]);
  if (!inboxRes.ok) {
    throw new Error(inboxRes.error?.message ?? "Could not deliver message to agent");
  }

  let deliveredViaCard = false;
  try {
    const outputDb = dbFor(tcw, agent.outputResource);
    const latest = await outputDb.query<string>(
      "SELECT card_json FROM feed_cards ORDER BY sequence DESC LIMIT 1",
    );
    const cardJson = latest.ok ? latest.data.rows[0]?.[0] : undefined;
    if (typeof cardJson === "string" && cardJson) {
      const card = JSON.parse(cardJson) as { cardId?: string; revision?: number; issuanceId?: string };
      if (card.cardId && typeof card.revision === "number" && card.issuanceId) {
        const msgRes = await appendFeedMessage(
          outputDb,
          responsesDb,
          {
            responseId: messageId,
            cardId: card.cardId,
            revision: card.revision,
            issuanceId: card.issuanceId,
            kind: "message",
            text,
            createdAt,
          },
          {
            type: "feed.direct_message",
            version: 1,
            data: { messageId, text, createdAt },
          },
        );
        deliveredViaCard = msgRes.ok;
      }
    }
  } catch {
    /* feed_inbox write already succeeded; card-level echo is best-effort for listenFeedResponses watchers */
  }

  return { messageId, deliveredViaCard };
}

/**
 * Delivers any saved `onboarding_brief` in TinyCloud KV to all currently registered feed agents'
 * `feed_responses_<id>` tables—so an agent that finishes connecting *after* the user described their
 * ideal feed still receives the brief automatically without manual resend.
 */
export async function syncOnboardingBriefToAgents(tcw: TinyCloudWeb): Promise<void> {
  try {
    const kvRes = await tcw.kv.get(ONBOARDING_BRIEF_KV_KEY, { source: "network" });
    if (!kvRes.ok || kvRes.data === undefined || kvRes.data === null) return;
    const rec = unwrapKvRecord(kvRes.data);
    if (!rec) return;
    const id = nonEmptyString(rec.id);
    const text = nonEmptyString(rec.text);
    const createdAt = nonEmptyString(rec.createdAt);
    if (!id || !text || !createdAt) return;
    const brief: FeedOnboardingBrief = {
      id,
      text,
      inputMode: rec.inputMode === "voice" || rec.inputMode === "mixed" ? rec.inputMode : "text",
      targetMode: rec.targetMode === "private_agent" ? "private_agent" : "courier_peer",
      roles: parseRolesJson(rec.roles) ?? [...FEED_AGENT_ROLES],
      ...(nonEmptyString(rec.peerHandle) ? { peerHandle: nonEmptyString(rec.peerHandle) } : {}),
      createdAt,
    };
    const params = briefParams(brief);
    const agents = await cardMdAgents(dbFor(tcw, HOME_FEED_RESOURCE));
    await Promise.allSettled(
      agents.map((agent) =>
        dbFor(tcw, agent.responses).batch([
          { sql: FEED_ONBOARDING_BRIEF_SCHEMA },
          { sql: BRIEF_UPSERT_SQL, params },
        ]),
      ),
    );
  } catch {
    /* best-effort background sync */
  }
}
