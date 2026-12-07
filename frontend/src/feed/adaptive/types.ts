export const TIME_WINDOW_IDS = ["morning", "workday", "evening", "night"] as const;
export type TimeWindowId = (typeof TIME_WINDOW_IDS)[number];

export type TimeWindowMode = "open" | "quiet";

export interface TimeWindowDef {
  id: TimeWindowId;
  label: string;
  /** 24-hour local wall-clock time "HH:MM", e.g. "05:30". */
  start: string;
  /** 24-hour local wall-clock time "HH:MM", e.g. "11:30". Wraps past midnight when end < start. */
  end: string;
  /**
   * "quiet": only urgent overrides (P0/sev1) and cards explicitly matching this window or its rules appear;
   * untagged work/routine cards tuck into Later today. Default/omitted is "open".
   */
  mode?: TimeWindowMode;
}

export interface CardMatchRule {
  /** Matches `payload.display.topic` or any entry in `payload.display.tags`. */
  topics?: string[];
  /** Matches `entry.source.sourceId`. */
  sourceIds?: string[];
  /** Matches `card.kind` (e.g. "update", "decision", "page", "ask", "incident"). */
  kinds?: string[];
  /** Matches `payload.display.slot`. */
  slots?: string[];
}

export interface WindowSlotRule {
  id: string;
  label: string;
  match: CardMatchRule;
  /** Deterministic score adjustment (-100..+100) while this window is active. */
  boost: number;
  /** Optional cap on visible cards matching this rule in the active stream (overflow -> Later today). */
  maxVisible?: number;
  /** When true, cards matching this rule are tucked into Later today outside windows that list it. */
  hideOutsideWindow?: boolean;
  /** When true, cards matching this rule stay in the active stream during this window even after being seen. */
  keepWhenSeen?: boolean;
}

export type SeenBehavior = "hide_on_return" | "demote" | "keep";

export type CuratorMode = "private_agent" | "courier_peer";

export const FEED_AGENT_ROLES = ["tuner", "curator"] as const;
export type FeedAgentRole = (typeof FEED_AGENT_ROLES)[number];

/** Companion agent reference when Adaptive Feed roles are split across two agents. */
export interface FeedRoleAgentRef {
  mode: CuratorMode;
  peerHandle?: string;
  peerDid?: string;
  threadSubject?: string;
}

/**
 * Which agent holds the owner's conversational feed-tuning chats and curates adaptive cards.
 * - "private_agent": TinyCloud One's built-in Private Agent (Main / TrustBot).
 * - "courier_peer": An existing agent the owner already uses, connected via a dedicated Courier thread.
 */
export interface CuratorBinding {
  mode: CuratorMode;
  /** TinyCloud Feed Agent ID when connected directly via TinyCloud (e.g. "curator", "sugiyama"). */
  agentId?: string;
  /** Optional display label for the connected TinyCloud Feed Agent (e.g. "Sugiyama"). */
  agentLabel?: string;
  /** Courier peer handle when paired over Courier (e.g. "luo-ji", "holden"). */
  peerHandle?: string;
  /** Optional verified Courier peer DID. */
  peerDid?: string;
  /** Dedicated Courier thread subject for feed-tuning chats (default: "Feed Tuning & Curation"). */
  threadSubject?: string;
  /** Optional active Courier thread ID linked to feed tuning. */
  threadId?: string;
  /** Standing tuning prompt / job instructions given to the Curator agent. */
  curatorPrompt?: string;
  /**
   * Adaptive Feed roles assigned to this agent (defaults to both `["tuner", "curator"]`).
   * - "tuner": shapes ranking rules, time windows, and `feed_policy`.
   * - "curator": operates in private context to synthesize and publish daily cards.
   */
  roles?: FeedAgentRole[];
  /** Optional second agent handling the remaining role when `roles` is split. */
  companion?: FeedRoleAgentRef;
}

export const ADAPTIVE_BLOCK_TYPES = ["carousel", "timer", "metrics", "schedule", "excerpt", "digest"] as const;
export type AdaptiveBlockType = (typeof ADAPTIVE_BLOCK_TYPES)[number];

export interface CuratorRecipe {
  id: string;
  title: string;
  enabled: boolean;
  window: TimeWindowId | "anytime";
  cadence: "daily" | "morning" | "evening" | "on_event";
  /** TinyCloud / personal data sources this recipe draws from (e.g. "gene-keys", "health", "calendar"). */
  sources: string[];
  /** Plain-language synthesis instructions read by the Curator agent. */
  instructions: string;
  preferredBlocks: AdaptiveBlockType[];
}

export interface UrgentOverrideConfig {
  enabled: boolean;
  /** Highest priority level allowed to break through quiet windows (0 = P0 only). */
  maxPriority: number;
  /** Minimum urgency score (0..5) allowed to break through quiet windows (5 = highest only). */
  minUrgency: number;
  /** Whether open sev1 incidents break through quiet windows. */
  includeSev1: boolean;
}

export interface FeedPolicyV1 {
  version: 1;
  name: string;
  /** Optional IANA timezone (e.g. "Europe/Paris"); absent uses device local time. */
  timezone?: string;
  windows: TimeWindowDef[];
  windowRules: Record<TimeWindowId, WindowSlotRule[]>;
  urgentOverride: UrgentOverrideConfig;
  /** Per-source score adjustment (-50..+50), keyed by `sourceId`. */
  sourceWeights: Record<string, number>;
  /** Topics tucked out of the active stream unless urgent override triggers. */
  mutedTopics: string[];
  /** How cards marked seen on a prior visit behave (default: "hide_on_return" unless a rule sets keepWhenSeen). */
  seenBehavior?: SeenBehavior;
  /** Assigned live Curator agent (built-in Private Agent or existing agent paired over Courier). */
  curator?: CuratorBinding;
  /** Declarative synthesis jobs for the Curator agent. */
  recipes: CuratorRecipe[];
}

/** Optional agent-authored display hints inside `card.payload.display`. */
export interface CardDisplayMeta {
  windows?: TimeWindowId[];
  /** ISO 8601 timestamp: card stays in `scheduled` until this moment. */
  notBefore?: string;
  /** Canonical lowercase topic slug (e.g. "gene-keys", "health", "meetings", "overnight", "meditation"). */
  topic?: string;
  /** Up to 8 short lowercase tags. */
  tags?: string[];
  /** Optional slot hint matched against `WindowSlotRule.match.slots`. */
  slot?: string;
  /** Cards sharing a dedupeKey collapse so only the newest revision/card is shown in the active stream. */
  dedupeKey?: string;
}

/** Safe image attachment usable across Adaptive Card Blocks and Carousel slides. */
export interface AdaptiveImage {
  /** Safe `https://` image URL validated against secret leakage and `imageUrlVerdict`. */
  url: string;
  /** Accessible description of the image. */
  alt: string;
  /** Optional editorial caption or badge shown over/below the image. */
  caption?: string;
  /** Optional attribution line (e.g. "Study 22.2 · Kyoto"). */
  credit?: string;
  /** Object-fit mode ("cover" for photos, "contain" for diagrams/figures). */
  fit?: "cover" | "contain";
}

export interface ExcerptSpectrum {
  shadow: string;
  gift: string;
  siddhi: string;
}

export interface CarouselCoverSlide {
  kind: "cover";
  headline: string;
  subtitle?: string;
  heroStat?: string;
  heroStatLabel?: string;
  spectrum?: ExcerptSpectrum;
  image?: AdaptiveImage;
  footer?: string;
}

export interface CarouselFigureSlide {
  kind: "figure";
  image: AdaptiveImage;
  caption: string;
  source?: string;
  badge?: string;
}

export interface CarouselPointItem {
  heading: string;
  body: string;
}

export interface CarouselPointsSlide {
  kind: "points";
  kicker?: string;
  title: string;
  items: CarouselPointItem[];
}

export interface CarouselQuoteSlide {
  kind: "quote";
  quote: string;
  note?: string;
  footer?: string;
  chatPrompt?: string;
}

export type CarouselSlide =
  | CarouselCoverSlide
  | CarouselFigureSlide
  | CarouselPointsSlide
  | CarouselQuoteSlide;

/** Swipeable InstaXiv-style 1/N visual deck right inside a feed card. */
export interface CarouselBlock {
  type: "carousel";
  /** Topic pill in the carousel top bar (e.g. "Gene Keys · Key 22"). */
  topic: string;
  /** Optional reading time label (e.g. "2 min"). */
  readTime?: string;
  /** Aspect ratio of the slide viewport ("4:5" portrait story default, or "1:1" / "16:9"). */
  aspect?: "4:5" | "1:1" | "16:9";
  /** 2..12 ordered slides. */
  slides: CarouselSlide[];
}

export interface TimerBlock {
  type: "timer";
  id: string;
  label: string;
  /** Countdown length in seconds (15..7200). */
  durationSec: number;
  presetsSec?: number[];
  style?: "meditation" | "focus" | "breath";
  chime?: boolean;
  /**
   * When true (default), finishing the timer offers a quiet one-tap "Log session" button that
   * writes a `feed.block_event` response back to the card's agent. Never auto-logs.
   */
  logCompletion?: boolean;
  /** Optional calm twilight / atmospheric header photograph above the timer. */
  image?: AdaptiveImage;
}

export interface MetricItem {
  label: string;
  value: string;
  delta?: string;
  tone?: "good" | "warn" | "neutral";
  sparkline?: number[];
}

export interface MetricsBlock {
  type: "metrics";
  title?: string;
  /** Optional concise narrative summary above the metrics grid. */
  summary?: string;
  /** Optional editorial header banner image with optional badge caption. */
  image?: AdaptiveImage;
  items: MetricItem[];
}

export interface ScheduleItem {
  /** ISO 8601 timestamp or local "HH:MM". */
  start: string;
  end?: string;
  title: string;
  meta?: string;
  joinUrl?: string;
  status?: "past" | "now" | "next" | "upcoming";
}

export interface ScheduleBlock {
  type: "schedule";
  title?: string;
  items: ScheduleItem[];
}

export interface ExcerptBlock {
  type: "excerpt";
  source: string;
  spectrum?: ExcerptSpectrum;
  heading: string;
  quote: string;
  relevance?: string;
  expandableBody?: string;
  chatPrompt?: string;
  /** Optional editorial photograph/illustration replacing the fallback pebble art well. */
  image?: AdaptiveImage;
}

export interface DigestItem {
  agent: string;
  summary: string;
  status?: "ok" | "needs_you" | "warn";
  detail?: string;
  cardRef?: { sourceId: string; cardId: string };
}

export interface DigestBlock {
  type: "digest";
  title?: string;
  image?: AdaptiveImage;
  items: DigestItem[];
}

export type AdaptiveBlock =
  | CarouselBlock
  | TimerBlock
  | MetricsBlock
  | ScheduleBlock
  | ExcerptBlock
  | DigestBlock;

export interface AdaptiveCardInput<T = unknown> {
  key: string;
  sourceId: string;
  kind: string;
  createdAt: string;
  urgency: number;
  priority?: number;
  severity?: "sev1" | "sev2" | "sev3";
  needsResponse: boolean;
  seen: boolean;
  /** True when the card crossed the seen threshold during this open session (stays in place until next visit). */
  seenThisSession?: boolean;
  display?: CardDisplayMeta;
  item: T;
}

/** Optional algorithm proposal attached by a Feed Tuner agent (`payload.policyProposal`). */
export interface PolicyProposalPayload {
  policy: FeedPolicyV1;
  promptText?: string;
  summary?: string;
}

/** Live readiness beacon written by an onboarded Feed Agent in TinyCloud. */
export interface FeedOperatorStatus {
  agentId: string;
  ready: boolean;
  label?: string;
  peerHandle?: string;
  roles?: FeedAgentRole[];
  note?: string;
  /** Optional Courier start pair code (raw URL/code or base64-encoded) for automatic zero-copy-paste pairing via TinyCloud. */
  pairArtifact?: string;
  /** Optional Courier final pair code (raw or base64-encoded) completing a 2-step handshake via TinyCloud. */
  finalArtifact?: string;
  updatedAt: string;
}

/** TinyCloud KV record used to complete the 2-step Courier pairing handshake automatically without manual copy-paste. */
export interface CourierHandshakeRecord {
  phase: "accept" | "final" | "paired";
  handle: string;
  acceptArtifact?: string;
  finalArtifact?: string;
  pendingExpiresAt?: number;
  updatedAt: string;
}

/** User's ideal-feed brief captured via text or speech during onboarding and persisted in TinyCloud. */
export interface FeedOnboardingBrief {
  id: string;
  text: string;
  inputMode: "text" | "voice" | "mixed";
  targetMode: CuratorMode;
  roles: FeedAgentRole[];
  peerHandle?: string;
  createdAt: string;
}

export interface RankedAdaptiveItem<T = unknown> {
  key: string;
  item: T;
  score: number;
  urgent: boolean;
  reason: string;
  slotId?: string;
  /** True when the card explicitly belongs to the active window (matched a window rule or declared `display.windows`). */
  curated?: boolean;
  /** True when the matched window rule or policy keeps this card visible even after being seen. */
  keptByAlgo?: boolean;
}

export interface RankedFeedResult<T = unknown> {
  activeWindow: TimeWindowDef;
  active: RankedAdaptiveItem<T>[];
  laterToday: RankedAdaptiveItem<T>[];
  seenEarlier: RankedAdaptiveItem<T>[];
  scheduled: RankedAdaptiveItem<T>[];
}
