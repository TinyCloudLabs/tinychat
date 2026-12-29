import type {
  FeedCard,
  FeedCardState,
  FeedOwnerSettings,
  FeedOwnerView,
  FeedResponse,
  FeedSelector,
  FeedResponsePayload,
  FeedResponseHandling,
  NewFeedMessage,
  FeedSource,
  NewFeedResponse,
} from "@tinycloud/sdk-services/feed";
import type { PreparedRecipient, SamState, SitrepMessageDelivery, SitrepOwnerData, SitrepHeldNote } from "@tinyboilerplate/core/feed/sitrep";
import type { OwnerAction } from "./ownerActions";
import type { FeedRuleRecord } from "./feedRules";
import type { FeedCardRatingPayloadData } from "./cardRating";
import type { ConversationLine } from "./CardConversation";

export interface HomeFeedViewEvent {
  sequence: number;
  kind: "seen" | "snoozed";
  createdAt: string;
  snoozedUntil?: string;
}

export interface HomeFeedOwnerEvent {
  eventId: string;
  state: SamState;
}

export type HomeFeedMessageDraft = NewFeedMessage;

export type HomeThreadRoute =
  | { kind: "publisher" }
  | { kind: "recipients"; delivery: SitrepMessageDelivery }
  | { kind: "held"; unresolved: string[] };
export interface HomeHistoricalCommand {
  responseId: string;
  sourceKey: string;
  eventKey: string;
  state: SamState;
}

export interface HomeFeedEntry {
  source: FeedSource;
  /** This card came through a registered Feed delegation. Presentation only, never evidence of current access. */
  connectedAgent?: true;
  state: FeedCardState;
  view: FeedOwnerView;
  responses?: FeedResponse[];
  viewEvents?: HomeFeedViewEvent[];
  owner?: SitrepOwnerData;
  /** The agent's handling (acknowledged, succeeded or failed) of each of `responses`, by responseId; absent: none yet. */
  responseHandling?: Record<string, FeedResponseHandling>;
  /** A plain card's private answer payloads, by responseId: a post's answers (`feed.page`), the rule that answered (`feed.rule-answer`). */
  responsePayloads?: Record<string, FeedResponsePayload>;
  recipientRoute?: { recipients: PreparedRecipient[]; unresolved: string[]; receiptRecipients?: PreparedRecipient[] };
  /** Only validated owner archives may join relationships across registered sources. */
  modelScope?: string;
  currentIssuance?: boolean;
  historicalCommands?: HomeHistoricalCommand[];
  threadRoutes?: Record<string, HomeThreadRoute>;
  /**
   * A plain card's earlier revisions in the agent's output, oldest first (listFeedCardHistory).
   * An agent's replies arrive as new revisions, so these time each reply and link a reply-only
   * revision to the one it follows, including revisions that never loaded as entries.
   */
  earlierRevisions?: FeedCard[];
  /** Display only, on the newest live issuance; an empty array starts a new conversation. */
  earlierConversation?: ConversationLine[];
  /** Inline replies on the live issuance that first appeared on an earlier publication. */
  copiedInlineReplyKeys?: string[];
}

export interface HomeFeedSnapshot {
  entries: HomeFeedEntry[];
  settings: FeedOwnerSettings;
  focusedEntry?: HomeFeedEntry;
  historicalEntries?: HomeFeedEntry[];
  /** A recent-first snapshot is visible while older pages are loading. */
  historyPending?: boolean;
  relatedEntries?: HomeFeedEntry[];
  connectionError?: string;
  sitrep?: SitrepOwnerData;
}

/** What happened to an answer held in the page-close outbox when Home came back. */
export interface HeldAnswerOutcome {
  sourceId: string;
  cardId: string;
  /** Absent or "answer": an answer outcome shown on the card; "rating": a replayed card rating that refreshes the feed silently. */
  kind?: "answer" | "rating";
  /**
   * "sent": sent now, with its original responseId. Not sent: "replaced", a newer revision changed
   * the request; "closed", the agent closed, ended or expired it; "refused", the feed rejected it;
   * "disconnected", its agent is no longer connected (no card is left to show it on).
   * "held": not sent yet: the node could not be reached, the answer stays held and goes at the next launch.
   * (An answer the owner already replaced with a newer one is cleared without an outcome.)
   */
  outcome: "sent" | "replaced" | "closed" | "refused" | "disconnected" | "held";
  /** The chosen option's label on the answered revision; absent for an answer in words. */
  choiceLabel?: string;
  /** The words the owner wrote, for an answer in words: what "Not sent" shows so they can say it again. */
  text?: string;
  /** Agent name for a disconnected notice or a replayed final approval confirmation. */
  agent?: string;
  /** "replaced": the answered revision, which stays on screen with the refusal until the owner moves on. */
  answered?: HomeFeedEntry;
}

export interface HomeFeedSaveOptions {
  /**
   * Hold the answer (or owner action) in the page-close outbox first, synchronously, until the write
   * is confirmed or refused: a page that closes before it lands sends it at the next launch.
   */
  hold?: boolean;
}

export interface HomeFeedRatingOptions extends HomeFeedSaveOptions {
  responseId?: string;
  createdAt?: string;
}

/** Owner-session persistence boundary; notifications invalidate durable reads. */
export interface HomeFeedLoadOptions {
  /** The Feed shows this snapshot and reloads on `subscribe`: live-update catch-up compares against it. */
  feed?: boolean;
}

export interface HomeFeedSource {
  load(focused?: HomeFeedEntry, options?: HomeFeedLoadOptions): Promise<HomeFeedSnapshot>;
  /** The session's last network snapshot, available synchronously on tab return. */
  currentSnapshot?: () => HomeFeedSnapshot | null;
  /** The validated `feed_agents` sources from the latest live registry read, or null before the first read. */
  registeredSources?: () => readonly FeedSource[] | null;
  /** Load the server snapshot before the initial local cache read, so a prior miss cannot mask a new answer. */
  cached?: () => Promise<HomeFeedSnapshot | null>;
  saveResponse(entry: HomeFeedEntry, response: NewFeedResponse, payload?: FeedResponsePayload, options?: HomeFeedSaveOptions): Promise<FeedResponse>;
  holdsAnswer?(entry: HomeFeedEntry, responseId: string): boolean;
  /**
   * Tells the card's agent about an owner action (Drop, Acknowledge, Ask me later) on this exact card identity:
   * a `message` with the agreed header and private payload (see ownerActions.ts).
   */
  sendOwnerAction?(entry: HomeFeedEntry, action: OwnerAction, options?: HomeFeedSaveOptions): Promise<FeedResponse>;
  /** Sends an owner card quality rating (`feed.rating` v1) bound to this exact card identity. */
  sendCardRating?(entry: HomeFeedEntry, rating: FeedCardRatingPayloadData, options?: HomeFeedRatingOptions): Promise<FeedResponse>;
  /**
   * Hands back every answer not sent at a launch whose owner has not yet seen it (kept across launches until
   * dismissUnsentAnswer), beside this launch's own: "Not sent" never depends on the page that ran the flush.
   */
  flushHeldAnswers?(): Promise<HeldAnswerOutcome[]>;
  /** The owner has seen "Not sent" on this card, or answered it again: it is not shown again. */
  dismissUnsentAnswer?(sourceId: string, cardId: string): void;
  sendMessage?: (entry: HomeFeedEntry, message: HomeFeedMessageDraft, payload?: FeedResponsePayload) => Promise<FeedResponse>;
  /** The owner's rules from every agent's response database (feedRules.ts). */
  listRules?(): Promise<FeedRuleRecord[]>;
  /**
   * Answers this card by the owner's approved rule, when one may answer it on data read right now (ruleEnforcer.ts).
   * Undefined: the card waits for the owner. `leaveAlone` is true while the owner is dealing with the card.
   */
  answerByRule?(entry: HomeFeedEntry, leaveAlone: () => boolean): Promise<FeedResponse | undefined>;
  saveOwnerState?: (entry: HomeFeedEntry, event: HomeFeedOwnerEvent) => Promise<void>;
  saveHeldNote?: (entry: HomeFeedEntry, note: SitrepHeldNote) => Promise<void>;
  setGroupPriority?: (entry: HomeFeedEntry, group: string, on: boolean) => Promise<void>;
  markSeen(entry: HomeFeedEntry): Promise<void>;
  snooze(entry: HomeFeedEntry, until: string): Promise<void>;
  setDefaultSelector(selector: FeedSelector): Promise<void>;
  subscribe(onChange: () => void): () => void;
  /** Opens a new live-update stream now (the owner's Try again), even while the failed one waits for its retry. */
  reconnect?(): void;
  readBody?: (key: string, signal: AbortSignal) => Promise<string>;
}

export interface HomeFeedEntriesProps {
  realEntries: unknown;
  source: HomeFeedSource;
}
