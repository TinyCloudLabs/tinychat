// What "For you" learned from its owner, kept in the owner-only `threads` SQL database beside `feed_policy`. A connected
// agent's grant covers `home_feed` and `feed/` only, so no agent reads or writes these tables, and nothing here is
// copied to one.
//
//   feed_ml_scores    one first look per card and content
//   feed_ml_events    one row per visit: facts about the open cards and what the owner did, never the cards' text
//   feed_ml_model     the latest model and its replay (one row)
//   feed_ml_settings  whether the owner turned learning on (one row; no row means off)
import { RANK_TOPICS, type FirstLookScore, type RankSession, type RankTopic } from "@tinyboilerplate/core/feed/ranker";
import type { FeedDatabase } from "@tinycloud/sdk-services/feed";
import { countOutcomes, parseLearnedState, type LearnedState } from "./learn";

const DAY_MS = 86_400_000;
export const RETENTION_MS = 180 * DAY_MS;
/** The newest visits kept. Each holds every card that was open, so the log stays within a few megabytes. */
export const KEPT_VISITS = 60;
const VISITS_PER_WRITE = 5;

/** No CHECK referencing columns: TinyCloud node SQL authorizer rejects column-reading CHECKs. */
const SCORES_SCHEMA = `CREATE TABLE IF NOT EXISTS feed_ml_scores (
  card_key TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  score REAL NOT NULL,
  topic TEXT NOT NULL,
  why TEXT,
  scored_at INTEGER NOT NULL,
  PRIMARY KEY (card_key, content_hash)
)`;
const EVENTS_SCHEMA = `CREATE TABLE IF NOT EXISTS feed_ml_events (
  started_at INTEGER PRIMARY KEY,
  outcomes INTEGER NOT NULL,
  visit_json TEXT NOT NULL
)`;
const MODEL_SCHEMA = `CREATE TABLE IF NOT EXISTS feed_ml_model (
  id INTEGER PRIMARY KEY,
  state_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
)`;
const SETTINGS_SCHEMA = `CREATE TABLE IF NOT EXISTS feed_ml_settings (
  id INTEGER PRIMARY KEY,
  learn_order INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)`;

export interface StoredFirstLook extends FirstLookScore {
  scoredAtMs: number;
}
export const firstLookKey = (cardKey: string, contentHash: string) => `${cardKey}\u0000${contentHash}`;

function unwrap<T>(result: { ok: boolean; data?: T; error?: { message?: string } }): T {
  if (!result.ok) throw new Error(result.error?.message ?? "Feed ranker storage failed");
  return result.data as T;
}

/** Rows of one query, or none when the table was never created in this space. */
async function rowsOf(db: FeedDatabase, table: string, sql: string, params: (string | number)[] = []): Promise<unknown[][]> {
  const result = await db.query<unknown>(sql, params);
  if (result.ok) return result.data.rows as unknown[][];
  const { code } = result.error as { code?: string };
  if (code === "SQL_DATABASE_NOT_FOUND" || /no such table/i.test(result.error.message)) return [];
  // Redacted SQL errors omit the table's name: ask whether it exists before calling this a failure.
  if (code === "SQL_ERROR") {
    const probe = await db.query<string>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [table]);
    if (probe.ok && probe.data.rows.length === 0) return [];
  }
  throw new Error(result.error.message || "Feed ranker storage failed");
}

/** "Learn my order". Off until the owner turns it on. */
export async function readLearnSetting(db: FeedDatabase): Promise<boolean> {
  const rows = await rowsOf(db, "feed_ml_settings", "SELECT learn_order FROM feed_ml_settings WHERE id = 1");
  return Number(rows[0]?.[0]) === 1;
}

export async function saveLearnSetting(db: FeedDatabase, on: boolean, nowMs: number): Promise<void> {
  unwrap(await db.batch([
    { sql: SETTINGS_SCHEMA },
    {
      sql: `INSERT INTO feed_ml_settings (id, learn_order, updated_at) VALUES (1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET learn_order = excluded.learn_order, updated_at = excluded.updated_at`,
      params: [on ? 1 : 0, nowMs],
    },
  ]));
}

export async function readFirstLooks(db: FeedDatabase): Promise<Map<string, StoredFirstLook>> {
  const rows = await rowsOf(db, "feed_ml_scores", "SELECT card_key, content_hash, score, topic, why, scored_at FROM feed_ml_scores");
  return new Map(rows.flatMap(([cardKey, hash, score, topic, why, scoredAt]) =>
    RANK_TOPICS.includes(topic as RankTopic) && Number.isFinite(Number(score))
      ? [[firstLookKey(String(cardKey), String(hash)), {
          score: Number(score), topic: topic as RankTopic, ...(typeof why === "string" && why ? { why } : {}), scoredAtMs: Number(scoredAt),
        }] as const]
      : []));
}

export async function saveFirstLooks(db: FeedDatabase, looks: readonly { cardKey: string; contentHash: string; look: StoredFirstLook }[]): Promise<void> {
  if (!looks.length) return;
  // The first look at a card stands: a second device that scored it too changes nothing.
  unwrap(await db.batch([
    { sql: SCORES_SCHEMA },
    ...looks.map(({ cardKey, contentHash, look }) => ({
      sql: "INSERT OR IGNORE INTO feed_ml_scores (card_key, content_hash, score, topic, why, scored_at) VALUES (?, ?, ?, ?, ?, ?)",
      params: [cardKey, contentHash, look.score, look.topic, look.why ?? null, look.scoredAtMs],
    })),
  ]));
}

export async function readVisitLog(db: FeedDatabase): Promise<{ starts: Set<number>; outcomes: number }> {
  const rows = await rowsOf(db, "feed_ml_events", "SELECT started_at, outcomes FROM feed_ml_events");
  return { starts: new Set(rows.map(([startedAt]) => Number(startedAt))), outcomes: rows.reduce((sum, [, outcomes]) => sum + Number(outcomes), 0) };
}

export async function readVisits(db: FeedDatabase): Promise<RankSession[]> {
  const rows = await rowsOf(db, "feed_ml_events", "SELECT visit_json FROM feed_ml_events ORDER BY started_at DESC LIMIT ?", [KEPT_VISITS]);
  return rows.map(([json]) => JSON.parse(String(json)) as RankSession).reverse();
}

/** The log keeps facts and numbers: a first look's line of text stays in feed_ml_scores. */
function withoutText(session: RankSession): RankSession {
  return {
    ...session,
    items: session.items.map((item) => (item.firstLook ? { ...item, firstLook: { score: item.firstLook.score, topic: item.firstLook.topic } } : item)),
  };
}

/** Adds visits and lets go of old ones. A visit already kept stays as it was first written. */
export async function saveVisits(db: FeedDatabase, sessions: readonly RankSession[], nowMs: number): Promise<void> {
  if (!sessions.length) return;
  for (let start = 0; start < sessions.length; start += VISITS_PER_WRITE) {
    unwrap(await db.batch([
      { sql: EVENTS_SCHEMA },
      ...sessions.slice(start, start + VISITS_PER_WRITE).map((session) => ({
        sql: "INSERT OR IGNORE INTO feed_ml_events (started_at, outcomes, visit_json) VALUES (?, ?, ?)",
        params: [session.startMs, countOutcomes(session), JSON.stringify(withoutText(session))],
      })),
    ]));
  }
  unwrap(await db.batch([
    { sql: SCORES_SCHEMA },
    { sql: "DELETE FROM feed_ml_events WHERE started_at < ?", params: [nowMs - RETENTION_MS] },
    { sql: "DELETE FROM feed_ml_events WHERE started_at NOT IN (SELECT started_at FROM feed_ml_events ORDER BY started_at DESC LIMIT ?)", params: [KEPT_VISITS] },
    { sql: "DELETE FROM feed_ml_scores WHERE scored_at < ?", params: [nowMs - RETENTION_MS] },
  ]));
}

export async function readLearnedState(db: FeedDatabase): Promise<LearnedState | null> {
  const rows = await rowsOf(db, "feed_ml_model", "SELECT state_json FROM feed_ml_model WHERE id = 1");
  if (!rows[0]) return null;
  try {
    return parseLearnedState(JSON.parse(String(rows[0][0])));
  } catch {
    return null;
  }
}

export async function saveLearnedState(db: FeedDatabase, state: LearnedState): Promise<void> {
  unwrap(await db.batch([
    { sql: MODEL_SCHEMA },
    {
      sql: `INSERT INTO feed_ml_model (id, state_json, updated_at) VALUES (1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at`,
      params: [JSON.stringify(state), state.trainedAtMs],
    },
  ]));
}
