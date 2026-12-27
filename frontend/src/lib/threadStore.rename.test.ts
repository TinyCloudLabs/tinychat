import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { appendCompaction, appendMessage, DEFAULT_TITLE, getLatestCompaction, getThread, isKnownThreadId, listThreads, normalizeUserTitle, setThreadTitle, useLocalThreadStorage, deleteThread } from "./threadStore";

class SqlService {
  readonly sqlite = new Database(":memory:");
  beforeBatch: (() => void) | null = null;
  constructor(private readonly autocommitBatch = false) {}
  query = async (sql: string, params: unknown[] = []) => {
    try {
      return { ok: true as const, data: { rows: this.sqlite.query(sql).values(...(params as never[])) } };
    } catch (error) {
      return { ok: false as const, error: { code: "SQL", message: String(error) } };
    }
  };
  execute = async (sql: string, params: unknown[] = []) => {
    try {
      const { changes } = this.sqlite.query(sql).run(...(params as never[]));
      return { ok: true as const, data: { changes } };
    } catch (error) {
      return { ok: false as const, error: { code: "SQL", message: String(error) } };
    }
  };
  batch = async (operations: Array<{ sql: string; params?: unknown[] }>) => {
    try {
      this.beforeBatch?.();
      this.beforeBatch = null;
      const run = () => {
        for (const op of operations) this.sqlite.query(op.sql).run(...((op.params ?? []) as never[]));
      };
      if (this.autocommitBatch) run();
      else this.sqlite.transaction(run)();
      return { ok: true as const, data: { rows: [] } };
    } catch (error) {
      return { ok: false as const, error: { code: "SQL", message: String(error) } };
    }
  };
  /** What another device would write: the same two rows, straight into the database. */
  renameElsewhere(id: string, title: string) {
    this.sqlite.run("INSERT OR REPLACE INTO settings (key, value) VALUES (?, '1')", [`thread-title-user:${id}`]);
    this.sqlite.run("UPDATE threads SET title = ? WHERE id = ?", [title, id]);
  }
}

function tcwFor(service: SqlService): TinyCloudWeb {
  return { did: `did:test:${crypto.randomUUID()}`, sql: { db: () => service } } as unknown as TinyCloudWeb;
}

const user = (id: string, text: string) => ({ message: { id, role: "user", content: [{ type: "text", text }] } }) as never;
const assistant = (id: string, text: string) => ({ message: { id, role: "assistant", content: [{ type: "text", text }] } }) as never;

function titleRow(service: SqlService, id: string): string | null {
  const rows = service.sqlite.query("SELECT title FROM threads WHERE id = ?").values(id);
  return rows.length ? String(rows[0]![0]) : null;
}
function marker(service: SqlService, id: string): boolean {
  return service.sqlite.query("SELECT 1 FROM settings WHERE key = ?").values(`thread-title-user:${id}`).length > 0;
}

describe("renaming a chat", () => {
  test("the title and its user-set marker are stored in the space database", async () => {
    const service = new SqlService();
    const tcw = tcwFor(service);
    await appendMessage(tcw, "t1", user("m1", "Plan the offsite"));
    expect(titleRow(service, "t1")).toBe("Plan the offsite");
    expect(marker(service, "t1")).toBe(false);

    await setThreadTitle(tcw, "t1", "  Offsite   plan ");
    expect(titleRow(service, "t1")).toBe("Offsite plan");
    expect(service.sqlite.query("SELECT key, value FROM settings").values()).toEqual([["thread-title-user:t1", "1"]]);
    expect((await listThreads(tcw))[0]?.title).toBe("Offsite plan");
    expect((await getThread(tcw, "t1"))?.title).toBe("Offsite plan");
  });

  test("a later message does not retitle a renamed chat", async () => {
    const service = new SqlService();
    const tcw = tcwFor(service);
    await appendMessage(tcw, "t1", user("m1", "First"));
    await setThreadTitle(tcw, "t1", "Mine");
    await appendMessage(tcw, "t1", assistant("m2", "Reply"));
    await appendMessage(tcw, "t1", user("m3", "Second"));
    expect(titleRow(service, "t1")).toBe("Mine");
  });

  test("a rename that lands between the auto-title's read and write wins", async () => {
    const service = new SqlService();
    const tcw = tcwFor(service);
    await appendMessage(tcw, "t1", user("m1", "x"));
    // Back to the default title so the next user message derives one.
    service.sqlite.run("UPDATE threads SET title = ? WHERE id = ?", [DEFAULT_TITLE, "t1"]);
    service.beforeBatch = () => service.renameElsewhere("t1", "Renamed meanwhile");
    await appendMessage(tcw, "t1", user("m2", "Derived title text"));
    expect(titleRow(service, "t1")).toBe("Renamed meanwhile");
    expect((await listThreads(tcw))[0]?.title).toBe("Renamed meanwhile");
  });

  test("a chat renamed to the default title stays that title", async () => {
    const service = new SqlService();
    const tcw = tcwFor(service);
    await appendMessage(tcw, "t1", user("m1", "First"));
    await setThreadTitle(tcw, "t1", DEFAULT_TITLE);
    await appendMessage(tcw, "t1", user("m2", "Second"));
    expect(titleRow(service, "t1")).toBe(DEFAULT_TITLE);
  });

  test("clearing the title returns to the auto title and re-enables auto-titling", async () => {
    const service = new SqlService();
    const tcw = tcwFor(service);
    await appendMessage(tcw, "t1", user("m1", "Original question"));
    await setThreadTitle(tcw, "t1", "Mine");
    await setThreadTitle(tcw, "t1", "   ");
    expect(titleRow(service, "t1")).toBe("Original question");
    expect(marker(service, "t1")).toBe(false);

    service.sqlite.run("UPDATE threads SET title = ? WHERE id = ?", [DEFAULT_TITLE, "t1"]);
    await appendMessage(tcw, "t1", user("m2", "Another"));
    expect(titleRow(service, "t1")).toBe("Another");
  });

  test("deleting a chat removes its title marker and saved summaries, but not another chat’s summaries", async () => {
    const service = new SqlService();
    const tcw = tcwFor(service);
    await appendMessage(tcw, "t1", user("m1", "First"));
    await appendMessage(tcw, "t2", user("m2", "Second"));
    await setThreadTitle(tcw, "t1", "Mine");
    await appendCompaction(tcw, "t1", "m1", "First summary");
    await appendCompaction(tcw, "t2", "m2", "Second summary");
    await deleteThread(tcw, "t1");
    expect(marker(service, "t1")).toBe(false);
    expect(await getLatestCompaction(tcw, "t1")).toBeNull();
    expect(service.sqlite.query("SELECT thread_id, summary FROM compactions").values()).toEqual([["t2", "Second summary"]]);
  });

  test("renaming a chat that does not exist stores nothing", async () => {
    const service = new SqlService();
    const tcw = tcwFor(service);
    await appendMessage(tcw, "t1", user("m1", "First"));
    await setThreadTitle(tcw, "ghost", "Nope");
    expect(marker(service, "ghost")).toBe(false);
  });

  test("local storage follows the same rules", async () => {
    const tcw = useLocalThreadStorage({ did: "did:test:local-rename" } as unknown as TinyCloudWeb);
    await appendMessage(tcw, "t1", user("m1", "First"));
    await setThreadTitle(tcw, "t1", "Mine");
    await appendMessage(tcw, "t1", user("m2", "Second"));
    expect((await getThread(tcw, "t1"))?.title).toBe("Mine");
    await setThreadTitle(tcw, "t1", "");
    expect((await getThread(tcw, "t1"))?.title).toBe("First");
  });
});

describe("deleting a chat", () => {
  const targets = [
    ["compactions", "thread_id"],
    ["messages", "thread_id"],
    ["settings", "key"],
    ["threads", "id"],
  ] as const;

  for (const [failureAt, [table]] of targets.entries()) {
    test(`a failure deleting ${table} leaves the chat retryable without touching another chat`, async () => {
      const service = new SqlService(true);
      try {
        const tcw = tcwFor(service);
        const id = `delete-${table}`;
        const other = `keep-${table}`;
        const rows = (chat: string) => targets.map(([name, column]) =>
          service.sqlite.query(`SELECT * FROM ${name} WHERE ${column} = ?`)
            .values(name === "settings" ? `thread-title-user:${chat}` : chat));
        for (const chat of [id, other]) {
          await appendMessage(tcw, chat, user(`msg-${chat}`, chat));
          await setThreadTitle(tcw, chat, "A named chat");
          await appendCompaction(tcw, chat, `msg-${chat}`, `Summary of ${chat}`);
        }
        await listThreads(tcw);
        const before = rows(id);
        const untouched = rows(other);
        service.sqlite.run(`CREATE TRIGGER refuse_delete BEFORE DELETE ON ${table}
          BEGIN SELECT RAISE(ABORT, 'delete interrupted'); END`);

        await expect(deleteThread(tcw, id)).rejects.toThrow("delete interrupted");
        expect(titleRow(service, id)).toBe("A named chat");
        expect(isKnownThreadId(tcw, id)).toBe(true);
        expect((await getLatestCompaction(tcw, id))?.summary).toBe(`Summary of ${id}`);
        expect(rows(id)).toEqual(before.map((values, index) => index < failureAt ? [] : values));
        expect(rows(other)).toEqual(untouched);

        service.sqlite.run("DROP TRIGGER refuse_delete");
        await deleteThread(tcw, id);
        expect(rows(id)).toEqual([[], [], [], []]);
        expect(isKnownThreadId(tcw, id)).toBe(false);
        expect(await getLatestCompaction(tcw, id)).toBeNull();
        expect(rows(other)).toEqual(untouched);
      } finally {
        service.sqlite.close();
      }
    });
  }

  test("a checkpoint queued by another client cannot recreate a deleted chat's summary", async () => {
    const service = new SqlService(true);
    try {
      const tcw = tcwFor(service);
      const other = tcwFor(service);
      const id = "deleted-before-checkpoint";
      await appendMessage(tcw, id, user("m1", "First"));
      const updated = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const execute = service.execute;
      service.execute = async (sql, params) => {
        if (sql.includes("INSERT INTO compactions")) {
          updated.resolve();
          await resume.promise;
        }
        return execute(sql, params);
      };
      const pending = appendCompaction(other, id, "m1", "Late summary");
      await updated.promise;
      try {
        await deleteThread(tcw, id);
      } finally {
        resume.resolve();
      }
      expect(await pending).toMatchObject({ threadId: id, coversThroughMessageId: "m1", summary: "Late summary" });
      expect(await getLatestCompaction(other, id)).toBeNull();
      expect(service.sqlite.query("SELECT summary FROM compactions WHERE thread_id = ?").values(id)).toEqual([]);
    } finally {
      service.sqlite.close();
    }
  });
});

describe("normalizeUserTitle", () => {
  test("trims, collapses whitespace, caps length; whitespace-only is empty", () => {
    expect(normalizeUserTitle("  a \n b\t")).toBe("a b");
    expect(normalizeUserTitle(" \n\t ")).toBe("");
    expect(normalizeUserTitle("x".repeat(500))).toHaveLength(120);
  });
});
