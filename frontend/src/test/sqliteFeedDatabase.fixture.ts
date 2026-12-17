import { Database } from "bun:sqlite";
import type { FeedDatabase } from "@tinycloud/sdk-services/feed";

/** An empty owner database in memory, with the result shapes TinyCloud SQL returns. */
export function sqliteFeedDatabase(): FeedDatabase {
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
