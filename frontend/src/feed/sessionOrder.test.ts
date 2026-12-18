import { describe, expect, test } from "bun:test";
import type { FeedResponse, HomeFeedEntry } from "./feedStoreTypes";
import {
  BELOW_ACTIVE_ANCHOR,
  cardContentSignature,
  EMPTY_SESSION_ORDER,
  reconcileSession,
  type ActiveSectionId,
  type InputRow,
  type SessionCardSlot,
  type SessionOrderState,
} from "./sessionOrder";

const SOURCE = {
  sourceId: "agent-one",
  agentDid: "did:key:test-agent",
  label: "Avery",
  output: { spaceId: "space-1", database: "xyz.tinycloud.tinychat/feed_output_one" },
  responses: { spaceId: "space-1", database: "xyz.tinycloud.tinychat/feed_responses_one" },
};

function makeEntry(
  cardId: string,
  title: string,
  opts: {
    revision?: number;
    needsResponse?: boolean;
    body?: string;
    replies?: string[];
    seenAt?: string;
    response?: FeedResponse | null;
    acknowledgement?: boolean;
    outcomePhase?: "succeeded" | "failed";
  } = {},
): HomeFeedEntry {
  const revision = opts.revision ?? 1;
  const issuanceId = `issuance-${cardId}-${revision}`;
  const needsResponse = opts.needsResponse ?? true;
  return {
    source: SOURCE,
    state: {
      card: {
        cardId,
        revision,
        issuanceId,
        kind: needsResponse ? "ask" : "info",
        needsResponse,
        title,
        body: opts.body ?? "",
        urgency: 1,
        createdAt: "2026-12-18T10:00:00.000Z",
        choices: needsResponse ? [{ id: "approve", label: "Approve" }, { id: "hold", label: "Hold" }] : undefined,
        ...(opts.replies?.length ? { payload: { render: "thread", replies: opts.replies.map((text) => ({ text })) } } : {}),
      },
      response: opts.response ?? null,
      acknowledgement: opts.acknowledgement
        ? { responseId: "r-1", handlingId: "h-1", phase: "acknowledged", createdAt: "2026-12-18T10:01:00.000Z" }
        : null,
      outcome: opts.outcomePhase
        ? { responseId: "r-1", handlingId: "h-2", phase: opts.outcomePhase, createdAt: "2026-12-18T10:02:00.000Z" }
        : null,
    },
    view: {
      sourceId: SOURCE.sourceId,
      cardId,
      revision,
      issuanceId,
      ...(opts.seenAt ? { seenAt: opts.seenAt } : {}),
    },
  };
}

const lineageOf = (entry: HomeFeedEntry) => `${entry.source.sourceId}\0${entry.state.card.cardId}`;
const keyOf = (entry: HomeFeedEntry) => `${entry.source.sourceId}\0${entry.state.card.cardId}\0${entry.state.card.revision}\0${entry.state.card.issuanceId}`;
const signatureOf = (entry: HomeFeedEntry) => cardContentSignature(entry);
const isDecision = (entry: HomeFeedEntry) => entry.state.card.needsResponse;

function step(
  prev: SessionOrderState,
  opts: {
    mode: "reset" | "owner" | "live";
    needs?: HomeFeedEntry[];
    updates?: HomeFeedEntry[];
    pendingAndHistory?: HomeFeedEntry[];
    sectionOrder?: readonly ActiveSectionId[];
    anchorSlotId?: string | null;
    ownerActed?: string[];
    waiting?: string[];
    openInDrawer?: string[];
    decideMode?: boolean;
  },
): SessionOrderState {
  const needs = opts.needs ?? [];
  const updates = opts.updates ?? [];
  const pendingAndHistory = opts.pendingAndHistory ?? [];
  const baseRows: Record<ActiveSectionId, InputRow[]> = {
    needs: needs.map((item) => ({ kind: "card", item })),
    updates: updates.map((item) => ({ kind: "card", item })),
  };
  return reconcileSession(prev, {
    mode: opts.mode,
    baseSectionOrder: opts.sectionOrder ?? ["needs", "updates"],
    baseRows,
    allCurrentEntries: [...needs, ...updates, ...pendingAndHistory],
    pendingAndHistoryEntries: pendingAndHistory,
    anchorSlotId: opts.anchorSlotId ?? null,
    ownerActedLineages: new Set(opts.ownerActed ?? []),
    waitingLineages: new Set(opts.waiting ?? []),
    openInDrawerLineages: new Set(opts.openInDrawer ?? []),
    decideMode: opts.decideMode,
    lineageOf,
    keyOf,
    signatureOf,
    isDecision,
  });
}

function cardsOf(state: SessionOrderState, sec: ActiveSectionId): SessionCardSlot[] {
  return state.sections[sec].filter((row): row is SessionCardSlot => row.kind === "card");
}

function labelsOf(state: SessionOrderState, sec: ActiveSectionId): string[] {
  return cardsOf(state, sec).map((slot) => {
    const tag = slot.badge ? `:${slot.badge}` : "";
    const frozen = slot.frozen ? ":frozen" : "";
    return `${slot.entry.state.card.cardId}@r${slot.entry.state.card.revision}${tag}${frozen}`;
  });
}

describe("cardContentSignature", () => {
  test("ignores owner responses, seenAt, and routine acknowledgements/succeeded outcomes", () => {
    const base = makeEntry("alpha", "Approve deploy");
    const withSeen = makeEntry("alpha", "Approve deploy", { seenAt: "2026-12-18T10:05:00.000Z" });
    const withAck = makeEntry("alpha", "Approve deploy", { acknowledgement: true, outcomePhase: "succeeded" });
    const withAnswer = makeEntry("alpha", "Approve deploy", {
      response: {
        responseId: "r-1",
        cardId: "alpha",
        revision: 1,
        issuanceId: "issuance-alpha-1",
        kind: "answer",
        choiceId: "approve",
        createdAt: "2026-12-18T10:01:00.000Z",
        sequence: 1,
      },
    });
    const baseSig = cardContentSignature(base);
    expect(cardContentSignature(withSeen)).toBe(baseSig);
    expect(cardContentSignature(withAck)).toBe(baseSig);
    expect(cardContentSignature(withAnswer)).toBe(baseSig);
  });

  test("changes when agent adds replies, edits content, bumps revision, or reports failed outcome", () => {
    const baseSig = cardContentSignature(makeEntry("alpha", "Approve deploy"));
    expect(cardContentSignature(makeEntry("alpha", "Approve deploy", { revision: 2, replies: ["Agent replied"] }))).not.toBe(baseSig);
    expect(cardContentSignature(makeEntry("alpha", "Approve deploy", { body: "Updated body" }))).not.toBe(baseSig);
    expect(cardContentSignature(makeEntry("alpha", "Approve deploy", { outcomePhase: "failed" }))).not.toBe(baseSig);
  });
});

describe("reconcileSession", () => {
  test("initial load locks order with no arrival badges", () => {
    const a = makeEntry("a", "Alpha");
    const b = makeEntry("b", "Beta");
    const u1 = makeEntry("u1", "Update 1", { needsResponse: false });
    const s0 = step(EMPTY_SESSION_ORDER, { mode: "reset", needs: [a, b], updates: [u1] });

    expect(s0.initialized).toBe(true);
    expect(s0.sectionOrder).toEqual(["needs", "updates"]);
    expect(labelsOf(s0, "needs")).toEqual(["a@r1", "b@r1"]);
    expect(labelsOf(s0, "updates")).toEqual(["u1@r1"]);
  });

  test("inserts new card at next + 1 when at top (currIdx = 0 of 3)", () => {
    const a = makeEntry("a", "A");
    const b = makeEntry("b", "B");
    const c = makeEntry("c", "C");
    const d = makeEntry("d", "D");

    const s0 = step(EMPTY_SESSION_ORDER, { mode: "reset", needs: [a, b, c] });
    // Even if base order puts D at index 0, live commit keeps A, B steady and puts D at next + 1 (index 2).
    const s1 = step(s0, { mode: "live", needs: [d, a, b, c], anchorSlotId: lineageOf(a) });

    expect(labelsOf(s1, "needs")).toEqual(["a@r1", "b@r1", "d@r1:new", "c@r1"]);
  });

  test("inserts new card directly below current card when only 1 card exists", () => {
    const a = makeEntry("a", "A");
    const b = makeEntry("b", "B");
    const s0 = step(EMPTY_SESSION_ORDER, { mode: "reset", needs: [a] });
    const s1 = step(s0, { mode: "live", needs: [b, a], anchorSlotId: lineageOf(a) });

    expect(labelsOf(s1, "needs")).toEqual(["a@r1", "b@r1:new"]);
  });

  test("inserts new card at next + 1 when scrolled to middle (currIdx = 1 of 4)", () => {
    const a = makeEntry("a", "A");
    const b = makeEntry("b", "B");
    const c = makeEntry("c", "C");
    const d = makeEntry("d", "D");
    const e = makeEntry("e", "E");

    const s0 = step(EMPTY_SESSION_ORDER, { mode: "reset", needs: [a, b, c, d] });
    const s1 = step(s0, { mode: "live", needs: [e, a, b, c, d], anchorSlotId: lineageOf(b) });

    expect(labelsOf(s1, "needs")).toEqual(["a@r1", "b@r1", "c@r1", "e@r1:new", "d@r1"]);
  });

  test("freezes updated card ABOVE reader and spawns updated copy at next + 1 with Updated badge and unique slotId", () => {
    const a1 = makeEntry("a", "A");
    const b = makeEntry("b", "B");
    const c = makeEntry("c", "C");
    const d = makeEntry("d", "D");
    const e = makeEntry("e", "E");
    const a2 = makeEntry("a", "A", { revision: 2, replies: ["Agent replied"] });

    const s0 = step(EMPTY_SESSION_ORDER, { mode: "reset", needs: [a1, b, c, d, e] });
    const s1 = step(s0, { mode: "live", needs: [a2, b, c, d, e], anchorSlotId: lineageOf(c) });

    expect(labelsOf(s1, "needs")).toEqual(["a@r1:frozen", "b@r1", "c@r1", "d@r1", "a@r2:updated", "e@r1"]);
    const slotIds = cardsOf(s1, "needs").map((slot) => slot.slotId);
    expect(new Set(slotIds).size).toBe(slotIds.length);
  });

  test("freezes substantively updated card AT reader and places updated copy at next + 1, while swapping reply-only updates on anchor in place", () => {
    const a1 = makeEntry("a", "A");
    const b = makeEntry("b", "B");
    const c = makeEntry("c", "C");
    const aReply = makeEntry("a", "A", { revision: 2, replies: ["Fresh reply"] });
    const aSubstantive = makeEntry("a", "A", { revision: 2, body: "Changed terms" });

    const s0 = step(EMPTY_SESSION_ORDER, { mode: "reset", needs: [a1, b, c] });
    const sReply = step(s0, { mode: "live", needs: [aReply, b, c], anchorSlotId: lineageOf(a1) });
    expect(labelsOf(sReply, "needs")).toEqual(["a@r2", "b@r1", "c@r1"]);

    const sSub = step(s0, { mode: "live", needs: [aSubstantive, b, c], anchorSlotId: lineageOf(a1) });
    expect(labelsOf(sSub, "needs")).toEqual(["a@r1:frozen", "b@r1", "a@r2:updated", "c@r1"]);
  });

  test("updates card AT next in place with Updated badge without creating a duplicate", () => {
    const a = makeEntry("a", "A");
    const b1 = makeEntry("b", "B");
    const c = makeEntry("c", "C");
    const b2 = makeEntry("b", "B", { revision: 2, replies: ["Reply on next"] });

    const s0 = step(EMPTY_SESSION_ORDER, { mode: "reset", needs: [a, b1, c] });
    const s1 = step(s0, { mode: "live", needs: [b2, a, c], anchorSlotId: lineageOf(a) });

    expect(labelsOf(s1, "needs")).toEqual(["a@r1", "b@r2:updated", "c@r1"]);
  });

  test("moves updated card strictly BELOW next up to next + 1 with Updated badge", () => {
    const a = makeEntry("a", "A");
    const b = makeEntry("b", "B");
    const c = makeEntry("c", "C");
    const d1 = makeEntry("d", "D");
    const d2 = makeEntry("d", "D", { revision: 2, replies: ["Reply on D"] });

    const s0 = step(EMPTY_SESSION_ORDER, { mode: "reset", needs: [a, b, c, d1] });
    const s1 = step(s0, { mode: "live", needs: [d2, a, b, c], anchorSlotId: lineageOf(a) });

    expect(labelsOf(s1, "needs")).toEqual(["a@r1", "b@r1", "d@r2:updated", "c@r1"]);
  });

  test("repeated update to already-spawned card below next replaces that updated slot without duplicating frozen copies", () => {
    const a1 = makeEntry("a", "A");
    const b = makeEntry("b", "B");
    const c = makeEntry("c", "C");
    const x = makeEntry("x", "X");
    const a2 = makeEntry("a", "A", { revision: 2, body: "Edited once" });
    const a3 = makeEntry("a", "A", { revision: 3, body: "Edited twice" });

    const s0 = step(EMPTY_SESSION_ORDER, { mode: "reset", needs: [a1, b, c] });
    // Anchor at a1 -> non-reply a2 spawns at index 2 (after b).
    const s1 = step(s0, { mode: "live", needs: [a2, b, c], anchorSlotId: lineageOf(a1) });
    expect(labelsOf(s1, "needs")).toEqual(["a@r1:frozen", "b@r1", "a@r2:updated", "c@r1"]);

    // New card x pushes a2 to index 3 while anchor stays at a1; then a3 updates a2 -> moves a3 to next + 1 (index 2).
    const s2 = step(s1, { mode: "live", needs: [x, a2, b, c], anchorSlotId: lineageOf(a1) });
    const s3 = step(s2, { mode: "live", needs: [a3, x, b, c], anchorSlotId: lineageOf(a1) });

    expect(labelsOf(s3, "needs")).toEqual(["a@r1:frozen", "b@r1", "a@r3:updated", "x@r1:new", "c@r1"]);
  });

  test("surfaces agent reply to Pending or History card at next + 1 with Updated badge and drops duplicate when drawer opens", () => {
    const a = makeEntry("a", "A");
    const b = makeEntry("b", "B");
    const h1 = makeEntry("h1", "History Card", { needsResponse: false });
    const h2 = makeEntry("h1", "History Card", { needsResponse: false, revision: 2, replies: ["Agent replied in history"] });

    const s0 = step(EMPTY_SESSION_ORDER, { mode: "reset", needs: [a, b], pendingAndHistory: [h1] });
    const s1 = step(s0, { mode: "live", needs: [a, b], pendingAndHistory: [h2], anchorSlotId: lineageOf(a) });

    expect(labelsOf(s1, "needs")).toEqual(["a@r1", "b@r1", "h1@r2:updated"]);

    // Expanding the Pending/History drawer clears the surfaced active copy so there is no duplicate.
    const sAfterOpen = step(s1, {
      mode: "live",
      needs: [a, b],
      pendingAndHistory: [h2],
      anchorSlotId: lineageOf(a),
      openInDrawer: [lineageOf(h2)],
    });
    expect(labelsOf(sAfterOpen, "needs")).toEqual(["a@r1", "b@r1"]);

    // When the card IS open inside an expanded Pending/History drawer initially, do not spawn a duplicate above.
    const sDrawer = step(s0, {
      mode: "live",
      needs: [a, b],
      pendingAndHistory: [h2],
      anchorSlotId: lineageOf(a),
      openInDrawer: [lineageOf(h2)],
    });
    expect(labelsOf(sDrawer, "needs")).toEqual(["a@r1", "b@r1"]);
  });

  test("historical backfill new to knownSignatures stays in History and does not insert into active sections", () => {
    const a = makeEntry("a", "A");
    const oldHist = makeEntry("old-1", "Old Done", { needsResponse: false });

    const s0 = step(EMPTY_SESSION_ORDER, { mode: "reset", needs: [a], pendingAndHistory: [] });
    const s1 = step(s0, { mode: "live", needs: [a], pendingAndHistory: [oldHist], anchorSlotId: lineageOf(a) });

    expect(labelsOf(s1, "needs")).toEqual(["a@r1"]);
    expect(labelsOf(s1, "updates")).toEqual([]);
    expect(s1.knownSignatures.has(lineageOf(oldHist))).toBe(true);
  });

  test("keeps frozen slot when a card at or above reader vanishes in background", () => {
    const a = makeEntry("a", "A");
    const b = makeEntry("b", "B");
    const c = makeEntry("c", "C");

    const s0 = step(EMPTY_SESSION_ORDER, { mode: "reset", needs: [a, b, c] });
    const s1 = step(s0, { mode: "live", needs: [b, c], anchorSlotId: lineageOf(b) });

    expect(labelsOf(s1, "needs")).toEqual(["a@r1:frozen", "b@r1", "c@r1"]);
  });

  test("owner action updates or removes only the acted card without triggering Updated badge", () => {
    const a = makeEntry("a", "A");
    const b = makeEntry("b", "B");
    const c = makeEntry("c", "C");

    const s0 = step(EMPTY_SESSION_ORDER, { mode: "reset", needs: [a, b, c] });
    const s1 = step(s0, {
      mode: "owner",
      needs: [b, c],
      pendingAndHistory: [a],
      anchorSlotId: lineageOf(a),
      ownerActed: [lineageOf(a)],
    });

    expect(labelsOf(s1, "needs")).toEqual(["b@r1", "c@r1"]);
  });

  test("keeps adaptive section order locked mid-session and resets cleanly on Refresh", () => {
    const a = makeEntry("a", "A");
    const u1 = makeEntry("u1", "U1", { needsResponse: false });
    const u2 = makeEntry("u2", "U2", { needsResponse: false });

    const s0 = step(EMPTY_SESSION_ORDER, { mode: "reset", needs: [a], updates: [u1], sectionOrder: ["needs", "updates"] });
    const s1 = step(s0, {
      mode: "live",
      needs: [a],
      updates: [u2, u1],
      sectionOrder: ["updates", "needs"],
      anchorSlotId: lineageOf(a),
    });

    expect(s1.sectionOrder).toEqual(["needs", "updates"]);
    expect(labelsOf(s1, "needs")).toEqual(["a@r1", "u2@r1:new"]);

    const sReset = step(s1, { mode: "reset", needs: [a], updates: [u2, u1], sectionOrder: ["updates", "needs"] });
    expect(sReset.sectionOrder).toEqual(["updates", "needs"]);
    expect(labelsOf(sReset, "needs")).toEqual(["a@r1"]);
    expect(labelsOf(sReset, "updates")).toEqual(["u2@r1", "u1@r1"]);
  });

  test("below-active anchor appends arrivals at bottom of active stream", () => {
    const a = makeEntry("a", "A");
    const b = makeEntry("b", "B");
    const c = makeEntry("c", "C");

    const s0 = step(EMPTY_SESSION_ORDER, { mode: "reset", needs: [a, b] });
    const s1 = step(s0, { mode: "live", needs: [c, a, b], anchorSlotId: BELOW_ACTIVE_ANCHOR });

    expect(labelsOf(s1, "needs")).toEqual(["a@r1", "b@r1", "c@r1:new"]);
  });

  test("marks a non-reply revision (new issuance/lineage) of a known card with Updated badge instead of New", () => {
    const a1 = makeEntry("a", "A");
    const b = makeEntry("b", "B");
    const c = makeEntry("c", "C");
    const a2 = makeEntry("a", "A", { revision: 2, body: "Substantive edit" });
    // Simulate plain card whose non-reply edit changes its lineageKey.
    const lineageByEntryRev = (entry: HomeFeedEntry) => `${entry.source.sourceId}\0${entry.state.card.cardId}\0${entry.state.card.issuanceId}`;

    const s0 = reconcileSession(EMPTY_SESSION_ORDER, {
      mode: "reset",
      baseSectionOrder: ["needs", "updates"],
      baseRows: { needs: [{ kind: "card", item: a1 }, { kind: "card", item: b }, { kind: "card", item: c }], updates: [] },
      allCurrentEntries: [a1, b, c],
      pendingAndHistoryEntries: [],
      anchorSlotId: null,
      lineageOf: lineageByEntryRev,
      keyOf,
      signatureOf,
      isDecision,
    });
    const s1 = reconcileSession(s0, {
      mode: "live",
      baseSectionOrder: ["needs", "updates"],
      baseRows: { needs: [{ kind: "card", item: a2 }, { kind: "card", item: b }, { kind: "card", item: c }], updates: [] },
      allCurrentEntries: [a2, b, c],
      pendingAndHistoryEntries: [],
      anchorSlotId: lineageByEntryRev(b),
      lineageOf: lineageByEntryRev,
      keyOf,
      signatureOf,
      isDecision,
    });

    const a2Slot = cardsOf(s1, "needs").find((slot) => slot.cardKey === keyOf(a2));
    expect(a2Slot?.badge).toBe("updated");
    const frozenA1 = cardsOf(s1, "needs")[0];
    expect(frozenA1?.frozen).toBe(true);
    expect(frozenA1?.cardKey).toBe(keyOf(a1));
  });

  test("decideMode keeps non-decisions out of needs even when anchor is in needs", () => {
    const a = makeEntry("a", "Decision A");
    const b = makeEntry("b", "Decision B");
    const u = makeEntry("u", "Info U", { needsResponse: false });

    const s0 = step(EMPTY_SESSION_ORDER, { mode: "reset", needs: [a, b], decideMode: true });
    const s1 = step(s0, { mode: "live", needs: [a, b], updates: [u], anchorSlotId: lineageOf(a), decideMode: true });

    expect(labelsOf(s1, "needs")).toEqual(["a@r1", "b@r1"]);
    expect(labelsOf(s1, "updates")).toEqual(["u@r1:new"]);
  });

  test("drops surfaced drawer-origin updated slot once drawer expands even when at anchor", () => {
    const a = makeEntry("a", "A");
    const h1 = makeEntry("h1", "History H1", { response: { responseId: "r-1" } });
    const h2 = makeEntry("h1", "History H1", { revision: 2, response: { responseId: "r-1" }, replies: ["Agent replied"] });

    const s0 = step(EMPTY_SESSION_ORDER, { mode: "reset", needs: [a], pendingAndHistory: [h1] });
    const s1 = step(s0, { mode: "live", needs: [a], pendingAndHistory: [h2], anchorSlotId: lineageOf(a) });

    const surfaced = cardsOf(s1, "needs").find((slot) => slot.lineage === lineageOf(h1));
    expect(surfaced?.badge).toBe("updated");

    const s2 = step(s1, {
      mode: "owner",
      needs: [a],
      pendingAndHistory: [h2],
      anchorSlotId: surfaced?.slotId,
      openInDrawer: [lineageOf(h1)],
    });

    expect(labelsOf(s2, "needs")).toEqual(["a@r1"]);
  });
});
