// The owner asking an agent to do something, from the agent's page (TC-3130). An ask is two ordinary feed records in
// that agent's own databases, written with the owner's session like an answer: a card the owner publishes in the
// output database (`kind: "owner-ask"`, never needing a response, `payload.to` naming the agent), and a `message` on
// that card with the owner's words in the responses database. The message is what the agent hears through its usual
// delivery, and what it acknowledges (FeedHandling `acknowledged`, then `succeeded` or `failed` with
// `detail.message`), so the page shows "Sent to X", then "X received it", then the agent's answer. An ask card is
// never a card of the feed: the store keeps it out of the cards, counts and filters, and only the agent's page shows it.
import type { FeedCard, FeedResponse, FeedSource, NewFeedMessage } from "@tinycloud/sdk-services/feed";
import type { HomeFeedEntry } from "./feedStoreTypes";

export const OWNER_ASK_KIND = "owner-ask";
/** As long as a card title may be (the board's `title` limit); the full words stay in the body and the message. */
const TITLE_MAX = 140;

/** One ask before it is written. Built once per send and reused by a retry, so a retry repeats the same records. */
export interface OwnerAsk {
  /** The agent's key as the feed keys agents (HomeFeedEntries `agentKey`). */
  to: string;
  text: string;
  askId: string;
  createdAt: string;
}

export function newOwnerAsk(to: string, text: string, now = new Date()): OwnerAsk {
  return { to, text: text.trim(), askId: crypto.randomUUID(), createdAt: now.toISOString() };
}

/** The card and the message one ask writes. The message's `responseId` is the ask's `askId`. */
export function ownerAskRecords(ask: OwnerAsk): { card: FeedCard; message: NewFeedMessage } {
  const cardId = `owner-ask-${ask.askId}`;
  const title = ask.text.length > TITLE_MAX ? `${ask.text.slice(0, TITLE_MAX - 2).trimEnd()}…` : ask.text;
  const card: FeedCard = {
    cardId, revision: 1, issuanceId: ask.askId, kind: OWNER_ASK_KIND, needsResponse: false,
    title, body: ask.text, urgency: 0, createdAt: ask.createdAt,
    payload: { v: 1, to: ask.to, askId: ask.askId },
  };
  const message: NewFeedMessage = { responseId: ask.askId, cardId, revision: 1, issuanceId: ask.askId, kind: "message", text: ask.text, createdAt: ask.createdAt };
  return { card, message };
}

export function isOwnerAsk(entry: HomeFeedEntry): boolean {
  return entry.state.card.kind === OWNER_ASK_KIND;
}

/** Who an ask went to: its `payload.to`, or nothing for a record that does not say. */
export function ownerAskTo(entry: HomeFeedEntry): string | undefined {
  const payload = entry.state.card.payload;
  return payload?.v === 1 && typeof payload.to === "string" && payload.to ? payload.to : undefined;
}

/** The ask as the page holds it once written (`saved`: its stored message), before the next load reads it back. */
export function ownerAskEntry(source: FeedSource, ask: OwnerAsk, saved: FeedResponse): HomeFeedEntry {
  const { card } = ownerAskRecords(ask);
  return {
    source, state: { card, response: null, acknowledgement: null, outcome: null },
    view: { sourceId: source.sourceId, cardId: card.cardId, revision: card.revision, issuanceId: card.issuanceId },
    responses: [saved],
    responseHandling: {},
  };
}

/** The connected agents with no card among `entries`, by name: the Agents pill and list show them after those with cards. */
export function connectedWithoutCards(connections: readonly FeedSource[], entries: readonly HomeFeedEntry[]): FeedSource[] {
  const posted = new Set(entries.map((entry) => entry.source.sourceId));
  return connections.filter((source) => !posted.has(source.sourceId)).sort((a, b) => a.label.localeCompare(b.label));
}
