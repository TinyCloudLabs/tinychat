import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { FeedDatabase } from "@tinycloud/sdk-services/feed";
import { cardMdAgents } from "../cardMd";
import { createDefaultFeedPolicy } from "./parse";
import { clearFeedPolicy, deliverFeedPolicy, feedPolicyVersion, readFeedPolicy, saveFeedPolicy } from "./store";

function sqliteFeedDatabase(): FeedDatabase {
  const sqlite = new Database(":memory:");
  const run = (sql: string, params: unknown[] = []) => sqlite.query(sql).values(...(params as never[]));
  return {
    async query(sql: string, params?: unknown[]) {
      try {
        const statement = sqlite.query(sql);
        const rows = statement.values(...((params ?? []) as never[]));
        return { ok: true, data: { columns: statement.columnNames, rows, rowCount: rows.length } };
      } catch (error) {
        return { ok: false, error: { code: "SQL_ERROR", message: String(error), service: "sql" } };
      }
    },
    async execute(sql: string, params?: unknown[]) {
      try {
        run(sql, params);
        return { ok: true, data: { changes: sqlite.query("SELECT changes()").values()[0]![0], lastInsertRowId: 0 } };
      } catch (error) {
        return { ok: false, error: { code: "SQL_ERROR", message: String(error), service: "sql" } };
      }
    },
    async batch(statements: { sql: string; params?: unknown[] }[]) {
      try {
        sqlite.transaction(() => {
          for (const { sql, params } of statements) run(sql, params);
        })();
        return { ok: true, data: { results: [] } };
      } catch (error) {
        return { ok: false, error: { code: "SQL_ERROR", message: String(error), service: "sql" } };
      }
    },
  } as unknown as FeedDatabase;
}

const at = new Date("2026-12-05T20:30:00.000Z");
const agentRow = (token: string) => [
  token,
  "did:key:z" + token,
  token,
  `xyz.tinycloud.tinychat/feed/feed_output_${token}`,
  `xyz.tinycloud.tinychat/feed/feed_responses_${token}`,
];

async function registryOf(rows: unknown[][]): Promise<FeedDatabase> {
  const registry = sqliteFeedDatabase();
  await registry.batch([
    {
      sql: "CREATE TABLE feed_agents (agent_id TEXT PRIMARY KEY, agent_did TEXT NOT NULL, label TEXT NOT NULL, output_resource TEXT NOT NULL UNIQUE, response_resource TEXT NOT NULL UNIQUE, authorization_json TEXT NOT NULL DEFAULT '{}')",
    },
    ...rows.map((row) => ({
      sql: "INSERT INTO feed_agents (agent_id, agent_did, label, output_resource, response_resource) VALUES (?, ?, ?, ?, ?)",
      params: row,
    })),
  ]);
  return registry;
}

test("fresh space returns null without throwing; save persists singleton row with sha256 version; clear removes it", async () => {
  const db = sqliteFeedDatabase();
  expect(await readFeedPolicy(db)).toBeNull();

  const policy = createDefaultFeedPolicy("Sam's Rhythm");
  const saved = await saveFeedPolicy(db, policy, "Morning meetings + evening meditation", at);
  expect(saved.version).toBe(feedPolicyVersion(saved.policyJson));
  expect(await readFeedPolicy(db)).toEqual(saved);

  await clearFeedPolicy(db);
  expect(await readFeedPolicy(db)).toBeNull();
});

test("deliverFeedPolicy syncs to every connected agent response DB and isolates single-agent failures", async () => {
  const owner = sqliteFeedDatabase();
  const saved = await saveFeedPolicy(owner, createDefaultFeedPolicy("Daily"), "Gene Keys + health", at);
  const agents = await cardMdAgents(await registryOf([agentRow("curator"), agentRow("broken"), agentRow("holden")]));
  const dbs = new Map<string, FeedDatabase>();
  const broken = {
    query: async () => ({ ok: false, error: { code: "SQL_ERROR", message: "down", service: "sql" } }),
    batch: async () => ({ ok: false, error: { code: "SQL_ERROR", message: "down", service: "sql" } }),
  } as unknown as FeedDatabase;

  const database = (resource: string) => {
    if (resource.endsWith("_broken")) return broken;
    if (!dbs.has(resource)) dbs.set(resource, sqliteFeedDatabase());
    return dbs.get(resource)!;
  };

  const results = await deliverFeedPolicy(saved, agents, database);
  expect(results).toEqual([
    { sourceId: "broken", ok: false },
    { sourceId: "curator", ok: true },
    { sourceId: "holden", ok: true },
  ]);
  expect(await readFeedPolicy(database("xyz.tinycloud.tinychat/feed/feed_responses_curator"))).toEqual(saved);
  expect(await readFeedPolicy(database("xyz.tinycloud.tinychat/feed/feed_responses_holden"))).toEqual(saved);

  // Clearing propagates cleanly to healthy agents.
  await deliverFeedPolicy(null, agents.filter((a) => a.sourceId !== "broken"), database);
  expect(await readFeedPolicy(database("xyz.tinycloud.tinychat/feed/feed_responses_curator"))).toBeNull();
});
