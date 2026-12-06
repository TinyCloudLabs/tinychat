import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { FEED_CURSOR_KEY, FEED_DELAY_MS, feedEventKey } from "../services/account-deletion-feed.js";
import { parsePage } from "../services/account-deletion-feed-client.js";
import { addr, build, captureLogs, DAY, ENVIRONMENT, event, feedServer, HOUR, OMIT, READ_TOKEN } from "./account-deletion-feed-helpers.js";

// The reader erases only addresses the feed says OpenKey generated. Linked external wallets outlive the account, and an
// event with no usable `address_kind` says nothing about any address: both are skipped and counted, never erased.

const G1 = addr(1);
const G2 = addr(2);
const X1 = addr(3);
const X2 = addr(4);
const t0 = Date.UTC(2026, 11, 5, 12);

let logs: ReturnType<typeof captureLogs>;
beforeEach(() => {
  logs = captureLogs();
});
afterEach(() => logs.restore());

const rowOf = (kv: { rows: Map<string, string> }, id: string) => JSON.parse(kv.rows.get(feedEventKey(id))!);
const pollLine = () => logs.lines.find((line) => line.includes("poll_ok"));

describe("only generated addresses reach the erase", () => {
  test("a mixed event erases its generated addresses and none of its external ones", async () => {
    const h = build({ fetch: feedServer([event(1, [G1, X1, G2, X2], t0 - 2 * DAY, ["generated", "external", "generated", "external"])]).fetch });
    await h.reader.tick();
    expect(h.erased.map((entry) => entry.address).sort()).toEqual([G1, G2]);
    expect(h.receipts).toEqual([]);
    expect(rowOf(h.kv, "1")).toMatchObject({ addresses: [], addressCount: 2, skippedExternal: 2, outcomes: { handed: 2, skipped: 0, cancelled: 0 } });
  });

  test("an event of external wallets only erases nothing at any time and closes at once", async () => {
    const h = build({ fetch: feedServer([event(2, [X1, X2], t0 - 40 * DAY, ["external", "external"])]).fetch });
    await h.reader.tick();
    h.clock.now += 3 * DAY;
    await h.reader.tick();
    expect(h.erased).toEqual([]);
    expect(rowOf(h.kv, "2")).toMatchObject({ addresses: [], addressCount: 0, skippedExternal: 2, executedAt: null });
    expect(rowOf(h.kv, "2").closedAt).not.toBeNull();
  });

  test("the cursor still moves past an event of external wallets", async () => {
    const h = build({ fetch: feedServer([event(5, [X1], t0 - 2 * DAY, ["external"])]).fetch });
    await h.reader.tick();
    expect(JSON.parse(h.kv.rows.get(FEED_CURSOR_KEY)!)).toEqual({ v: 1, after: "5" });
  });

  test("the 24 hour delay still holds the generated addresses of a mixed event", async () => {
    const h = build({ fetch: feedServer([event(3, [G1, X1], t0 - 2 * HOUR, ["generated", "external"])]).fetch });
    await h.reader.tick();
    h.clock.now = t0 - 2 * HOUR + FEED_DELAY_MS - 1;
    await h.reader.tick();
    expect(h.erased).toEqual([]);
    h.clock.now += 1;
    await h.reader.tick();
    expect(h.erased).toEqual([{ address: G1, eventId: "3" }]);
  });
});

describe("an event with no usable address_kind erases nothing", () => {
  const cases: [string, unknown][] = [
    ["the old shape without the field", OMIT],
    ["null", null],
    ["a string", "generated"],
    ["an object", { [G1]: "generated" }],
    ["an empty list", []],
    ["a list that is too short", ["generated"]],
    ["a list that is too long", ["generated", "generated", "generated"]],
    ["an unknown kind", ["generated", "managed"]],
    ["a kind in another case", ["GENERATED", "generated"]],
    ["a number", [1, 2]],
    ["a null entry", ["generated", null]],
  ];
  for (const [name, kinds] of cases) {
    test(name, async () => {
      const h = build({ fetch: feedServer([event(1, [G1, G2], t0 - 2 * DAY, kinds)]).fetch });
      await h.reader.tick();
      h.clock.now += 2 * DAY;
      await h.reader.tick();
      expect(h.erased).toEqual([]);
      expect(rowOf(h.kv, "1")).toMatchObject({ addresses: [], addressCount: 0, skippedExternal: 2 });
      expect(JSON.parse(h.kv.rows.get(FEED_CURSOR_KEY)!)).toEqual({ v: 1, after: "1" });
    });
  }

  test("one bad event does not stop the events after it", async () => {
    const h = build({ fetch: feedServer([event(1, [X1], t0 - 2 * DAY, OMIT), event(2, [G1], t0 - 2 * DAY)]).fetch });
    await h.reader.tick();
    expect(h.erased).toEqual([{ address: G1, eventId: "2" }]);
  });
});

describe("the same address named both ways", () => {
  test("is external: it is not erased", async () => {
    const h = build({ fetch: feedServer([event(1, [G1, G1.toUpperCase().replace("0X", "0x")], t0 - 2 * DAY, ["generated", "external"])]).fetch });
    await h.reader.tick();
    expect(h.erased).toEqual([]);
    expect(rowOf(h.kv, "1")).toMatchObject({ skippedExternal: 1, addressCount: 0 });
  });
});

describe("the count line", () => {
  test("a poll logs skipped_external once, as a count, in a run that erases", async () => {
    const h = build({ fetch: feedServer([
      event(1, [G1, X1], t0 - 2 * DAY, ["generated", "external"]),
      event(2, [X2], t0 - 2 * DAY, ["external"]),
      event(3, [addr(9)], t0 - 2 * DAY, OMIT),
    ]).fetch });
    await h.reader.tick();
    expect(pollLine()).toContain("events=3 recorded=3 skipped_external=3");
    expect(logs.lines.filter((line) => line.includes("skipped_external"))).toHaveLength(1);
  });

  test("a dry run reports the same count and still erases nothing", async () => {
    const h = build({ execute: false, fetch: feedServer([event(1, [G1, X1, X2], t0 - 2 * DAY, ["generated", "external", "external"])]).fetch });
    await h.reader.tick();
    h.clock.now += 2 * DAY;
    await h.reader.tick();
    expect(pollLine()).toContain("skipped_external=2");
    expect(h.erased).toEqual([]);
    expect(rowOf(h.kv, "1")).toMatchObject({ addresses: [G1], skippedExternal: 2 });
  });

  test("an event seen again is not counted again", async () => {
    const h = build({ fetch: feedServer([event(1, [X1], t0 - 2 * DAY, ["external"])]).fetch });
    await h.reader.tick();
    h.kv.rows.delete(FEED_CURSOR_KEY);
    logs.lines.length = 0;
    await h.reader.tick();
    expect(pollLine()).toContain("recorded=0 skipped_external=0");
  });

  test("no log line carries an address, the token or the kinds", async () => {
    const h = build({ fetch: feedServer([event(1, [G1, X1], t0 - 2 * DAY, ["generated", "external"])]).fetch });
    await h.reader.tick();
    const all = logs.lines.join("\n").toLowerCase();
    for (const secret of [G1, X1, READ_TOKEN, "external\"", "generated\""]) expect(all).not.toContain(secret.toLowerCase());
    expect(all).not.toContain(G1.slice(2));
    expect(all).not.toContain(X1.slice(2));
  });
});

describe("the parser", () => {
  const body = (events: unknown[], next: string) => JSON.stringify({ environment: ENVIRONMENT, events, next });
  const raw = (extra: Record<string, unknown>) => ({ id: "1", addresses: [G1, X1], deletedAt: new Date(t0).toISOString(), ...extra });

  test("splits by kind, lower-cases and counts distinct external addresses", () => {
    const page = parsePage(body([raw({ addresses: [G1.toUpperCase().replace("0X", "0x"), X1, X1], address_kind: ["generated", "external", "external"] })], "1"), "0", ENVIRONMENT);
    expect(page.events[0]).toMatchObject({ id: "1", erasable: [G1], skippedExternal: 1 });
  });

  test("a feed of the old shape is accepted and nothing in it is erasable", () => {
    const page = parsePage(body([raw({})], "1"), "0", ENVIRONMENT);
    expect(page.events[0]).toMatchObject({ erasable: [], skippedExternal: 2 });
  });

  test("a bad address is still a bad page, whatever its kind", () => {
    expect(() => parsePage(body([raw({ addresses: ["0x12"], address_kind: ["external"] })], "1"), "0", ENVIRONMENT)).toThrow();
  });
});
