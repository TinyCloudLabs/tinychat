import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createFeedClient } from "../services/account-deletion-feed-client.js";
import { FEED_BREAKER_KEY, FEED_CURSOR_KEY, FEED_DELAY_MS, feedCancelKey, feedEventKey } from "../services/account-deletion-feed.js";
import { addr, breakerHeld, build, captureLogs, DAY, event, feedServer, fixedFetch, FlakyKv, HOUR, READ_TOKEN } from "./account-deletion-feed-helpers.js";

const A = addr(1);
const B = addr(2);
const C = addr(3);

let logs: ReturnType<typeof captureLogs>;
beforeEach(() => {
  logs = captureLogs();
});
afterEach(() => logs.restore());

const cursorOf = (kv: { rows: Map<string, string> }) => kv.rows.get(FEED_CURSOR_KEY);

describe("recording and the 24 hour delay", () => {
  test("a redelivered event is one held item and one erase", async () => {
    const t0 = Date.UTC(2026, 11, 5, 12);
    const server = feedServer([event(7, [A], t0 - HOUR)]);
    const h = build({ fetch: server.fetch });
    await h.reader.tick();
    // The cursor row is lost: the feed hands the same event over again.
    h.kv.rows.delete(FEED_CURSOR_KEY);
    await h.reader.tick();
    expect([...h.kv.rows.keys()].filter((key) => key.includes("/events/"))).toEqual([feedEventKey("7")]);
    h.clock.now = t0 - HOUR + FEED_DELAY_MS;
    await h.reader.tick();
    await h.reader.tick();
    expect(h.erased).toEqual([{ address: A, eventId: "7" }]);
  });

  test("nothing is erased before event time plus 24 hours, and the erase runs at it", async () => {
    const t0 = Date.UTC(2026, 11, 5, 12);
    const h = build({ fetch: feedServer([event(1, [A], t0 - 2 * HOUR)]).fetch });
    await h.reader.tick();
    h.clock.now = t0 - 2 * HOUR + FEED_DELAY_MS - 1;
    await h.reader.tick();
    expect(h.erased).toEqual([]);
    h.clock.now += 1;
    await h.reader.tick();
    expect(h.erased).toEqual([{ address: A, eventId: "1" }]);
  });

  test("a deletedAt the feed's clock cannot explain waits from the time it was first seen", async () => {
    const t0 = Date.UTC(2026, 11, 5, 12);
    const future = event(1, [A], t0 + 3 * DAY);
    const ancient = event(2, [B], t0 - 90 * DAY);
    const h = build({ fetch: feedServer([future, ancient]).fetch });
    await h.reader.tick();
    h.clock.now = t0 + DAY - 1;
    await h.reader.tick();
    expect(h.erased).toEqual([]);
    h.clock.now = t0 + DAY;
    await h.reader.tick();
    expect(h.erased.map((entry) => entry.address).sort()).toEqual([A, B]);
  });

  test("a closed event keeps no address and is not erased again when redelivered", async () => {
    const t0 = Date.UTC(2026, 11, 5, 12);
    const h = build({ fetch: feedServer([event(4, [A, B], t0 - 2 * DAY)]).fetch });
    await h.reader.tick();
    const row = JSON.parse(h.kv.rows.get(feedEventKey("4"))!);
    expect(row).toMatchObject({ addresses: [], done: {}, outcomes: { handed: 2, skipped: 0, cancelled: 0 } });
    expect(row.closedAt).not.toBeNull();
    expect(JSON.stringify([...h.kv.rows.entries()].filter(([key]) => key.includes("/events/")))).not.toContain(A);
    h.kv.rows.delete(FEED_CURSOR_KEY);
    await h.reader.tick();
    expect(h.erased).toHaveLength(2);
  });
});

describe("the cursor and failures", () => {
  test("the cursor stays put when an event of the page could not be recorded, and the page is read again", async () => {
    const t0 = Date.UTC(2026, 11, 5, 12);
    const h = build({ fetch: feedServer([event(1, [A], t0), event(2, [B], t0), event(3, [C], t0)]).fetch });
    h.kv.failPut = (key) => key === feedEventKey("2");
    await h.reader.tick();
    expect(cursorOf(h.kv)).toBeUndefined();
    h.kv.failPut = () => false;
    await h.reader.tick();
    expect(JSON.parse(cursorOf(h.kv)!)).toEqual({ v: 1, after: "3" });
    expect([...h.kv.rows.keys()].filter((key) => key.includes("/events/")).sort()).toEqual(["1", "2", "3"].map(feedEventKey));
  });

  test("a failed erase stays held with a backoff, is retried, and does not hold up the others", async () => {
    const t0 = Date.UTC(2026, 11, 5, 12);
    const h = build({ fetch: feedServer([event(1, [A], t0 - 2 * DAY), event(2, [B], t0 - 2 * DAY)]).fetch });
    h.failErase.add(A);
    await h.reader.tick();
    expect(h.erased).toEqual([{ address: B, eventId: "2" }]);
    const stuck = JSON.parse(h.kv.rows.get(feedEventKey("1"))!);
    expect(stuck.closedAt).toBeNull();
    expect(stuck.addresses).toEqual([A]);
    expect(stuck.nextAt).toBeGreaterThan(h.clock.now);
    // Inside the backoff nothing is attempted; after it the address is handed over and the row closes.
    h.failErase.clear();
    await h.reader.tick();
    expect(h.erased).toHaveLength(1);
    h.clock.now = stuck.nextAt;
    await h.reader.tick();
    expect(h.erased).toEqual([{ address: B, eventId: "2" }, { address: A, eventId: "1" }]);
    expect(JSON.parse(h.kv.rows.get(feedEventKey("1"))!).closedAt).not.toBeNull();
  });

  test("an event with two addresses keeps only the one whose erase failed", async () => {
    const t0 = Date.UTC(2026, 11, 5, 12);
    const h = build({ fetch: feedServer([event(1, [A, B], t0 - 2 * DAY)]).fetch });
    h.failErase.add(B);
    await h.reader.tick();
    expect(h.erased).toEqual([{ address: A, eventId: "1" }]);
    expect(JSON.parse(h.kv.rows.get(feedEventKey("1"))!).done).toEqual({ [A]: "handed" });
  });

  test("a page that arrives in several requests is read to the end and the cursor lands on the last id", async () => {
    const t0 = Date.UTC(2026, 11, 5, 12);
    const events = Array.from({ length: 130 }, (_unused, index) => event(index + 1, [addr(100 + index)], t0));
    const server = feedServer(events);
    const h = build({ fetch: server.fetch, maxEvents: 200 });
    await h.reader.tick();
    expect(server.calls.map((call) => new URL(call.url).searchParams.get("after"))).toEqual(["0", "100"]);
    expect(JSON.parse(cursorOf(h.kv)!)).toEqual({ v: 1, after: "130" });
  });
});

describe("answers that must erase nothing and move nothing", () => {
  const t0 = Date.UTC(2026, 11, 5, 12);
  const valid = { environment: "https://api.feed.test", events: [{ id: "1", addresses: [A], address_kind: ["generated"], deletedAt: new Date(t0 - 2 * DAY).toISOString() }], next: "1" };
  const cases: [string, () => Response][] = [
    ["garbage", () => new Response("<html>gateway</html>", { status: 200 })],
    ["empty body", () => new Response("", { status: 200 })],
    ["json null", () => new Response("null", { status: 200 })],
    ["500", () => new Response("", { status: 500 })],
    ["503", () => new Response("", { status: 503 })],
    ["401", () => Response.json({ error: "Unauthorized" }, { status: 401 })],
    ["404", () => new Response("", { status: 404 })],
    ["wrong environment", () => Response.json({ ...valid, environment: "https://staging.feed.test" })],
    ["no environment", () => Response.json({ events: valid.events, next: "1" })],
    ["redirect", () => new Response("", { status: 302, headers: { Location: "https://elsewhere.test/api/internal/account-deletions" } })],
    ["numeric id", () => Response.json({ ...valid, events: [{ ...valid.events[0], id: 1 }] })],
    ["not an address", () => Response.json({ ...valid, events: [{ ...valid.events[0], addresses: ["0x1234"] }] })],
    ["no addresses", () => Response.json({ ...valid, events: [{ ...valid.events[0], addresses: [] }] })],
    ["ids going backwards", () => Response.json({ ...valid, events: [{ ...valid.events[0], id: "5" }, { ...valid.events[0], id: "4", addresses: [B] }], next: "4" })],
    ["next that is not the last id", () => Response.json({ ...valid, next: "99" })],
    ["bad time", () => Response.json({ ...valid, events: [{ ...valid.events[0], deletedAt: "yesterday" }] })],
  ];
  for (const [name, respond] of cases) {
    test(name, async () => {
      const server = fixedFetch(respond);
      const h = build({ fetch: server.fetch });
      await h.reader.tick();
      h.clock.now += 3 * DAY;
      await h.reader.tick();
      expect(h.erased).toEqual([]);
      expect(cursorOf(h.kv)).toBeUndefined();
      expect([...h.kv.rows.keys()]).toEqual([]);
      // It keeps asking, from the same place.
      expect(server.calls.length).toBe(2);
      for (const call of server.calls) expect(new URL(call.url).searchParams.get("after")).toBe("0");
    });
  }

  test("a redirect is not followed: one request, asked not to follow", async () => {
    const server = fixedFetch(() => new Response("", { status: 307, headers: { Location: "https://elsewhere.test/" } }));
    const h = build({ fetch: server.fetch });
    await h.reader.tick();
    expect(server.calls).toHaveLength(1);
    expect(server.calls[0]!.init.redirect).toBe("manual");
  });

  test("a request that never answers times out and moves nothing", async () => {
    const server = fixedFetch(() => new Promise<Response>(() => {}));
    const h = build({ fetch: server.fetch, timeoutMs: 20 });
    await h.reader.tick();
    expect(h.erased).toEqual([]);
    expect(cursorOf(h.kv)).toBeUndefined();
    expect(logs.lines.join("\n")).toContain("poll_failed code=timeout");
  });

  test("a bad second page records nothing from the first", async () => {
    const events = Array.from({ length: 100 }, (_unused, index) => event(index + 1, [addr(100 + index)], t0));
    const good = feedServer(events);
    let calls = 0;
    const fetchStub = (async (url: string | URL | Request, init?: RequestInit) => {
      calls++;
      return calls === 1 ? good.fetch(url, init) : new Response("", { status: 503 });
    }) as typeof fetch;
    const h = build({ fetch: fetchStub, maxEvents: 500 });
    await h.reader.tick();
    expect([...h.kv.rows.keys()]).toEqual([]);
  });

  test("the request carries the bearer and the cursor, to the pinned origin and path only", async () => {
    const server = feedServer([]);
    const h = build({ fetch: server.fetch });
    await h.reader.tick();
    const [call] = server.calls;
    expect(call!.url).toBe("https://api.feed.test/api/internal/account-deletions?after=0&limit=100");
    expect((call!.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${READ_TOKEN}`);
    expect(call!.init.method).toBe("GET");
  });
});

describe("circuit breaker", () => {
  const t0 = Date.UTC(2026, 11, 5, 12);

  test("an implausible batch is recorded, latches the breaker, and nothing is erased or polled until an operator clears it", async () => {
    const events = Array.from({ length: 51 }, (_unused, index) => event(index + 1, [addr(100 + index)], t0 - 3 * DAY));
    const server = feedServer(events);
    const h = build({ fetch: server.fetch, maxEvents: 50 });
    await h.reader.tick();
    expect(breakerHeld(h.kv)).toBe(true);
    expect(JSON.parse(h.kv.rows.get(FEED_BREAKER_KEY)!)).toMatchObject({ reason: "batch_size", events: 51, limit: 50 });
    expect(h.erased).toEqual([]);
    const requests = server.calls.length;
    for (let index = 0; index < 3; index++) {
      h.clock.now += 6 * HOUR;
      await h.reader.tick();
    }
    expect(breakerHeld(h.kv)).toBe(true);
    expect(h.erased).toEqual([]);
    expect(server.calls.length).toBe(requests);
    expect(logs.lines.filter((line) => line.includes("breaker_tripped") && line.includes("alert=true"))).toHaveLength(1);
    expect(logs.lines.some((line) => line.includes("breaker_latched"))).toBe(true);
  });

  test("a pass cut while recording an oversized batch leaves the latch held and the cursor where it was", async () => {
    const events = Array.from({ length: 51 }, (_unused, index) => event(index + 1, [addr(100 + index)], t0 - 3 * DAY));
    const h = build({ fetch: feedServer(events).fetch, maxEvents: 50 });
    h.kv.failPut = (key) => key === feedEventKey("20");
    await h.reader.tick();
    expect(breakerHeld(h.kv)).toBe(true);
    expect(cursorOf(h.kv)).toBeUndefined();
    expect(h.erased).toEqual([]);
  });

  test("a batch at the limit does not trip it", async () => {
    const events = Array.from({ length: 50 }, (_unused, index) => event(index + 1, [addr(100 + index)], t0 - 3 * DAY));
    const h = build({ fetch: feedServer(events).fetch, maxEvents: 50 });
    await h.reader.tick();
    expect(breakerHeld(h.kv)).toBe(false);
    expect(h.erased).toHaveLength(50);
  });

  test("an operator-put latch holds everything, and deleting it releases", async () => {
    const h = build({ fetch: feedServer([event(1, [A], t0 - 2 * DAY)]).fetch });
    await h.kv.put(FEED_BREAKER_KEY, { hold: true });
    await h.reader.tick();
    expect(h.erased).toEqual([]);
    expect(cursorOf(h.kv)).toBeUndefined();
    await h.kv.delete(FEED_BREAKER_KEY);
    await h.reader.tick();
    expect(h.erased).toEqual([{ address: A, eventId: "1" }]);
  });

  test("more erases due than the limit in one hour latch it before any runs", async () => {
    const events = Array.from({ length: 6 }, (_unused, index) => event(index + 1, [addr(100 + index)], t0 - 3 * DAY));
    const h = build({ fetch: feedServer(events).fetch, maxEvents: 5 });
    await h.reader.tick();
    expect(JSON.parse(h.kv.rows.get(FEED_BREAKER_KEY)!)).toMatchObject({ reason: "batch_size" });
    await h.kv.delete(FEED_BREAKER_KEY);
    await h.reader.tick();
    expect(JSON.parse(h.kv.rows.get(FEED_BREAKER_KEY)!)).toMatchObject({ reason: "due_rate", due: 6, limit: 5 });
    expect(h.erased).toEqual([]);
  });

  test("executions an hour apart are not counted together", async () => {
    const events = [1, 2, 3, 4].map((id) => event(id, [addr(100 + id)], t0));
    const h = build({ fetch: feedServer(events).fetch, maxEvents: 5 });
    await h.reader.tick();
    h.clock.now = t0 + DAY;
    await h.reader.tick();
    expect(h.erased).toHaveLength(4);
    expect(breakerHeld(h.kv)).toBe(false);
  });

  test("a batch that is a large share of the known accounts latches it when the count is available", async () => {
    const events = [1, 2, 3].map((id) => event(id, [addr(100 + id)], t0));
    const h = build({ fetch: feedServer(events).fetch, knownAccounts: async () => 10 });
    await h.reader.tick();
    expect(JSON.parse(h.kv.rows.get(FEED_BREAKER_KEY)!)).toMatchObject({ reason: "batch_share", events: 3, known: 10 });
  });

  test("an unavailable account count does not stand in for a share", async () => {
    const events = [1, 2, 3].map((id) => event(id, [addr(100 + id)], t0));
    const h = build({ fetch: feedServer(events).fetch, knownAccounts: async () => null });
    await h.reader.tick();
    expect(breakerHeld(h.kv)).toBe(false);
  });

  test("a latch that cannot be read stops everything", async () => {
    const h = build({ fetch: feedServer([event(1, [A], t0 - 2 * DAY)]).fetch });
    const get = h.kv.get.bind(h.kv);
    h.kv.get = async (key: string) => {
      if (key === FEED_BREAKER_KEY) throw new Error("read_failed");
      return get(key);
    };
    await h.reader.tick();
    expect(h.erased).toEqual([]);
    expect(cursorOf(h.kv)).toBeUndefined();
  });
});

describe("dry run", () => {
  test("records what it would erase once, and never calls the erase", async () => {
    const t0 = Date.UTC(2026, 11, 5, 12);
    const h = build({ fetch: feedServer([event(1, [A, B], t0 - 2 * DAY)]).fetch, execute: false });
    await h.reader.tick();
    await h.reader.tick();
    expect(h.erased).toEqual([]);
    expect(h.receipts).toEqual([]);
    const row = JSON.parse(h.kv.rows.get(feedEventKey("1"))!);
    expect(row.dryRunAt).toBe(t0);
    expect(row.closedAt).toBeNull();
    expect(logs.lines.filter((line) => line.includes("would_erase_events=1"))).toHaveLength(1);
  });

  test("events recorded in a dry run are erased once the real erase is on", async () => {
    const t0 = Date.UTC(2026, 11, 5, 12);
    const kv = new FlakyKv();
    const server = feedServer([event(1, [A], t0 - 2 * DAY)]);
    const dry = build({ fetch: server.fetch, execute: false, kv });
    await dry.reader.tick();
    const live = build({ fetch: server.fetch, execute: true, kv });
    await live.reader.tick();
    expect(live.erased).toEqual([{ address: A, eventId: "1" }]);
  });
});

describe("cancel and the already-erased skip", () => {
  const t0 = Date.UTC(2026, 11, 5, 12);

  test("an operator's cancel key stops the event's erase and leaves a receipt", async () => {
    const h = build({ fetch: feedServer([event(1, [A], t0), event(2, [B], t0)]).fetch });
    await h.reader.tick();
    await h.kv.put(feedCancelKey("1"), { by: "operator" });
    h.clock.now = t0 + DAY;
    await h.reader.tick();
    expect(h.erased).toEqual([{ address: B, eventId: "2" }]);
    expect(h.receipts).toEqual([{ address: A, eventId: "1", code: "cancelled" }]);
    expect(JSON.parse(h.kv.rows.get(feedEventKey("1"))!).outcomes).toEqual({ handed: 0, skipped: 0, cancelled: 1 });
  });

  test("an address erased at or after the event is skipped with a receipt", async () => {
    const h = build({ fetch: feedServer([event(1, [A], t0 - 2 * DAY)]).fetch });
    h.tombstones.set(A, t0 - 2 * DAY + HOUR);
    await h.reader.tick();
    expect(h.erased).toEqual([]);
    expect(h.receipts).toEqual([{ address: A, eventId: "1", code: "already_erased" }]);
  });

  test("an erase from before the deletion does not cover an account that came back and was deleted again", async () => {
    const h = build({ fetch: feedServer([event(9, [A], t0 - 2 * DAY)]).fetch });
    h.tombstones.set(A, t0 - 40 * DAY);
    await h.reader.tick();
    expect(h.erased).toEqual([{ address: A, eventId: "9" }]);
  });
});

describe("what the logs and errors never hold", () => {
  test("neither the token nor an address nor the origin reaches a log line, across every outcome", async () => {
    const t0 = Date.UTC(2026, 11, 5, 12);
    const outcomes = [
      () => new Response("", { status: 401 }),
      () => new Response("", { status: 503 }),
      () => Response.json({ environment: "https://other.test", events: [], next: "0" }),
      () => new Response(`echo ${READ_TOKEN} ${A}`, { status: 200 }),
    ];
    for (const respond of outcomes) {
      const h = build({ fetch: fixedFetch(respond).fetch });
      await h.reader.tick();
    }
    const failing = build({ fetch: feedServer([event(1, [A], t0 - 2 * DAY), event(2, Array.from({ length: 60 }, (_unused, index) => addr(500 + index)), t0 - 2 * DAY)]).fetch, maxEvents: 1 });
    failing.failErase.add(A);
    await failing.reader.tick();
    const text = logs.lines.join("\n");
    expect(text).toContain("poll_failed");
    expect(text).toContain("breaker_tripped");
    expect(text).not.toContain(READ_TOKEN);
    expect(text).not.toContain(A);
    expect(text).not.toContain(addr(500));
    expect(text).not.toContain("api.feed.test");
  });

  test("a failed request's error carries a code and nothing else", async () => {
    const secret = READ_TOKEN;
    const client = createFeedClient({
      origin: "https://api.feed.test", token: secret, environment: "https://api.feed.test",
      fetch: (async () => { throw new Error(`connect failed with ${secret}`); }) as typeof fetch,
    });
    const error = await client.page("0").catch((caught: unknown) => caught as Error);
    expect(error.message).toBe("feed_network");
    expect(JSON.stringify(error) + String(error.stack)).not.toContain(secret);
  });
});
