// Local synthetic node for Feed browser measurements. Only loopback; no owner data or credentials.
// bun test/perf/feed-fixture-server.ts <dist> [rtt-ms]
import { Database } from "bun:sqlite";
import { resolve, extname, sep } from "node:path";
import { feedResourceNames, initializeFeedDatabases, publishFeedCard, type FeedDatabase, type FeedCard } from "@tinycloud/sdk-services/feed";

const dist = resolve(process.argv[2]!);
const rtt = Number(process.argv[3] ?? 0);
type Session = { databases: Map<string, Database>; requests: { operation: string; resource: string; rows: number; bytes: number; duration: number }[]; count: number };
const sessions = new Map<string, Session>();
const registryName = "xyz.tinycloud.tinychat/home_feed";
const mime: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".wasm": "application/wasm", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
function database(session: Session, name: string) {
  let db = session.databases.get(name);
  if (!db) { db = new Database(":memory:"); session.databases.set(name, db); }
  return db;
}
function adapter(session: Session, name: string): FeedDatabase {
  const db = database(session, name);
  return {
    async query<T>(sql: string, params = []) {
      const statement = db.query(sql); const rows = statement.values(...params) as T[][];
      return { ok: true, data: { columns: statement.columnNames, rows, rowCount: rows.length } };
    },
    async execute(sql, params = []) {
      const result = db.query(sql).run(...params);
      return { ok: true, data: { changes: result.changes, lastInsertRowId: Number(result.lastInsertRowid) } };
    },
    async batch(statements) {
      const results = statements.map(({ sql, params = [] }) => {
        const result = db.query(sql).run(...params);
        return { changes: result.changes, lastInsertRowId: Number(result.lastInsertRowid) };
      });
      return { ok: true, data: { results } };
    },
  };
}
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/fixture/")) {
      const file = resolve(dist, `.${url.pathname === "/" ? "/perf-feed.html" : url.pathname}`);
      if (!file.startsWith(`${dist}${sep}`)) return new Response(null, { status: 403 });
      const content = Bun.file(file);
      return await content.exists() ? new Response(content, { headers: { "content-type": mime[extname(file)] ?? "application/octet-stream" } }) : new Response(null, { status: 404 });
    }
    const id = url.searchParams.get("id")!;
    const operation = url.pathname.slice("/fixture/".length);
    let session = sessions.get(id);
    if (operation === "seed" && !session) {
      session = { databases: new Map(), requests: [], count: 0 };
      sessions.set(id, session);
      const snapshot = await request.json() as { entries: { source: { sourceId: string; agentDid: string; label: string }; state: { card: FeedCard } }[]; historicalEntries: { source: { sourceId: string }; state: { card: FeedCard } }[] };
      const registry = database(session, registryName);
      registry.exec("CREATE TABLE feed_agents (agent_id TEXT PRIMARY KEY, agent_did TEXT NOT NULL, label TEXT NOT NULL, output_resource TEXT NOT NULL UNIQUE, response_resource TEXT NOT NULL UNIQUE, authorization_json TEXT NOT NULL)");
      const sources = new Map(snapshot.entries.map(({ source }) => [source.sourceId, source]));
      for (const [sourceId, source] of sources) {
        const token = sourceId.replaceAll("-", "");
        const names = feedResourceNames("xyz.tinycloud.tinychat/feed", token);
        if (!names.ok) throw new Error("Invalid synthetic resource");
        const output = adapter(session, names.data.outputResource), responses = adapter(session, names.data.responseResource);
        await initializeFeedDatabases({ output, responses });
        registry.query("INSERT INTO feed_agents VALUES (?, ?, ?, ?, ?, ?)").run(sourceId, source.agentDid, source.label, names.data.outputResource, names.data.responseResource, "{}");
        for (const entry of [...snapshot.historicalEntries, ...snapshot.entries]) if (entry.source.sourceId === sourceId) {
          const published = await publishFeedCard(output, entry.state.card);
          if (!published.ok) throw new Error("Invalid synthetic card");
        }
      }
      session.count = snapshot.entries.length;
      return Response.json({ ok: true });
    }
    if (!session) return new Response("Unknown synthetic fixture", { status: 404 });
    if (operation === "seed") return Response.json({ ok: true });
    if (operation === "requests") return Response.json(session.requests);
    if (operation === "arrive") {
      const agent = database(session, registryName).query("SELECT output_resource FROM feed_agents ORDER BY agent_id LIMIT 1").get() as { output_resource: string };
      const index = ++session.count;
      await publishFeedCard(adapter(session, agent.output_resource), { cardId: `arrival-${index}`, revision: 1, issuanceId: `arrival-${index}`, kind: "ask", needsResponse: true, title: `Live synthetic arrival ${index}`, body: "A new card while the reader stays in place.", urgency: 2, createdAt: new Date().toISOString(), choices: [{ id: "go", label: "Go" }] });
      return Response.json({ ok: true });
    }
    if (operation !== "sql") return new Response(null, { status: 404 });
    const payload = await request.json() as { resource: string; operation: "query" | "execute" | "batch"; sql: string; params: never[]; statements: never[] };
    const start = performance.now();
    let result;
    try {
      const db = adapter(session, payload.resource);
      result = payload.operation === "query" ? await db.query(payload.sql, payload.params) : payload.operation === "execute" ? await db.execute(payload.sql, payload.params) : await db.batch(payload.statements);
    } catch (error) {
      result = { ok: false, error: { code: "SQL_ERROR", message: String(error) } };
    }
    const json = JSON.stringify(result);
    session.requests.push({ operation: payload.operation, resource: payload.resource, rows: result.ok && "rows" in result.data ? result.data.rows.length : 0, bytes: json.length, duration: performance.now() - start });
    if (rtt) await Bun.sleep(rtt);
    return new Response(json, { headers: { "content-type": "application/json" } });
  },
});
console.log(`FIXTURE_URL=${server.url}`);
