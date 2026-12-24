import { afterEach, describe, expect, test } from "bun:test";
import { setSystemTime } from "bun:test";
import { Database } from "bun:sqlite";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import {
  feedResourceNames,
  initializeFeedDatabases,
  listFeedResponses,
  publishFeedCard,
  readFeedResponsePayload,
  type FeedCard,
  type FeedDatabase,
  type FeedResponse,
  type FeedResponseIdentity,
} from "@tinycloud/sdk-services/feed";
import { installDom } from "@/test/dom";
import { useLocalThreadStorage } from "../lib/threadStore";
import { createHomeFeedSource, HOME_FEED_RESOURCE } from "./feedStore";
import {
  clearHeldAnswers,
  countStoredAnswers,
  heldAnswerKey,
  heldAnswers,
  holdAnswer,
  isHeld,
  recordUnsentAnswer,
  releaseAnswer,
  type HeldAnswer,
} from "./answerOutbox";
import {
  CARD_RATING_MESSAGE_TYPE,
  CARD_RATING_VERSION,
  FEED_RATING_NOTE_MAX,
  FEED_RATING_REASONS,
  FEED_RATING_REASON_RE,
  FEED_RATING_SUPERSEDES_ID_MAX,
  activeCardRating,
  cardRatingMessage,
  cardRatingReasonLabel,
  cardRatingRefusal,
  formatCardRatingText,
  isCardRating,
  isCardRatingReason,
  isValidCardRatingNote,
  latestCardRatingResponse,
  normalizeCardRatingNote,
  parseCardRating,
  parseCardRatingText,
  validCardRatingData,
  type FeedCardRatingPayloadData,
} from "./cardRating";
import { plainConversation, awaitingConfirmation } from "./CardConversation";
import { HomeCardThread, threadSize } from "./HomeCardThread";
import { historyFromEntry } from "./HistoryTimeline";
import type { HomeFeedEntry } from "./feedStoreTypes";
import type { BoardRecord, SitrepOwnerData } from "@tinyboilerplate/core/feed/sitrep";

const databases: Database[] = [];
const cleanups: (() => void)[] = [];

/** Held answers last 7 days, so tests that hold answers with fixed dates run at a fixed time just after those dates. */
function pinClock() {
  setSystemTime(new Date("2026-12-17T10:30:00Z"));
  cleanups.push(() => setSystemTime());
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  for (const database of databases.splice(0)) database.close();
});

function sqliteHandle(database: Database): FeedDatabase {
  const execute: FeedDatabase["execute"] = async (sql, params = []) => {
    const result = database.query(sql).run(...params);
    return { ok: true, data: { changes: result.changes, lastInsertRowId: Number(result.lastInsertRowid) } };
  };
  return {
    query: async <T>(sql: string, params: (string | number | null | Uint8Array)[] = []) => {
      const statement = database.query(sql);
      const rows = statement.values(...params) as T[][];
      return { ok: true, data: { columns: statement.columnNames, rows, rowCount: rows.length } };
    },
    execute,
    async batch(statements) {
      database.exec("BEGIN");
      try {
        const results = [];
        for (const statement of statements) {
          const result = await execute(statement.sql, statement.params);
          if (!result.ok) throw new Error(result.error.message);
          results.push(result.data);
        }
        database.exec("COMMIT");
        return { ok: true, data: { results } };
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

function unwrap<T>(result: { ok: boolean; data?: T; error?: { message?: string } }): T {
  if (!result.ok) throw new Error(result.error?.message ?? "Unexpected failure");
  return result.data as T;
}

function registryFixture(failResponsesOnWrite = false) {
  const restoreDom = installDom();
  cleanups.push(restoreDom);
  const handles = new Map<string, FeedDatabase>();
  let failWrites = failResponsesOnWrite;
  function handle(resource: string) {
    let existing = handles.get(resource);
    if (!existing) {
      const database = new Database(":memory:");
      databases.push(database);
      const base = sqliteHandle(database);
      existing = {
        ...base,
        async execute(sql, params) {
          if (failWrites && resource.includes("feed_responses_") && sql.includes("INSERT INTO feed_responses")) {
            return { ok: false, error: { code: "TRANSPORT", message: "offline", service: "sql" } };
          }
          return base.execute(sql, params);
        },
        async batch(statements) {
          if (failWrites && resource.includes("feed_responses_") && statements.some((s) => s.sql.includes("INSERT INTO feed_responses"))) {
            return { ok: false, error: { code: "TRANSPORT", message: "offline", service: "sql" } };
          }
          return base.batch(statements);
        },
      };
      handles.set(resource, existing);
    }
    return existing;
  }
  const registryDb = new Database(":memory:");
  databases.push(registryDb);
  handles.set(HOME_FEED_RESOURCE, sqliteHandle(registryDb));
  const client = {
    spaceId: "rating-test-space",
    hooks: {},
    sql: { db: handle },
  };
  const tcw = useLocalThreadStorage(client as unknown as TinyCloudWeb);
  return {
    registryDb,
    handle,
    source: createHomeFeedSource(tcw),
    fresh: () => createHomeFeedSource(tcw),
    setFailWrites: (next: boolean) => {
      failWrites = next;
    },
  };
}

const sampleCard: FeedCard = {
  cardId: "card-rate-1",
  revision: 1,
  issuanceId: "issuance-rate-1",
  kind: "decision",
  needsResponse: true,
  title: "Ship release?",
  body: "All checks green.",
  choices: [{ id: "ship", label: "Ship" }],
  urgency: 1,
  createdAt: "2026-12-17T10:00:00Z",
};

function sampleEntry(responses: FeedResponse[] = [], revision = 1): HomeFeedEntry {
  return {
    source: {
      sourceId: "agent-one",
      agentDid: "did:key:agent-one",
      label: "Naomi",
      output: { spaceId: "space-1", database: "xyz.tinycloud.tinychat/feed/feed_output_one" },
      responses: { spaceId: "space-1", database: "xyz.tinycloud.tinychat/feed/feed_responses_one" },
    },
    state: {
      card: {
        ...sampleCard,
        revision,
        issuanceId: `issuance-rate-${revision}`,
      },
      response: null,
      acknowledgement: null,
      outcome: null,
    },
    view: { sourceId: "agent-one", cardId: sampleCard.cardId, revision, issuanceId: `issuance-rate-${revision}` },
    responses,
  };
}

describe("feed.rating v1 codec & validation", () => {
  test("exports exact protocol constants and 4 verbatim reasons", () => {
    expect(CARD_RATING_MESSAGE_TYPE).toBe("feed.rating");
    expect(CARD_RATING_VERSION).toBe(1);
    expect(FEED_RATING_NOTE_MAX).toBe(280);
    expect(FEED_RATING_REASONS).toEqual([
      { id: "unnecessary_ask", label: "Didn't need me" },
      { id: "too_technical", label: "Too technical" },
      { id: "missing_context", label: "Missing info" },
      { id: "wrong_timing", label: "Wrong timing" },
    ]);
    for (const reason of FEED_RATING_REASONS) {
      expect(FEED_RATING_REASON_RE.test(reason.id)).toBe(true);
      expect(isCardRatingReason(reason.id)).toBe(true);
      expect(cardRatingReasonLabel(reason.id)).toBe(reason.label);
    }
    expect(cardRatingReasonLabel("custom_slug")).toBeUndefined();
  });

  test("serializes and parses canonical header texts cleanly", () => {
    const cases: Array<{ data: FeedCardRatingPayloadData; text: string; parsed: ReturnType<typeof parseCardRatingText> }> = [
      { data: { vote: "up" }, text: "Rating: up", parsed: { vote: "up" } },
      { data: { vote: "up", note: "Clear and helpful" }, text: "Rating: up: Clear and helpful", parsed: { vote: "up", note: "Clear and helpful" } },
      { data: { vote: "up", reason: "custom_reason", note: "Nice" }, text: "Rating: up [custom_reason]: Nice", parsed: { vote: "up", reason: "custom_reason", note: "Nice" } },
      { data: { vote: "down" }, text: "Rating: down", parsed: { vote: "down" } },
      { data: { vote: "down", reason: "unnecessary_ask" }, text: "Rating: down [unnecessary_ask]", parsed: { vote: "down", reason: "unnecessary_ask" } },
      {
        data: { vote: "down", reason: "unnecessary_ask", note: "Should have auto-shipped" },
        text: "Rating: down [unnecessary_ask]: Should have auto-shipped",
        parsed: { vote: "down", reason: "unnecessary_ask", note: "Should have auto-shipped" },
      },
      { data: { vote: "down", note: "Needs more context" }, text: "Rating: down: Needs more context", parsed: { vote: "down", note: "Needs more context" } },
      { data: { vote: "clear", supersedesResponseId: "resp-prev" }, text: "Rating: clear", parsed: { vote: "clear" } },
      { data: { vote: "down", note: "Note with: colon and [brackets]" }, text: "Rating: down: Note with: colon and [brackets]", parsed: { vote: "down", note: "Note with: colon and [brackets]" } },
      { data: { vote: "down", reason: "a" + "b".repeat(31), note: "n".repeat(280) }, text: `Rating: down [${"a" + "b".repeat(31)}]: ${"n".repeat(280)}`, parsed: { vote: "down", reason: "a" + "b".repeat(31), note: "n".repeat(280) } },
    ];

    for (const item of cases) {
      expect(formatCardRatingText(item.data)).toBe(item.text);
      expect(parseCardRatingText(item.text)).toEqual(item.parsed);
    }
  });

  test("normalizes control characters, rejects over-limit notes without leaking note text, and rejects invalid headers", () => {
    expect(normalizeCardRatingNote("  line1\nline2\t\r\u0000\u001b\u001f\u007f  end  ")).toBe("line1 line2 end");
    expect(normalizeCardRatingNote("   \n\t\r\u0000\u007f  ")).toBeUndefined();

    const identity: FeedResponseIdentity = {
      cardId: sampleCard.cardId,
      revision: sampleCard.revision,
      issuanceId: sampleCard.issuanceId,
      responseId: "resp-1",
    };
    const built = cardRatingMessage(
      { vote: "down", reason: "too_technical", note: "  too\nmany\t\u001fwords  ", supersedesResponseId: "resp-0" },
      identity,
      "2026-12-17T10:01:00Z",
    );
    expect(built.message.text).toBe("Rating: down [too_technical]: too many words");
    expect(built.payload).toEqual({
      type: "feed.rating",
      version: 1,
      data: {
        vote: "down",
        reason: "too_technical",
        note: "too many words",
        supersedesResponseId: "resp-0",
      },
    });
    expect(cardRatingRefusal(built.message, built.payload)).toBeUndefined();

    const secretMarker = "SECRET-NOTE-MARKER-9988";
    const tooLong = `${secretMarker}-${"x".repeat(281)}`;
    let caught = "";
    try {
      formatCardRatingText({ vote: "down", note: tooLong });
    } catch (error) {
      caught = error instanceof Error ? error.message : String(error);
    }
    expect(caught).toContain("280");
    expect(caught).not.toContain(secretMarker);

    const refusal = cardRatingRefusal(
      { kind: "message", text: `Rating: down: ${tooLong}` },
      { type: "feed.rating", version: 1, data: { vote: "down", note: tooLong } },
    );
    expect(refusal).toBeDefined();
    expect(refusal!).not.toContain(secretMarker);

    for (const blankNote of ["", "   ", "\n\t\u0000\u007f"]) {
      expect(() => formatCardRatingText({ vote: "down", note: blankNote })).toThrow();
    }

    for (const badClear of [
      { vote: "clear", reason: "wrong_timing" } as FeedCardRatingPayloadData,
      { vote: "clear", note: "Unexpected" } as FeedCardRatingPayloadData,
    ]) {
      expect(() => formatCardRatingText(badClear)).toThrow();
      expect(validCardRatingData(badClear)).toBe(false);
    }

    for (const nonCanonical of [
      "",
      "Rating:",
      "Rating: maybe",
      "Rating: up ",
      "Rating: down: ",
      "Rating: down: a  b",
      "Rating: down: line1\nline2",
      "Rating: down: a\u0000b",
      `Rating: down: ${"x".repeat(281)}`,
      "Rating: down [BadSlug]",
      "Rating: clear: note",
      "Rating: clear [wrong_timing]",
    ]) {
      expect(parseCardRatingText(nonCanonical)).toBeNull();
    }
  });

  test("matches js-sdk unicode normalization, UTF-16 limit, supersedesResponseId bounds, and metadata-gated parseCardRating", () => {
    // Strips bidi controls, invisible formatting, and tag chars while collapsing C1 controls and lone surrogates, preserving ZWJ/ZWNJ/VS16.
    const dirty = "Hello\u202e\u2066\u200b\ufeff\u00ad" + String.fromCodePoint(0xe0041) + "\u0085world\u009f";
    expect(normalizeCardRatingNote(dirty)).toBe("Hello world");
    expect(normalizeCardRatingNote("\ud800")).toBe("\ufffd");
    expect(normalizeCardRatingNote("👨\u200d👩\u200d👧\u0628\u200c\u0647❤️\ufe0f")).toBe("👨\u200d👩\u200d👧\u0628\u200c\u0647❤️\ufe0f");

    expect(isValidCardRatingNote("Hello\u200b")).toBe(false);
    expect(isValidCardRatingNote("Hello\u202e")).toBe(false);
    expect(isValidCardRatingNote("Hello\u0085world")).toBe(false);
    expect(isValidCardRatingNote("\ud800")).toBe(false);

    // UTF-16 code unit count (surrogate-pair emoji counts as 2 code units).
    const emoji140 = "🔥".repeat(140);
    const emoji141 = "🔥".repeat(141);
    expect(emoji140.length).toBe(280);
    expect(emoji141.length).toBe(282);
    expect(isValidCardRatingNote(emoji140)).toBe(true);
    expect(isValidCardRatingNote(emoji141)).toBe(false);

    // supersedesResponseId format, length (<= 128), and self-supersession checks.
    const maxSupersedes = "r" + "a".repeat(FEED_RATING_SUPERSEDES_ID_MAX - 1);
    const overSupersedes = "r" + "a".repeat(FEED_RATING_SUPERSEDES_ID_MAX);
    expect(validCardRatingData({ vote: "down", supersedesResponseId: maxSupersedes })).toBe(true);
    expect(validCardRatingData({ vote: "down", supersedesResponseId: overSupersedes })).toBe(false);
    expect(validCardRatingData({ vote: "down", supersedesResponseId: "-bad-start" })).toBe(false);
    expect(validCardRatingData({ vote: "down", supersedesResponseId: "bad space" })).toBe(false);

    const selfIdentity: FeedResponseIdentity = {
      cardId: sampleCard.cardId,
      revision: sampleCard.revision,
      issuanceId: sampleCard.issuanceId,
      responseId: "resp-self-1",
    };
    expect(() =>
      cardRatingMessage({ vote: "up", supersedesResponseId: "resp-self-1" }, selfIdentity, "2026-12-17T10:01:00Z"),
    ).toThrow(/supersede its own/i);
    expect(() =>
      cardRatingMessage({ vote: "up", supersedesResponseId: overSupersedes }, selfIdentity, "2026-12-17T10:01:00Z"),
    ).toThrow();
    expect(
      cardRatingRefusal(
        { responseId: "resp-self-1", kind: "message", text: "Rating: up" },
        { type: "feed.rating", version: 1, data: { vote: "up", supersedesResponseId: "resp-self-1" } },
      ),
    ).toBeDefined();

    // parseCardRating gates strictly on isCardRating and validates payload/text agreement.
    expect(parseCardRating({ kind: "message", text: "Rating: down" })).toBeNull();
    expect(parseCardRating({ kind: "message", text: "Rating: down", payloadType: "feed.rating", payloadVersion: 2 })).toBeNull();
    expect(
      parseCardRating({
        kind: "message",
        text: "Rating: down",
        payloadType: "feed.rating",
        payloadVersion: 1,
        payload: { type: "feed.rating", version: 1, data: { vote: "up" } },
      }),
    ).toBeNull();
    expect(
      parseCardRating({
        kind: "message",
        text: "Rating: down [too_technical]: Complex",
        payload: {
          type: "feed.rating",
          version: 1,
          data: { vote: "down", reason: "too_technical", note: "Complex" },
        },
      }),
    ).toEqual({ vote: "down", reason: "too_technical", note: "Complex" });
  });
});

describe("lineage resolution & outbox persistence", () => {
  test("activeCardRating resolves highest sequence across reply lineage, clear resets, and new revisions start unrated", () => {
    const responses: FeedResponse[] = [
      {
        responseId: "r-1",
        cardId: sampleCard.cardId,
        revision: 1,
        issuanceId: "issuance-rate-1",
        kind: "message",
        text: "Rating: down",
        payloadType: "feed.rating",
        payloadVersion: 1,
        createdAt: "2026-12-17T10:01:00Z",
        sequence: 1,
      },
      {
        responseId: "r-bad",
        cardId: sampleCard.cardId,
        revision: 1,
        issuanceId: "issuance-rate-1",
        kind: "message",
        text: "Rating: invalid header",
        payloadType: "feed.rating",
        payloadVersion: 1,
        createdAt: "2026-12-17T10:02:00Z",
        sequence: 99,
      },
      {
        responseId: "r-2",
        cardId: sampleCard.cardId,
        revision: 2,
        issuanceId: "issuance-rate-2",
        kind: "message",
        text: "Rating: down [unnecessary_ask]: Auto-ship instead",
        payloadType: "feed.rating",
        payloadVersion: 1,
        createdAt: "2026-12-17T10:03:00Z",
        sequence: 2,
      },
    ];

    expect(latestCardRatingResponse(responses)?.response.responseId).toBe("r-2");
    expect(activeCardRating(responses)).toEqual({
      responseId: "r-2",
      sequence: 2,
      createdAt: "2026-12-17T10:03:00Z",
      vote: "down",
      reason: "unnecessary_ask",
      note: "Auto-ship instead",
    });

    const cleared = activeCardRating([
      ...responses,
      {
        responseId: "r-3",
        cardId: sampleCard.cardId,
        revision: 2,
        issuanceId: "issuance-rate-2",
        kind: "message",
        text: "Rating: clear",
        payloadType: "feed.rating",
        payloadVersion: 1,
        createdAt: "2026-12-17T10:04:00Z",
        sequence: 3,
      },
    ]);
    expect(cleared).toBeUndefined();

    // Substantive rev 3 starts unrated while rev 1 retains its rating.
    expect(activeCardRating([])).toBeUndefined();
    expect(activeCardRating([responses[0]!])?.vote).toBe("down");
  });

  test("answerOutbox v2 holds, lists, isolates per-response keys, validates strictly, and releases cardRating entries", () => {
    pinClock();
    const restore = installDom();
    cleanups.push(restore);
    const space = "space-outbox-test";
    const answer: HeldAnswer = {
      sourceId: "agent-one",
      cardId: "card-1",
      revision: 1,
      issuanceId: "issuance-1",
      responseId: "resp-ans",
      choiceId: "ship",
      at: "2026-12-17T10:00:00Z",
    };
    const rating1: HeldAnswer = {
      version: 2,
      sourceId: "agent-one",
      cardId: "card-1",
      revision: 1,
      issuanceId: "issuance-1",
      responseId: "resp-rate-1",
      cardRating: { vote: "down" },
      at: "2026-12-17T10:01:00Z",
    };
    const rating2: HeldAnswer = {
      version: 2,
      sourceId: "agent-one",
      cardId: "card-1",
      revision: 1,
      issuanceId: "issuance-1",
      responseId: "resp-rate-2",
      cardRating: { vote: "down", reason: "wrong_timing", note: "Wait for morning", supersedesResponseId: "resp-rate-1" },
      at: "2026-12-17T10:02:00Z",
    };

    expect(heldAnswerKey(space, rating1)).not.toBe(heldAnswerKey(space, answer));
    expect(heldAnswerKey(space, rating1)).not.toBe(heldAnswerKey(space, rating2));

    holdAnswer(space, answer);
    holdAnswer(space, rating1);
    holdAnswer(space, rating2);
    expect(heldAnswers(space)).toHaveLength(3);
    expect(isHeld(space, rating1)).toBe(true);
    expect(countStoredAnswers(window.localStorage, Date.now(), space)).toEqual({ held: 3, unsent: 0 });

    // Reject malformed entries (v1 with cardRating, mixed ownerAction + cardRating, invalid clear with reason).
    window.localStorage.setItem(
      heldAnswerKey(space, { ...rating1, responseId: "bad-v1" }),
      JSON.stringify({ ...rating1, version: undefined, responseId: "bad-v1" }),
    );
    window.localStorage.setItem(
      heldAnswerKey(space, { ...rating1, responseId: "bad-mix" }),
      JSON.stringify({ ...rating1, ownerAction: { type: "feed.drop" }, responseId: "bad-mix" }),
    );
    window.localStorage.setItem(
      heldAnswerKey(space, { ...rating1, responseId: "bad-clear" }),
      JSON.stringify({ ...rating1, cardRating: { vote: "clear", reason: "wrong_timing" }, responseId: "bad-clear" }),
    );
    expect(heldAnswers(space)).toHaveLength(3);

    releaseAnswer(space, rating1);
    expect(isHeld(space, rating1)).toBe(false);
    expect(isHeld(space, rating2)).toBe(true);
    expect(heldAnswers(space)).toHaveLength(2);

    clearHeldAnswers(space);
    expect(heldAnswers(space)).toHaveLength(0);
  });

  test("feedStore sendCardRating writes exact identity, holds offline & replays idempotently, and sendMessage guards feed.rating", async () => {
    pinClock();
    const fixture = registryFixture();
    await fixture.source.load();
    const resources = unwrap(feedResourceNames("xyz.tinycloud.tinychat/feed", "ratetest"));
    const output = fixture.handle(resources.outputResource);
    const responses = fixture.handle(resources.responseResource);
    unwrap(await initializeFeedDatabases({ output, responses }));
    fixture.registryDb
      .query("INSERT INTO feed_agents (agent_id,agent_did,label,output_resource,response_resource,authorization_json) VALUES (?,?,?,?,?,?)")
      .run("agent-rate", "did:key:agent-rate", "Rate Agent", resources.outputResource, resources.responseResource, "{}");
    unwrap(await publishFeedCard(output, sampleCard));

    const snapshot = await fixture.source.load();
    const entry = snapshot.entries[0]!;
    expect(entry.state.card.cardId).toBe(sampleCard.cardId);

    // Online write succeeds with canonical text, caller-supplied createdAt, and private feed.rating payload.
    const saved = await fixture.source.sendCardRating!(
      entry,
      { vote: "down", reason: "too_technical", note: "  Use plain\nwords  " },
      { hold: true, responseId: "rating-online-1", createdAt: "2026-12-17T09:59:00.000Z" },
    );
    expect(saved.responseId).toBe("rating-online-1");
    expect(saved.createdAt).toBe("2026-12-17T09:59:00.000Z");
    expect(saved.cardId).toBe(sampleCard.cardId);
    expect(saved.revision).toBe(sampleCard.revision);
    expect(saved.issuanceId).toBe(sampleCard.issuanceId);
    expect(saved.text).toBe("Rating: down [too_technical]: Use plain words");
    expect(fixture.source.holdsAnswer?.(entry, "rating-online-1")).toBe(false);

    const payload = unwrap(await readFeedResponsePayload(responses, saved));
    expect(payload).toEqual({
      type: "feed.rating",
      version: 1,
      data: { vote: "down", reason: "too_technical", note: "Use plain words" },
    });

    // Offline transport failure keeps the rating held in outbox without throwing unsent banners.
    fixture.setFailWrites(true);
    const heldCreatedAt = "2026-12-17T10:05:00.000Z";
    await expect(
      fixture.source.sendCardRating!(
        entry,
        { vote: "up", supersedesResponseId: "rating-online-1" },
        { hold: true, responseId: "rating-offline-2", createdAt: heldCreatedAt },
      ),
    ).rejects.toThrow();
    expect(fixture.source.holdsAnswer?.(entry, "rating-offline-2")).toBe(true);

    // Pre-existing unsent answer on the same card must NOT be suppressed by a replayed rating outcome.
    recordUnsentAnswer("rating-test-space", {
      sourceId: entry.source.sourceId,
      cardId: sampleCard.cardId,
      revision: sampleCard.revision,
      issuanceId: sampleCard.issuanceId,
      outcome: "refused",
      text: "Previous unsent answer",
      at: "2026-12-17T10:04:00.000Z",
    });

    // Reconnect and flush from a fresh store instance.
    fixture.setFailWrites(false);
    const reopened = fixture.fresh();
    await reopened.load();
    const outcomes = await reopened.flushHeldAnswers!();
    expect(outcomes).toEqual([
      { sourceId: entry.source.sourceId, cardId: sampleCard.cardId, kind: "rating", outcome: "sent" },
      { sourceId: entry.source.sourceId, cardId: sampleCard.cardId, outcome: "refused", text: "Previous unsent answer" },
    ]);
    expect(reopened.holdsAnswer?.(entry, "rating-offline-2")).toBe(false);

    const stored = unwrap(await listFeedResponses(responses, sampleCard));
    const replayed = stored.find((item) => item.responseId === "rating-offline-2");
    expect(replayed?.text).toBe("Rating: up");
    expect(replayed?.createdAt).toBe(heldCreatedAt);

    // Defense-in-depth refusal in sendMessage on non-canonical feed.rating message.
    await expect(
      reopened.sendMessage!(
        entry,
        {
          responseId: "bad-rating-msg",
          cardId: sampleCard.cardId,
          revision: sampleCard.revision,
          issuanceId: sampleCard.issuanceId,
          kind: "message",
          text: "Rating: clear: illegal note",
          createdAt: "2026-12-17T10:10:00Z",
        },
        { type: "feed.rating", version: 1, data: { vote: "clear" } },
      ),
    ).rejects.toThrow("canonical rating header");
  });
});

describe("non-interference in conversations, threads, and history", () => {
  test("plainConversation and HomeCardThread exclude feed.rating while HistoryTimeline maps ratings cleanly", () => {
    const responses: FeedResponse[] = [
      {
        responseId: "c-1",
        cardId: sampleCard.cardId,
        revision: 1,
        issuanceId: "issuance-rate-1",
        kind: "message",
        text: "Can you clarify?",
        createdAt: "2026-12-17T10:01:00Z",
        sequence: 1,
      },
      {
        responseId: "rate-1",
        cardId: sampleCard.cardId,
        revision: 1,
        issuanceId: "issuance-rate-1",
        kind: "message",
        text: "Rating: up",
        payloadType: "feed.rating",
        payloadVersion: 1,
        createdAt: "2026-12-17T10:02:00Z",
        sequence: 2,
      },
      {
        responseId: "rate-2",
        cardId: sampleCard.cardId,
        revision: 1,
        issuanceId: "issuance-rate-1",
        kind: "message",
        text: "Rating: down [unnecessary_ask]: Auto-ship instead",
        payloadType: "feed.rating",
        payloadVersion: 1,
        createdAt: "2026-12-17T10:03:00Z",
        sequence: 3,
      },
      {
        responseId: "rate-3",
        cardId: sampleCard.cardId,
        revision: 1,
        issuanceId: "issuance-rate-1",
        kind: "message",
        text: "Rating: clear",
        payloadType: "feed.rating",
        payloadVersion: 1,
        createdAt: "2026-12-17T10:04:00Z",
        sequence: 4,
      },
    ];

    const entry = sampleEntry(responses);
    expect(isCardRating(responses[1]!)).toBe(true);
    expect(isCardRating(responses[0]!)).toBe(false);

    // CardConversation excludes all feed.rating entries; only "c-1" appears and waits for confirmation.
    const lines = plainConversation(entry);
    expect(lines.map((line) => line.id)).toEqual(["c-1"]);
    expect(awaitingConfirmation(lines).map((line) => line.id)).toEqual(["c-1"]);

    // HomeCardThread threadSize excludes feed.rating entries.
    const record = {
      kind: "ask",
      id: "ask-1",
      title: "Ship?",
      body: "",
      from: "Naomi",
      status: "open",
      options: [],
      links: [],
      context: { background: "Context", known: [], related: [] },
      createdAt: "2026-12-17T10:00:00Z",
    } as unknown as BoardRecord;
    const owner: SitrepOwnerData = {
      answers: [],
      claimDecisions: [],
      threads: [],
      states: [],
      deliveries: [],
    };
    expect(threadSize(entry, record, owner)).toBe(1);
    expect(typeof HomeCardThread).toBe("function");

    // HistoryTimeline maps rating messages cleanly without noisy Received steps.
    const items = historyFromEntry(entry);
    expect(items.map((item) => ({ title: item.title, detail: item.detail }))).toEqual([
      { title: "Posted", detail: undefined },
      { title: "You commented", detail: "Can you clarify?" },
      { title: "Marked good card", detail: undefined },
      { title: "Marked bad card", detail: "[Didn't need me] Auto-ship instead" },
      { title: "Cleared card rating", detail: undefined },
    ]);
  });
});
