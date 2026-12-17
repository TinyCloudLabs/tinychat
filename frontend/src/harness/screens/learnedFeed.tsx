// "For you" with the order learned from its owner, and the "Why it's here" line on each card. Everything here is made
// up: the agents, the cards and the past visits the order is learned from. `feed-rules-why` is the same Feed while the
// rules decide alone.
import { useState } from "react";
import type { RankSession } from "@tinyboilerplate/core/feed/ranker";
import { FeedViewEntries } from "@/feed/FeedView";
import { createDefaultFeedPolicy, TuneFeedSheet } from "@/feed/adaptive";
import { saveFeedViewMode, type FeedViewMode } from "@/feed/feedViewMode";
import type { HomeFeedEntry, HomeFeedSource } from "@/feed/feedStoreTypes";
import { cardContentHash, rankerCardKey, visitCard } from "@/feed/ranker/history";
import { learn } from "@/feed/ranker/learn";
import type { LearnedOrder } from "@/feed/ranker/refresh";
import { firstLookKey } from "@/feed/ranker/store";
import type { HarnessScreen } from "../screen";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** A month of mornings in which the owner answered Harbor and left Lantern for later. */
export function sampleVisits(nowMs: number, days = 24): RankSession[] {
  return Array.from({ length: days }, (_, index) => {
    const startMs = nowMs - (days - index) * DAY;
    const items = Array.from({ length: 10 }, (_unused, card) => ({
      key: `visit-${index}-${card}`, agent: card % 2 ? "harbor" : "lantern", cardType: "update", kind: "update",
      createdAt: new Date(startMs - (card + 1) * HOUR).toISOString(), priority: 3, needsResponse: false, hasChoices: false, hasDraft: false,
      textLength: 120, fromCourier: false, ruleScore: card % 2 ? 0 : 10,
    }));
    const outcomes = Object.fromEntries(items.filter(({ agent }) => agent === "harbor").map(({ key }) => [key, { gain: 1 as const, atMs: startMs + 60_000 }]));
    return { startMs, endMs: startMs + 120_000, windowId: "morning", items, outcomes };
  });
}

function sampleCard(nowMs: number, agent: string, cardId: string, title: string, body: string, minutesAgo: number, over: Partial<HomeFeedEntry["state"]["card"]> = {}): HomeFeedEntry {
  const sourceId = agent.toLowerCase();
  const issuanceId = `${cardId}-r1`;
  return {
    source: {
      sourceId, agentDid: `did:key:sample-${sourceId}`, label: agent,
      output: { spaceId: "sample", database: `xyz.tinycloud.tinychat/feed/feed_output_${sourceId}` },
      responses: { spaceId: "sample", database: `xyz.tinycloud.tinychat/feed/feed_responses_${sourceId}` },
    },
    state: {
      card: { cardId, revision: 1, issuanceId, kind: "update", needsResponse: false, title, body, urgency: 1, createdAt: new Date(nowMs - minutesAgo * 60_000).toISOString(), payload: { priority: 3 }, ...over },
      response: null, acknowledgement: null, outcome: null,
    },
    view: { sourceId, cardId, revision: 1, issuanceId },
  };
}

const ask = { kind: "decision", needsResponse: true, choices: [{ id: "yes", label: "Approve" }, { id: "no", label: "Decline" }] };

export function sampleEntries(nowMs: number): HomeFeedEntry[] {
  return [
    sampleCard(nowMs, "Lantern", "reading", "Three essays saved for the weekend", "Long reads on gardens, maps and slow software.", 6),
    sampleCard(nowMs, "Lantern", "weather", "Dry until Thursday, then light rain", "The weekend looks clear.", 14),
    sampleCard(nowMs, "Harbor", "ferry", "Two ferry times fit your trip", "09:10 and 11:40, both with seats left.", 95),
    sampleCard(nowMs, "Harbor", "bikes", "Bike hire confirmed for Saturday", "Two bikes, from 10:00 at the pier.", 150),
    sampleCard(nowMs, "Cedar", "train", "Seat choice for the Friday train", "Window seats are still free in coach 4.", 45, ask),
    sampleCard(nowMs, "Cedar", "menu", "Menu for the team lunch", "The draft menu has one change.", 200, {
      payload: { priority: 3, replies: [{ text: "Swapped the soup, as you asked.", at: new Date(nowMs - 20 * 60_000).toISOString() }] },
    }),
    sampleCard(nowMs, "Maple", "venue", "Sign the venue form", "The venue holds the room until the form is signed.", 300, { ...ask, payload: { priority: 2, deadline: new Date(nowMs - 2 * HOUR).toISOString() } }),
    sampleCard(nowMs, "Maple", "invites", "Approve the invite text", "Invites go out as soon as you approve.", 30, { ...ask, payload: { priority: 1 } }),
  ];
}

export function sampleLearnedOrder(nowMs: number, entries: readonly HomeFeedEntry[]): LearnedOrder {
  const train = entries.find(({ state }) => state.card.cardId === "train")!;
  const key = firstLookKey(rankerCardKey(train.source.sourceId, "train"), cardContentHash(visitCard(train.state.card)));
  return {
    state: learn(sampleVisits(nowMs), nowMs),
    firstLooks: new Map([[key, { score: 62, topic: "personal", why: "You asked to see travel first", scoredAtMs: nowMs }]]),
  };
}

function sampleSource(entries: HomeFeedEntry[]): HomeFeedSource {
  const quiet = async () => {};
  return {
    async load() { return { entries, settings: { defaultSelector: "both" } }; },
    async saveResponse(_entry: unknown, response: Record<string, unknown>) { return { ...response, sequence: 1 }; },
    markSeen: quiet, snooze: quiet, setDefaultSelector: quiet,
    subscribe() { return () => {}; },
  } as unknown as HomeFeedSource;
}

/** Tune feed with "Learn my order" as its owner left it. */
function LearnSwitchSheet({ on: start }: { on: boolean }) {
  const [on, setOn] = useState(start);
  const [policy] = useState(() => createDefaultFeedPolicy("Sample"));
  return <TuneFeedSheet open onOpenChange={() => {}} policy={policy} promptText="Travel first, then what needs me." onApply={() => {}}
    learnOrder={{ on, set: async (next) => { setOn(next); } }} />;
}

function LearnedFeed({ learned, view }: { learned: boolean; view: FeedViewMode }) {
  const [{ source, order }] = useState(() => {
    saveFeedViewMode(view);
    const nowMs = Date.now();
    const entries = sampleEntries(nowMs);
    return { source: sampleSource(entries), order: learned ? sampleLearnedOrder(nowMs, entries) : null };
  });
  const [policy] = useState(() => ({ ...createDefaultFeedPolicy("Sample"), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }));
  return <FeedViewEntries realEntries={[]} source={source} adaptive={{ enabled: true, policy, promptText: "Travel first, then what needs me.", defaultSort: "adaptive", learned: order }} />;
}

// The Feed's own controls are covered by adaptive-feed; these are opened by hand to see the line and the order.
export const learnedFeedScreens: HarnessScreen[] = [
  { id: "feed-learned", group: "learnedFeed", layout: "document", interactive: true, render: () => <LearnedFeed learned view="compact" /> },
  { id: "feed-learned-expanded", group: "learnedFeed", layout: "document", interactive: true, render: () => <LearnedFeed learned view="expanded" /> },
  { id: "feed-rules-why", group: "learnedFeed", layout: "document", interactive: true, render: () => <LearnedFeed learned={false} view="compact" /> },
  { id: "feed-learn-switch", group: "learnedFeed", layout: "document", interactive: true, render: () => <LearnSwitchSheet on={false} /> },
  { id: "feed-learn-switch-on", group: "learnedFeed", layout: "document", interactive: true, render: () => <LearnSwitchSheet on /> },
];
