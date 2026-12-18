import { randomUUID } from "node:crypto";
import { assertKvResult, isKvMissingKeyResult, withSessionRefresh } from "@tinyboilerplate/server";
import type { TinyCloudNode } from "@tinycloud/node-sdk";
import { TINYCLOUD_FIND_MEETINGS, TINYCLOUD_LIST_MEETING_ACTIONS, TINYCLOUD_READ_MEETING, TINYCLOUD_SEARCH_TRANSCRIPTS } from "../mcp-meetings/tools.js";
import { emitToStdout, requestLogAccountHash } from "../request-context.js";
import { FEED_CHAT_TOOLS, isFeedChatTool } from "./feed-chat.js";
import { isVaultFileTool, TRUSTBOT_FILE_TOOLS } from "./files.js";
import type { OwnerDid, StandingArea } from "./standing-types.js";

export const READ_OUTCOMES = ["ok", "off", "no_grant", "not_owner", "expired", "revoked", "budget", "busy", "not_found", "unavailable", "error"] as const;
export type ReadOutcome = (typeof READ_OUTCOMES)[number];

export interface ReadAuditAttempt {
  at: string;
  owner: OwnerDid;
  /** Private bot key, stored only on the owner's retained row. Missing on Main's legacy records. */
  bot?: string;
  area: StandingArea;
  tool: string;
}

export interface ReadAudit {
  /** Commits the attempt before the tool can read. A write failure refuses the read. */
  begin(a: ReadAuditAttempt): Promise<string>;
  settle(id: string, outcome: ReadOutcome): Promise<void>;
  summary(owner: OwnerDid, fromIso: string, toIso: string): Promise<ReadSummary>;
}

export interface ReadSummary {
  owner: OwnerDid;
  from: string;
  to: string;
  days: { day: string; area: StandingArea; tool: string; ok: number; refused: number }[];
  total: number;
}

/** Read-attempt rows, in the backend's own space. A key root: listed in BACKEND_KV_ROOTS. */
export const TRUSTBOT_READ_AUDIT_KEY_PREFIX = "trustbot/read-audit/";
const OWNER_DID = /^did:pkh:eip155:1:0x[0-9a-f]{40}$/;
const KEY = /^trustbot\/read-audit\/(did:pkh:eip155:1:0x[0-9a-f]{40})\/(\d{4}-\d{2}-\d{2})\/(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\/[0-9a-f-]{36}$/;
const RETENTION_MS = 90 * 86_400_000;
const PAGE_SIZE = 100;
const OUTCOMES = new Set<ReadOutcome>(READ_OUTCOMES);

/** The meeting tools TrustBot may run, by the names the gateway serves them under. */
export const TRUSTBOT_MEETING_TOOLS = [
  TINYCLOUD_FIND_MEETINGS, TINYCLOUD_READ_MEETING, TINYCLOUD_SEARCH_TRANSCRIPTS, TINYCLOUD_LIST_MEETING_ACTIONS,
] as const;

export function readAuditArea(tool: string): StandingArea | undefined {
  if (isFeedChatTool(tool)) return "feed_chats";
  if (isVaultFileTool(tool)) return "files";
  if (TRUSTBOT_MEETING_TOOLS.some(name => name === tool)) return "meetings";
}

/**
 * One shipped line per settled read attempt (TC-4423): which area and tool, how it ended and the account's monthly
 * pseudonym. Each value comes from a closed list in this code and any other value ships as `other`. No owner DID,
 * arguments, content, timing or error text is a field.
 */
export interface TrustBotReadSettledEvent {
  event: "trustbot_read_settled";
  read_area: StandingArea | "other";
  read_tool: (typeof TRUSTBOT_MEETING_TOOLS)[number] | (typeof FEED_CHAT_TOOLS)[number] | (typeof TRUSTBOT_FILE_TOOLS)[number] | "other";
  read_outcome: ReadOutcome | "other";
  /** The 12-hex prefix of the request log's keyed monthly account pseudonym; omitted when no key is configured. */
  tenant_hash?: string;
}

const LOGGED_AREAS: readonly string[] = ["meetings", "feed_chats", "files"];
const LOGGED_TOOLS: readonly string[] = [...TRUSTBOT_MEETING_TOOLS, ...FEED_CHAT_TOOLS, ...TRUSTBOT_FILE_TOOLS];

export function readSettledEvent(attempt: { owner: OwnerDid; area: string; tool: string }, outcome: string): TrustBotReadSettledEvent {
  const hash = requestLogAccountHash(attempt.owner.slice(attempt.owner.lastIndexOf(":") + 1));
  return {
    event: "trustbot_read_settled",
    read_area: LOGGED_AREAS.find(value => value === attempt.area) as StandingArea | undefined ?? "other",
    read_tool: LOGGED_TOOLS.find(value => value === attempt.tool) as TrustBotReadSettledEvent["read_tool"] | undefined ?? "other",
    read_outcome: READ_OUTCOMES.find(value => value === outcome) ?? "other",
    ...(hash ? { tenant_hash: hash.slice(0, 12) } : {}),
  };
}

export type ReadSettledLog = (attempt: { owner: OwnerDid; area: string; tool: string }, outcome: string) => void;

/** Best effort, like the request record: building or writing the line never changes how a read ends. */
export const emitReadSettled: ReadSettledLog = (attempt, outcome) => {
  try { emitToStdout(readSettledEvent(attempt, outcome)); } catch { /* The audit row is the record; this line only makes it visible. */ }
};

type AuditRow = Pick<ReadAuditAttempt, "area" | "tool" | "bot"> & { outcome: ReadOutcome | "pending" };

function botField(bot?: string) {
  if (bot === undefined) return {};
  if (typeof bot !== "string" || !/^[0-9a-f]{32}$/.test(bot)) throw new Error("read_audit_invalid_bot");
  return { bot };
}

function timestamp(iso: string): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) throw new Error("read_audit_invalid_time");
  return new Date(time).toISOString();
}

function parseRow(value: string): AuditRow {
  const saved = JSON.parse(value) as Partial<AuditRow> | null;
  if (!saved || typeof saved.tool !== "string" || saved.area === undefined || readAuditArea(saved.tool) !== saved.area ||
    saved.outcome === undefined || (saved.outcome !== "pending" && !OUTCOMES.has(saved.outcome))) {
    throw new Error("read_audit_invalid_row");
  }
  return { area: saved.area, tool: saved.tool, outcome: saved.outcome, ...botField(saved.bot) };
}

function keyParts(key: string) {
  const match = KEY.exec(key);
  if (!match || !match[3]!.startsWith(match[2]!)) return undefined;
  return { owner: match[1]!, day: match[2]!, at: match[3]! };
}

async function* auditPages(node: TinyCloudNode, prefix: string) {
  let cursor: string | undefined;
  do {
    const page = await withSessionRefresh(node, async () => assertKvResult(await node.kv.list({ prefix, cursor, limit: PAGE_SIZE })));
    if (!page.ok || (page.data.truncated && !page.data.nextCursor) || (cursor && cursor === page.data.nextCursor)) {
      throw new Error("read_audit_listing_unavailable");
    }
    yield page.data.keys;
    cursor = page.data.nextCursor;
  } while (cursor);
}

/** `log` receives one event for each attempt that settles and for each attempt whose first write fails (an `unavailable` read). */
export function createReadAudit(node: TinyCloudNode, now = Date.now, log?: ReadSettledLog): ReadAudit {
  return {
    async begin({ owner, at, area, tool, bot }) {
      if (!OWNER_DID.test(owner) || readAuditArea(tool) !== area) throw new Error("read_audit_invalid_attempt");
      const time = timestamp(at);
      const id = `${TRUSTBOT_READ_AUDIT_KEY_PREFIX}${owner}/${time.slice(0, 10)}/${time}/${randomUUID()}`;
      const value: AuditRow = { area, tool, outcome: "pending", ...botField(bot) };
      try {
        const stored = await withSessionRefresh(node, async () =>
          assertKvResult(await node.kv.put(id, JSON.stringify(value), { ifNoneMatch: "*" })));
        if (!stored.ok) throw new Error("read_audit_write_unavailable");
      } catch (error) {
        // The read is refused when its attempt cannot be recorded, so the refusal is what ships.
        log?.({ owner, area, tool }, "unavailable");
        throw error;
      }
      return id;
    },
    async settle(id, outcome) {
      const parts = keyParts(id);
      if (!parts || !OUTCOMES.has(outcome)) throw new Error("read_audit_invalid_settlement");
      let written: AuditRow | undefined;
      await withSessionRefresh(node, async () => {
        written = undefined;
        const stored = assertKvResult(await node.kv.get<string>(id, { raw: true }));
        if (!stored.ok) throw new Error("read_audit_settlement_unavailable");
        const current = parseRow(stored.data.data);
        if (current.outcome === outcome) return;
        const ifMatch = stored.data.headers.etag;
        if (current.outcome !== "pending" || !ifMatch) throw new Error("read_audit_settlement_unavailable");
        assertKvResult(await node.kv.put(id, JSON.stringify({ ...current, outcome }), { ifMatch }));
        written = current;
      });
      // Once, and only for the call that wrote the outcome: a repeated settlement of the same row ships nothing.
      if (written) log?.({ owner: parts.owner, area: written.area, tool: written.tool }, outcome);
    },
    async summary(owner, fromIso, toIso) {
      if (!OWNER_DID.test(owner)) throw new Error("read_audit_invalid_owner");
      const from = timestamp(fromIso);
      const to = timestamp(toIso);
      if (from > to) throw new Error("read_audit_invalid_range");
      const retainedFrom = new Date(now() - RETENTION_MS).toISOString();
      const start = from < retainedFrom ? retainedFrom : from;
      if (start >= to) return { owner, from: fromIso, to: toIso, days: [], total: 0 };
      const byDay = new Map<string, ReadSummary["days"][number]>();
      let total = 0;
      for await (const page of auditPages(node, `${TRUSTBOT_READ_AUDIT_KEY_PREFIX}${owner}/`)) {
        const keys = page.filter(key => {
          const parts = keyParts(key);
          return parts?.owner === owner && parts.at >= start && parts.at < to;
        });
        if (keys.length === 0) continue;
        const batch = await withSessionRefresh(node, async () => assertKvResult(await node.kv.batchGet<string>(keys, { raw: true })));
        if (!batch.ok) throw new Error("read_audit_summary_unavailable");
        for (const { key, result } of batch.data.results) {
          const parts = keyParts(key);
          if (!parts || parts.owner !== owner || parts.at < start || parts.at >= to || isKvMissingKeyResult(result, key)) continue;
          assertKvResult(result);
          if (!result.ok) throw new Error("read_audit_summary_unavailable");
          const { area, tool, outcome } = parseRow(result.data.data);
          const day = parts.day;
          const group = `${day}/${area}/${tool}`;
          let counts = byDay.get(group);
          if (!counts) {
            counts = { day, area, tool, ok: 0, refused: 0 };
            byDay.set(group, counts);
          }
          // An interrupted attempt remains visible and is counted as refused.
          if (outcome === "ok") counts.ok++;
          else counts.refused++;
          total++;
        }
      }
      const days = [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, counts]) => counts);
      return { owner, from: fromIso, to: toIso, days, total };
    },
  };
}

/** Remove attempts older than 90 days, including interrupted attempts. */
export async function purgeReadAudit(node: TinyCloudNode, now = Date.now()): Promise<void> {
  const cutoff = new Date(now - RETENTION_MS).toISOString();
  for await (const page of auditPages(node, TRUSTBOT_READ_AUDIT_KEY_PREFIX)) {
    for (const key of page) {
      const parts = keyParts(key);
      if (!parts || parts.at >= cutoff) continue;
      await withSessionRefresh(node, async () => {
        const result = await node.kv.delete(key);
        if (!isKvMissingKeyResult(result, key)) assertKvResult(result);
      });
    }
  }
}

/** The backend's audit store and its retention sweep, including when standing access is off. */
export class RetainedReadAudit {
  readonly store: ReadAudit;

  constructor(node: TinyCloudNode) {
    this.store = createReadAudit(node, Date.now, emitReadSettled);
    let purging = false;
    const sweep = () => {
      if (purging) return;
      purging = true;
      void purgeReadAudit(node).catch(() => {}).finally(() => { purging = false; });
    };
    sweep();
    setInterval(sweep, 60 * 60_000).unref();
  }
}
