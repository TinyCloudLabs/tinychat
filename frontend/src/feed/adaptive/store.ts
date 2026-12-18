// feed_policy: the owner's programmable Feed algorithm and curator recipes.
//
// Security boundary (identical to cardMd.ts):
// - Master copy lives in the owner-only `threads` SQL database (table `feed_policy`, singleton id = 1).
//   A feed-only agent grant (`onboard --with feed`) covers only `home_feed` and `feed/`, so no
//   feed-scoped agent can tamper with the owner's ranking rules or curator recipes.
// - Each connected agent receives a read-only copy in its own response database (`feed_responses_<token>`),
//   which its feed token already reads, so Curator agents see updates automatically without a new grant.
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import type { FeedDatabase } from "@tinycloud/sdk-services/feed";
import {
  clearAccountFeedSyncCheck,
  clearFeedPolicyClearPending,
  isFeedPolicyClearPending,
  markFeedPolicyClearPending,
} from "../../lib/feedSyncCheck";
import { storageScopeFor, trackStorageWrites } from "../../lib/storageStatus";
import { THREADS_SQL_DB_NAME } from "../../lib/threadKeys";
import { cardMdAgents, type CardMdAgent } from "../cardMd";
import { HOME_FEED_RESOURCE } from "../feedStore";
import { privateFeedDatabase } from "../privateFeedDatabase";
import { parseFeedPolicy } from "./parse";
import type { FeedPolicyV1 } from "./types";

const POLICY_DATABASE = THREADS_SQL_DB_NAME;

/** No CHECK referencing columns: TinyCloud node SQL authorizer rejects column-reading CHECKs. */
export const FEED_POLICY_SCHEMA = `CREATE TABLE IF NOT EXISTS feed_policy (
  id INTEGER PRIMARY KEY,
  policy_json TEXT NOT NULL,
  prompt_text TEXT NOT NULL,
  version TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`;

const UPSERT = `INSERT INTO feed_policy (id, policy_json, prompt_text, version, updated_at) VALUES (1, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    policy_json = excluded.policy_json,
    prompt_text = excluded.prompt_text,
    version = excluded.version,
    updated_at = excluded.updated_at
  WHERE feed_policy.policy_json <> excluded.policy_json
     OR feed_policy.prompt_text <> excluded.prompt_text
     OR feed_policy.version <> excluded.version`;

export interface StoredFeedPolicy {
  policy: FeedPolicyV1;
  policyJson: string;
  promptText: string;
  version: string;
  updatedAt: string;
}

export interface FeedPolicyDelivery {
  sourceId: string;
  ok: boolean;
}

/** First 12 hex chars of sha256(policyJson): deterministic across devices and agents. */
export function feedPolicyVersion(policyJson: string): string {
  return bytesToHex(sha256(utf8ToBytes(policyJson))).slice(0, 12);
}

function unwrap<T>(result: { ok: boolean; data?: T; error?: { message?: string } }): T {
  if (!result.ok) throw new Error(result.error?.message ?? "feed_policy storage failed");
  return result.data as T;
}

function upsert(db: FeedDatabase, record: Omit<StoredFeedPolicy, "policy">) {
  return db.batch([
    { sql: FEED_POLICY_SCHEMA },
    { sql: UPSERT, params: [record.policyJson, record.promptText, record.version, record.updatedAt] },
  ]);
}

const TABLE_PROBE = "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'feed_policy'";

/**
 * Reads the stored `feed_policy` in a single query, or `null` when the table does not exist,
 * has no row, or holds invalid JSON. Never throws on a fresh space that has not created `feed_policy` yet.
 */
export async function readFeedPolicy(db: FeedDatabase): Promise<StoredFeedPolicy | null> {
  let result;
  try {
    result = await db.query<string>("SELECT policy_json, prompt_text, version, updated_at FROM feed_policy WHERE id = 1");
  } catch (error: unknown) {
    if (error instanceof Error && /no such table:\s*feed_policy/i.test(error.message)) return null;
    throw error;
  }
  if (!result.ok) {
    const msg = result.error?.message ?? "";
    const code = (result.error as { code?: string } | undefined)?.code;
    if (code === "SQL_DATABASE_NOT_FOUND" || /no such table:\s*feed_policy/i.test(msg)) return null;
    // Redacted SQL 400 errors omit the table name; probe sqlite_master only on that fallback path.
    if (code === "SQL_ERROR") {
      const probe = await db.query<string>(TABLE_PROBE);
      if (probe.ok && probe.data.rows.length === 0) return null;
    }
    throw new Error(msg || "feed_policy storage failed");
  }
  const row = result.data.rows[0];
  if (!row) return null;
  const [policyJsonRaw, promptTextRaw, versionRaw, updatedAtRaw] = row;
  const policyJson = String(policyJsonRaw);
  const policy = parseFeedPolicy(policyJson);
  if (!policy) return null;
  return {
    policy,
    policyJson,
    promptText: String(promptTextRaw),
    version: String(versionRaw),
    updatedAt: String(updatedAtRaw),
  };
}

/** Validates, persists, and returns the owner's `feed_policy`. */
export async function saveFeedPolicy(
  db: FeedDatabase,
  policy: FeedPolicyV1,
  promptText: string,
  now: Date = new Date(),
): Promise<StoredFeedPolicy> {
  const validated = parseFeedPolicy(policy);
  if (!validated) throw new Error("Invalid feed_policy payload");
  const policyJson = JSON.stringify(validated);
  const version = feedPolicyVersion(policyJson);
  const updatedAt = now.toISOString();
  unwrap(await upsert(db, { policyJson, promptText, version, updatedAt }));
  return { policy: validated, policyJson, promptText, version, updatedAt };
}

/** Removes the owner's custom `feed_policy` (reverts feed to default sorting). */
export async function clearFeedPolicy(db: FeedDatabase): Promise<void> {
  const probe = unwrap(await db.query<string>(TABLE_PROBE));
  if (probe.rows.length === 0) return;
  unwrap(await db.execute("DELETE FROM feed_policy WHERE id = 1"));
}

async function copyMatches(db: FeedDatabase, record: StoredFeedPolicy): Promise<boolean> {
  try {
    const copy = await readFeedPolicy(db);
    return (
      copy !== null &&
      copy.policyJson === record.policyJson &&
      copy.promptText === record.promptText &&
      copy.version === record.version
    );
  } catch {
    return false;
  }
}

/**
 * Delivers the master `feed_policy` (or clears it when `record` is null) to every connected agent's
 * response database. Each agent runs in isolation: one failure never blocks the others.
 */
export async function deliverFeedPolicy(
  record: StoredFeedPolicy | null,
  agents: readonly CardMdAgent[],
  database: (resource: string) => FeedDatabase,
): Promise<FeedPolicyDelivery[]> {
  const settled = await Promise.allSettled(
    agents.map(async (agent) => {
      const db = database(agent.responses);
      if (!record) {
        await clearFeedPolicy(db);
        return;
      }
      if (await copyMatches(db, record)) return;
      unwrap(await upsert(db, record));
    }),
  );
  return agents.map((agent, index) => ({
    sourceId: agent.sourceId,
    ok: settled[index]!.status === "fulfilled",
  }));
}

function database(tcw: TinyCloudWeb, resource: string): FeedDatabase {
  return privateFeedDatabase(trackStorageWrites(tcw.sql.db(resource) as FeedDatabase, storageScopeFor(tcw)));
}

export function feedPolicyDatabase(tcw: TinyCloudWeb): FeedDatabase {
  return database(tcw, POLICY_DATABASE);
}

export interface SyncFeedPolicyOptions {
  /** Reuse already-validated agents from `feedStore`'s registry read instead of re-querying `feed_agents`. */
  agents?: readonly CardMdAgent[];
  /** Reuse an already-read master `feed_policy` record instead of re-reading `threads`. */
  record?: StoredFeedPolicy | null;
  /**
   * When true and no master `feed_policy` exists (`record === null`), skip probing every
   * agent's response DB for `clearFeedPolicy`. Explicit owner clears omit this flag so
   * existing agent copies are deleted.
   */
  skipClearWhenNull?: boolean;
}

export {
  clearFeedPolicyClearPending,
  isFeedPolicyClearPending,
  markFeedPolicyClearPending,
};

const NO_SPACE = "feed_policy needs a signed-in TinyCloud space";
interface SyncFeedPolicyEntry {
  running: Promise<FeedPolicyDelivery[]>;
  next?: Promise<FeedPolicyDelivery[]>;
  nextTcw?: TinyCloudWeb;
  nextOptions?: SyncFeedPolicyOptions;
}
const syncing = new Map<string, SyncFeedPolicyEntry>();

async function syncOnce(tcw: TinyCloudWeb, options?: SyncFeedPolicyOptions): Promise<FeedPolicyDelivery[]> {
  const record = options && "record" in options ? (options.record ?? null) : await readFeedPolicy(feedPolicyDatabase(tcw));
  const clearPending = isFeedPolicyClearPending(tcw);
  if (!record && options?.skipClearWhenNull && !clearPending) return [];
  const agents = options?.agents ?? await cardMdAgents(database(tcw, HOME_FEED_RESOURCE));
  const deliveries = await deliverFeedPolicy(record, agents, (resource) => database(tcw, resource));
  const allOk = deliveries.every((item) => item.ok);
  if (!record) {
    if (allOk) {
      clearFeedPolicyClearPending(tcw);
    } else {
      // Ensure any agent that missed a clear is retried on the next passive sync.
      markFeedPolicyClearPending(tcw);
      clearAccountFeedSyncCheck(tcw.did, tcw.spaceId);
    }
  } else if (allOk && clearPending) {
    clearFeedPolicyClearPending(tcw);
  }
  return deliveries;
}

/** Single-flight per-account sync of `feed_policy` from master `threads` DB to connected agents. */
export function syncFeedPolicy(tcw: TinyCloudWeb, options?: SyncFeedPolicyOptions): Promise<FeedPolicyDelivery[]> {
  const space = tcw.spaceId;
  if (!space) return Promise.reject(new Error(NO_SPACE));
  const run = (runTcw: TinyCloudWeb, runOptions?: SyncFeedPolicyOptions): Promise<FeedPolicyDelivery[]> => {
    const running = syncOnce(runTcw, runOptions);
    syncing.set(space, { running });
    void running.catch(() => {}).finally(() => {
      if (syncing.get(space)?.running === running && !syncing.get(space)?.next) syncing.delete(space);
    });
    return running;
  };
  const current = syncing.get(space);
  if (!current) return run(tcw, options);
  current.nextTcw = tcw;
  if (!current.next) {
    current.nextOptions = options ? { ...options } : undefined;
    current.next = current.running.catch(() => []).then(() => run(current.nextTcw ?? tcw, current.nextOptions));
  } else {
    // When multiple calls coalesce behind an in-flight sync, drop any pre-read `record` so the
    // queued run reads fresh master state from `threads`, and never let a passive
    // `skipClearWhenNull: true` caller mask an explicit non-skipping clear.
    const prevSkip = Boolean(current.nextOptions?.skipClearWhenNull);
    const nextSkip = Boolean(options?.skipClearWhenNull);
    current.nextOptions = {
      ...(options?.agents !== undefined ? { agents: options.agents } : {}),
      skipClearWhenNull: prevSkip && nextSkip,
    };
  }
  return current.next;
}
