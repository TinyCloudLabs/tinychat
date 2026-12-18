import { useEffect, useMemo, useState } from "react";
import type { FeedResponse, NewFeedMessage } from "@tinycloud/sdk-services/feed";
import { FeedViewEntries } from "@/feed/FeedView";
import { cardRatingMessage, type FeedCardRatingPayloadData } from "@/feed/cardRating";
import { FEED_VIEW_MODE_KEY } from "@/feed/feedViewMode";
import type { HomeFeedEntry, HomeFeedRatingOptions, HomeFeedSnapshot, HomeFeedSource } from "@/feed/feedStoreTypes";
import { ownerActionMessage, type OwnerAction } from "@/feed/ownerActions";
import { syntheticRecord } from "@/feed/sitrep.fixtures";
import type { HarnessScreen } from "../screen";

function makeRatingResponse(
  card: { cardId: string; revision: number; issuanceId: string },
  data: FeedCardRatingPayloadData,
  responseId: string,
  sequence: number,
  createdAt: string,
): FeedResponse {
  const { message, payload } = cardRatingMessage(
    data,
    { cardId: card.cardId, revision: card.revision, issuanceId: card.issuanceId, responseId },
    createdAt,
  );
  return {
    ...message,
    sequence,
    payloadType: payload.type,
    payloadVersion: payload.version,
  };
}

function createRatingHarnessSource(): HomeFeedSource {
  const now = Date.now();
  const iso = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();

  const rociSource = {
    sourceId: "rocinante",
    agentDid: "did:key:lab-rocinante",
    label: "Rocinante",
    output: { spaceId: "owner", database: "xyz.tinycloud.tinychat/feed/feed_output_rocinante" },
    responses: { spaceId: "owner", database: "xyz.tinycloud.tinychat/feed/feed_responses_rocinante" },
  };

  const unratedDecision: HomeFeedEntry = {
    source: rociSource,
    state: {
      card: {
        cardId: "rating-unrated-decision",
        revision: 1,
        issuanceId: "issuance-1",
        kind: "decision",
        needsResponse: true,
        title: "Deploy the staging build to testers?",
        body: "All unit checks and desktop smoke checks passed.",
        choices: [
          { id: "deploy", label: "Deploy now" },
          { id: "hold", label: "Wait for tomorrow" },
        ],
        urgency: 3,
        createdAt: iso(10),
        payload: {
          type: "ship",
          project: "tinychat",
          source: { label: "Release queue" },
          reviewer: { host: "ci-linux", attempts: 1 },
          schedule: "Ready now",
        },
      },
      response: null,
      acknowledgement: null,
      outcome: null,
    },
    view: { sourceId: "rocinante", cardId: "rating-unrated-decision", revision: 1, issuanceId: "issuance-1" },
    responses: [],
  };

  const downTrayCard = {
    cardId: "rating-down-tray-open",
    revision: 1,
    issuanceId: "issuance-1",
    kind: "decision",
    needsResponse: true,
    title: "Rotate local cache keys before Friday?",
    body: "Current cache keys have been active for three weeks.",
    choices: [
      { id: "rotate", label: "Rotate now" },
      { id: "keep", label: "Keep current keys" },
    ],
    urgency: 2,
    createdAt: iso(20),
    payload: {
      type: "access",
      project: "tinychat",
      source: { label: "Vault maintenance" },
    },
  };
  const downTrayDecision: HomeFeedEntry = {
    source: rociSource,
    state: { card: downTrayCard, response: null, acknowledgement: null, outcome: null },
    view: { sourceId: "rocinante", cardId: downTrayCard.cardId, revision: 1, issuanceId: "issuance-1" },
    responses: [makeRatingResponse(downTrayCard, { vote: "down" }, "resp-down-open", 1, iso(19))],
  };

  const sitrepCreated = iso(30);
  const sitrepRecord: Record<string, unknown> = {
    ...syntheticRecord("ask"),
    id: "ask-rating-harness",
    from: "Holden",
    title: "Choose merge window for the Feed update",
    body: "Ready for review and merge once checks finish.",
    links: [],
    createdAt: sitrepCreated,
    updatedAt: sitrepCreated,
    askedAt: sitrepCreated,
    urgency: 1,
  };
  const sitrepCard = {
    cardId: "rating-sitrep-collapsed",
    revision: 1,
    issuanceId: "issuance-1",
    kind: "ask",
    needsResponse: true,
    title: String(sitrepRecord.title),
    body: String(sitrepRecord.body),
    urgency: 1,
    createdAt: sitrepCreated,
    payload: {
      sitrep: { version: 1, record: sitrepRecord },
      project: "tinychat",
      source: { label: "Rocinante board", ref: "xyz.tinycloud.rocinante/board/ask/ask-rating-harness" },
    },
  };
  const sitrepDownEntry: HomeFeedEntry = {
    source: rociSource,
    state: { card: sitrepCard, response: null, acknowledgement: null, outcome: null },
    view: { sourceId: "rocinante", cardId: sitrepCard.cardId, revision: 1, issuanceId: "issuance-1" },
    responses: [
      makeRatingResponse(sitrepCard, { vote: "down", reason: "unnecessary_ask" }, "resp-sitrep-down", 2, iso(28)),
    ],
  };

  const busyUpdateCard = {
    cardId: "rating-busy-update-up",
    revision: 1,
    issuanceId: "issuance-1",
    kind: "update",
    needsResponse: false,
    title: "Nightly space cleanup finished",
    body: "Checked three spaces and compacted expired sync logs without issues.",
    urgency: 1,
    createdAt: iso(40),
    payload: {
      type: "news",
      project: "tinychat",
      source: { label: "Maintenance job" },
      reviewer: { status: "passed" },
      metrics: { spacesChecked: 3, compactedMb: 18 },
      schedule: "02:00 UTC",
    },
  };
  const busyUpdateUp: HomeFeedEntry = {
    source: rociSource,
    state: { card: busyUpdateCard, response: null, acknowledgement: null, outcome: null },
    view: { sourceId: "rocinante", cardId: busyUpdateCard.cardId, revision: 1, issuanceId: "issuance-1" },
    responses: [makeRatingResponse(busyUpdateCard, { vote: "up" }, "resp-up-busy", 3, iso(38))],
  };

  const owner = { answers: [], states: [], claimDecisions: [], threads: [], deliveries: [], heldNotes: [] };
  const entries: HomeFeedEntry[] = [unratedDecision, downTrayDecision, sitrepDownEntry, busyUpdateUp];
  let seq = 10;
  const listeners = new Set<() => void>();
  const quiet = async () => {};

  const appendResponse = (entry: HomeFeedEntry, saved: FeedResponse) => {
    const target = entries.find((candidate) => candidate.state.card.cardId === entry.state.card.cardId);
    if (!target) return;
    target.responses = [...(target.responses ?? []), saved];
    for (const listener of listeners) listener();
  };

  return {
    async load(): Promise<HomeFeedSnapshot> {
      return structuredClone({
        entries,
        historicalEntries: [],
        settings: { defaultSelector: "both" as const },
        sitrep: owner,
      }) as unknown as HomeFeedSnapshot;
    },
    async saveResponse(entry, response) {
      const saved = { ...response, sequence: ++seq } as FeedResponse;
      const target = entries.find((candidate) => candidate.state.card.cardId === entry.state.card.cardId);
      if (target) target.state.response = saved;
      return saved;
    },
    async sendOwnerAction(entry, action: OwnerAction) {
      const card = entry.state.card;
      const { message, payload } = ownerActionMessage(
        action,
        { responseId: crypto.randomUUID(), cardId: card.cardId, revision: card.revision, issuanceId: card.issuanceId },
        new Date().toISOString(),
      );
      const saved: FeedResponse = { ...message, sequence: ++seq, payloadType: payload.type, payloadVersion: payload.version };
      appendResponse(entry, saved);
      return saved;
    },
    async sendCardRating(entry, rating: FeedCardRatingPayloadData, options?: HomeFeedRatingOptions) {
      const card = entry.state.card;
      const responseId = options?.responseId ?? crypto.randomUUID();
      const saved = makeRatingResponse(card, rating, responseId, ++seq, options?.createdAt ?? new Date().toISOString());
      appendResponse(entry, saved);
      return saved;
    },
    async sendMessage(entry, message: NewFeedMessage, payload) {
      const saved: FeedResponse = {
        ...message,
        sequence: ++seq,
        ...(payload ? { payloadType: payload.type, payloadVersion: payload.version } : {}),
      };
      appendResponse(entry, saved);
      return saved;
    },
    holdsAnswer: () => false,
    saveOwnerState: quiet,
    saveHeldNote: quiet,
    markSeen: quiet,
    snooze: quiet,
    setDefaultSelector: quiet,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

function HomeFeedCardRatingScreen() {
  const [prevMode] = useState(() => {
    try {
      const prev = window.localStorage.getItem(FEED_VIEW_MODE_KEY);
      window.localStorage.setItem(FEED_VIEW_MODE_KEY, "expanded");
      return prev;
    } catch {
      return null;
    }
  });
  const source = useMemo(() => createRatingHarnessSource(), []);

  useEffect(() => {
    let opened = false;
    const tryOpenTray = () => {
      if (opened) return false;
      const card = document.querySelector<HTMLElement>('li[data-card-key*="rating-down-tray-open"]');
      const editBtn = card?.querySelector<HTMLButtonElement>('[data-rating-summary="down"] button');
      if (!editBtn) return false;
      opened = true;
      editBtn.click();
      return true;
    };
    const timer = tryOpenTray()
      ? undefined
      : window.setInterval(() => {
          if (tryOpenTray()) window.clearInterval(timer);
        }, 50);
    return () => {
      if (timer !== undefined) window.clearInterval(timer);
      try {
        if (prevMode === null) window.localStorage.removeItem(FEED_VIEW_MODE_KEY);
        else window.localStorage.setItem(FEED_VIEW_MODE_KEY, prevMode);
      } catch {
        // Ignore storage errors during unmount.
      }
    };
  }, [prevMode]);

  return <FeedViewEntries realEntries={[]} source={source} />;
}

export const homeFeedCardRatingScreens: HarnessScreen[] = [
  {
    id: "home-feed-card-rating",
    group: "homeFeedCardRating",
    layout: "document",
    interactive: true,
    readyWhen: '[data-rating-tray="open"]',
    render: () => <HomeFeedCardRatingScreen />,
  },
];
