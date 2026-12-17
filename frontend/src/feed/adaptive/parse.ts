import { findSecrets } from "@tinyboilerplate/core/feed/sitrep";
import { imageUrlVerdict } from "@/lib/imageUrlFilter";
import { safeUrl } from "../feedData";
import { compileCardDsl } from "./dsl";
import {
  ADAPTIVE_BLOCK_TYPES,
  FEED_AGENT_ROLES,
  TIME_WINDOW_IDS,
  type AdaptiveBlock,
  type AdaptiveBlockType,
  type AdaptiveImage,
  type CardDisplayMeta,
  type CardMatchRule,
  type CarouselBlock,
  type CarouselPointItem,
  type CarouselSlide,
  type CuratorBinding,
  type CuratorMode,
  type CuratorRecipe,
  type DigestBlock,
  type DigestItem,
  type ExcerptBlock,
  type ExcerptSpectrum,
  type FeedAgentRole,
  type FeedPolicyV1,
  type FeedRoleAgentRef,
  type MetricItem,
  type MetricsBlock,
  type PolicyProposalPayload,
  type ScheduleBlock,
  type ScheduleItem,
  type SeenBehavior,
  type TimeWindowDef,
  type TimeWindowId,
  type TimeWindowMode,
  type TimerBlock,
  type UrgentOverrideConfig,
  type WindowSlotRule,
} from "./types";

export const MAX_ADAPTIVE_BLOCKS = 6;
export const MAX_ADAPTIVE_BLOCKS_BYTES = 48_000;
export const MAX_CAROUSEL_SLIDES = 12;
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const SLUG_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/;
const TIMER_STYLES = new Set(["meditation", "focus", "breath"]);
const METRIC_TONES = new Set(["good", "warn", "neutral"]);
const SCHEDULE_STATUSES = new Set(["past", "now", "next", "upcoming"]);
const DIGEST_STATUSES = new Set(["ok", "needs_you", "warn"]);
const CADENCES = new Set(["daily", "morning", "evening", "on_event"]);
const CAROUSEL_ASPECTS = new Set(["4:5", "1:1", "16:9"]);
const IMAGE_FITS = new Set(["cover", "contain"]);
const SEEN_BEHAVIORS = new Set<SeenBehavior>(["hide_on_return", "demote", "keep"]);

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => v !== null && typeof v === "object" && !Array.isArray(v);
const nonEmpty = (v: unknown, max: number): string | undefined => {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  return trimmed.length > 0 && trimmed.length <= max ? trimmed : undefined;
};
const clampInt = (v: unknown, min: number, max: number): number | undefined => {
  if (typeof v !== "number" || !Number.isFinite(v)) return undefined;
  return Math.max(min, Math.min(max, Math.round(v)));
};
const isTimeWindowId = (v: unknown): v is TimeWindowId =>
  typeof v === "string" && (TIME_WINDOW_IDS as readonly string[]).includes(v);
const isBlockType = (v: unknown): v is AdaptiveBlockType =>
  typeof v === "string" && (ADAPTIVE_BLOCK_TYPES as readonly string[]).includes(v);
const validIso = (v: unknown): string | undefined => {
  if (typeof v !== "string" || !v.trim()) return undefined;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? v : undefined;
};
const cleanUrl = (v: unknown): string | undefined =>
  safeUrl(v) && findSecrets(v).length === 0 ? v : undefined;

/**
 * Validates an image URL for Adaptive Card Blocks:
 * must be a safe `https://` URL (or local `/...` harness asset), carry no secrets,
 * and not be blocked by TinyCloud One's `imageUrlVerdict` privacy filter.
 */
export function cleanImageUrl(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  if (!trimmed || trimmed.length > 2048) return undefined;
  if (findSecrets(trimmed).length > 0) return undefined;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed;
  if (!safeUrl(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return undefined;
  } catch {
    return undefined;
  }
  const verdict = imageUrlVerdict(trimmed);
  if (verdict.kind === "block") return undefined;
  return trimmed;
}

export function parseAdaptiveImage(raw: unknown): AdaptiveImage | undefined {
  if (typeof raw === "string") {
    const url = cleanImageUrl(raw);
    return url ? { url, alt: "" } : undefined;
  }
  if (!isRec(raw)) return undefined;
  const url = cleanImageUrl(raw.url ?? raw.src);
  if (!url) return undefined;
  const alt = typeof raw.alt === "string" ? raw.alt.trim().slice(0, 300) : "";
  const caption = nonEmpty(raw.caption, 180);
  const credit = nonEmpty(raw.credit, 120);
  const fit = typeof raw.fit === "string" && IMAGE_FITS.has(raw.fit)
    ? (raw.fit as AdaptiveImage["fit"])
    : undefined;
  return {
    url,
    alt,
    ...(caption ? { caption } : {}),
    ...(credit ? { credit } : {}),
    ...(fit ? { fit } : {}),
  };
}

function parseSpectrum(raw: unknown): ExcerptSpectrum | undefined {
  if (!isRec(raw)) return undefined;
  const shadow = nonEmpty(raw.shadow, 40);
  const gift = nonEmpty(raw.gift, 40);
  const siddhi = nonEmpty(raw.siddhi, 40);
  return shadow && gift && siddhi ? { shadow, gift, siddhi } : undefined;
}

const slugList = (v: unknown, maxItems: number): string[] | undefined => {
  if (!Array.isArray(v)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of v) {
    if (typeof raw !== "string") continue;
    const s = raw.trim().toLowerCase();
    if (!s || !SLUG_RE.test(s) || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= maxItems) break;
  }
  return out.length ? out : undefined;
};

export const DEFAULT_FEED_WINDOWS: readonly TimeWindowDef[] = [
  { id: "morning", label: "Morning", start: "05:30", end: "11:30" },
  { id: "workday", label: "Workday", start: "11:30", end: "17:30" },
  { id: "evening", label: "Evening", start: "17:30", end: "23:30" },
  { id: "night", label: "Night", start: "23:30", end: "05:30" },
];

/** Default P0-only quiet-window override: only P0 / sev1 / urgency-5 cards break into quiet windows. */
export const DEFAULT_URGENT_OVERRIDE: UrgentOverrideConfig = {
  enabled: true,
  maxPriority: 0,
  minUrgency: 5,
  includeSev1: true,
};

export function createDefaultFeedPolicy(name = "My Feed"): FeedPolicyV1 {
  return {
    version: 1,
    name,
    windows: DEFAULT_FEED_WINDOWS.map((w) => ({ ...w })),
    windowRules: { morning: [], workday: [], evening: [], night: [] },
    urgentOverride: { ...DEFAULT_URGENT_OVERRIDE },
    sourceWeights: {},
    mutedTopics: [],
    seenBehavior: "hide_on_return",
    recipes: [],
  };
}

function parseMatchRule(raw: unknown): CardMatchRule | null {
  if (!isRec(raw)) return null;
  const topics = slugList(raw.topics, 16);
  const sourceIds = slugList(raw.sourceIds, 16);
  const kinds = slugList(raw.kinds, 16);
  const slots = slugList(raw.slots, 16);
  if (!topics && !sourceIds && !kinds && !slots) return null;
  return {
    ...(topics ? { topics } : {}),
    ...(sourceIds ? { sourceIds } : {}),
    ...(kinds ? { kinds } : {}),
    ...(slots ? { slots } : {}),
  };
}

function parseWindowSlotRule(raw: unknown): WindowSlotRule | null {
  if (!isRec(raw)) return null;
  const id = nonEmpty(raw.id, 64);
  const label = nonEmpty(raw.label, 80);
  const match = parseMatchRule(raw.match);
  const boost = clampInt(raw.boost, -100, 100);
  if (!id || !label || !match || boost === undefined) return null;
  const maxVisible = clampInt(raw.maxVisible, 1, 50);
  return {
    id,
    label,
    match,
    boost,
    ...(maxVisible !== undefined ? { maxVisible } : {}),
    ...(raw.hideOutsideWindow === true ? { hideOutsideWindow: true } : {}),
    ...(raw.keepWhenSeen === true ? { keepWhenSeen: true } : {}),
  };
}

function parseRecipe(raw: unknown): CuratorRecipe | null {
  if (!isRec(raw)) return null;
  const id = nonEmpty(raw.id, 64);
  const title = nonEmpty(raw.title, 100);
  const instructions = nonEmpty(raw.instructions, 2000);
  if (!id || !title || !instructions) return null;
  const win = raw.window === "anytime" || isTimeWindowId(raw.window) ? raw.window : "anytime";
  const cadence = typeof raw.cadence === "string" && CADENCES.has(raw.cadence)
    ? (raw.cadence as CuratorRecipe["cadence"])
    : "daily";
  const sources = slugList(raw.sources, 16) ?? [];
  const preferredBlocks = Array.isArray(raw.preferredBlocks)
    ? raw.preferredBlocks.filter(isBlockType).slice(0, 6)
    : [];
  return {
    id,
    title,
    enabled: raw.enabled !== false,
    window: win,
    cadence,
    sources,
    instructions,
    preferredBlocks,
  };
}

const PEER_HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const THREAD_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

function parseFeedAgentRoles(raw: unknown): FeedAgentRole[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const set = new Set<FeedAgentRole>();
  for (const item of raw) {
    if (typeof item === "string" && (FEED_AGENT_ROLES as readonly string[]).includes(item)) {
      set.add(item as FeedAgentRole);
    }
  }
  const ordered = FEED_AGENT_ROLES.filter((role) => set.has(role));
  return ordered.length > 0 ? ordered : undefined;
}

function parseRoleAgentRef(raw: unknown): FeedRoleAgentRef | undefined {
  if (!isRec(raw)) return undefined;
  const mode: CuratorMode | undefined =
    raw.mode === "private_agent" || raw.mode === "courier_peer" ? raw.mode : undefined;
  if (!mode) return undefined;
  const rawHandle = typeof raw.peerHandle === "string" ? raw.peerHandle.trim() : "";
  const peerHandle = rawHandle && PEER_HANDLE_RE.test(rawHandle) ? rawHandle : undefined;
  if (mode === "courier_peer" && !peerHandle) return undefined;
  const peerDid = nonEmpty(raw.peerDid, 180);
  const threadSubject = nonEmpty(raw.threadSubject, 120);
  return {
    mode,
    ...(peerHandle ? { peerHandle } : {}),
    ...(peerDid ? { peerDid } : {}),
    ...(threadSubject ? { threadSubject } : {}),
  };
}

export function parseCuratorBinding(raw: unknown): CuratorBinding | undefined {
  if (!isRec(raw)) return undefined;
  const mode: CuratorMode | undefined =
    raw.mode === "private_agent" || raw.mode === "courier_peer" ? raw.mode : undefined;
  if (!mode) return undefined;
  const rawHandle = typeof raw.peerHandle === "string" ? raw.peerHandle.trim() : "";
  if (rawHandle && !PEER_HANDLE_RE.test(rawHandle)) return undefined;
  const peerHandle = rawHandle || undefined;
  const rawAgentId = typeof raw.agentId === "string" ? raw.agentId.trim().toLowerCase() : "";
  const agentId = rawAgentId && SLUG_RE.test(rawAgentId) ? rawAgentId : undefined;
  const agentLabel = nonEmpty(raw.agentLabel, 80);
  if (mode === "courier_peer" && !peerHandle && !agentId) return undefined;
  const peerDid = nonEmpty(raw.peerDid, 180);
  const threadSubject = nonEmpty(raw.threadSubject, 120);
  const rawThreadId = typeof raw.threadId === "string" ? raw.threadId.trim() : "";
  const threadId = rawThreadId && THREAD_ID_RE.test(rawThreadId) ? rawThreadId : undefined;
  const curatorPrompt = nonEmpty(raw.curatorPrompt, 2000);
  const roles = parseFeedAgentRoles(raw.roles);
  const companion = roles && roles.length === 1 ? parseRoleAgentRef(raw.companion) : undefined;
  return {
    mode,
    ...(agentId ? { agentId } : {}),
    ...(agentLabel ? { agentLabel } : {}),
    ...(peerHandle ? { peerHandle } : {}),
    ...(peerDid ? { peerDid } : {}),
    ...(threadSubject ? { threadSubject } : {}),
    ...(threadId ? { threadId } : {}),
    ...(curatorPrompt ? { curatorPrompt } : {}),
    ...(roles ? { roles } : {}),
    ...(companion ? { companion } : {}),
  };
}

export const MAX_WINDOW_RULES = 24;

/** Validates an untrusted object or JSON string into a `FeedPolicyV1`, returning `null` if invalid. */
export function parseFeedPolicy(input: unknown): FeedPolicyV1 | null {
  let raw = input;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!isRec(raw) || raw.version !== 1) return null;
  const name = nonEmpty(raw.name, 80);
  if (!name) return null;

  const timezone = nonEmpty(raw.timezone, 64);
  const windows: TimeWindowDef[] = [];
  const seenWin = new Set<TimeWindowId>();
  if (Array.isArray(raw.windows)) {
    for (const w of raw.windows) {
      if (!isRec(w) || !isTimeWindowId(w.id) || seenWin.has(w.id)) continue;
      const label = nonEmpty(w.label, 40);
      const start = typeof w.start === "string" && HHMM_RE.test(w.start) ? w.start : undefined;
      const end = typeof w.end === "string" && HHMM_RE.test(w.end) ? w.end : undefined;
      if (!label || !start || !end) continue;
      const mode: TimeWindowMode | undefined =
        w.mode === "quiet" || w.mode === "open" ? w.mode : undefined;
      seenWin.add(w.id);
      windows.push({ id: w.id, label, start, end, ...(mode ? { mode } : {}) });
    }
  }
  for (const fallback of DEFAULT_FEED_WINDOWS) {
    if (!seenWin.has(fallback.id)) windows.push({ ...fallback });
  }

  const windowRules: Record<TimeWindowId, WindowSlotRule[]> = {
    morning: [],
    workday: [],
    evening: [],
    night: [],
  };
  if (isRec(raw.windowRules)) {
    for (const id of TIME_WINDOW_IDS) {
      const list = raw.windowRules[id];
      if (!Array.isArray(list)) continue;
      for (const item of list.slice(0, MAX_WINDOW_RULES)) {
        const parsed = parseWindowSlotRule(item);
        if (parsed) windowRules[id].push(parsed);
      }
    }
  }

  const uo = isRec(raw.urgentOverride) ? raw.urgentOverride : {};
  const urgentOverride: UrgentOverrideConfig = {
    enabled: uo.enabled !== false,
    maxPriority: clampInt(uo.maxPriority, 0, 5) ?? DEFAULT_URGENT_OVERRIDE.maxPriority,
    minUrgency: clampInt(uo.minUrgency, 0, 5) ?? DEFAULT_URGENT_OVERRIDE.minUrgency,
    includeSev1: uo.includeSev1 !== false,
  };

  const sourceWeights: Record<string, number> = {};
  if (isRec(raw.sourceWeights)) {
    let count = 0;
    for (const [k, v] of Object.entries(raw.sourceWeights)) {
      if (count >= 64) break;
      const key = k.trim().toLowerCase();
      const weight = clampInt(v, -50, 50);
      if (key && SLUG_RE.test(key) && weight !== undefined) {
        sourceWeights[key] = weight;
        count++;
      }
    }
  }

  const mutedTopics = slugList(raw.mutedTopics, 32) ?? [];
  const seenBehavior: SeenBehavior = typeof raw.seenBehavior === "string" && SEEN_BEHAVIORS.has(raw.seenBehavior as SeenBehavior)
    ? (raw.seenBehavior as SeenBehavior)
    : "hide_on_return";
  const curator = parseCuratorBinding(raw.curator);
  const recipes: CuratorRecipe[] = [];
  if (Array.isArray(raw.recipes)) {
    for (const item of raw.recipes.slice(0, 24)) {
      const parsed = parseRecipe(item);
      if (parsed) recipes.push(parsed);
    }
  }

  return {
    version: 1,
    name,
    ...(timezone ? { timezone } : {}),
    windows,
    windowRules,
    urgentOverride,
    sourceWeights,
    mutedTopics,
    seenBehavior,
    ...(curator ? { curator } : {}),
    recipes,
  };
}

function parseDisplayRecord(d: Rec): CardDisplayMeta | undefined {
  const windows = Array.isArray(d.windows)
    ? [...new Set(d.windows.filter(isTimeWindowId))]
    : undefined;
  const notBefore = validIso(d.notBefore);
  const topicRaw = typeof d.topic === "string" ? d.topic.trim().toLowerCase() : undefined;
  const topic = topicRaw && SLUG_RE.test(topicRaw) ? topicRaw : undefined;
  const tags = slugList(d.tags, 8);
  const slotRaw = typeof d.slot === "string" ? d.slot.trim().toLowerCase() : undefined;
  const slot = slotRaw && SLUG_RE.test(slotRaw) ? slotRaw : undefined;
  const dedupeKey = nonEmpty(d.dedupeKey, 120);

  if (!windows?.length && !notBefore && !topic && !tags && !slot && !dedupeKey) return undefined;
  return {
    ...(windows?.length ? { windows } : {}),
    ...(notBefore ? { notBefore } : {}),
    ...(topic ? { topic } : {}),
    ...(tags ? { tags } : {}),
    ...(slot ? { slot } : {}),
    ...(dedupeKey ? { dedupeKey } : {}),
  };
}

const cardDisplayCache = new WeakMap<object, CardDisplayMeta | undefined>();
const adaptiveBlocksCache = new WeakMap<object, AdaptiveBlock[]>();
const policyProposalCache = new WeakMap<object, PolicyProposalPayload | null>();
const EMPTY_BLOCKS: AdaptiveBlock[] = [];

/** Extracts validated `payload.display` hints (falling back to `@window`/`@topic` headers in `payload.dsl`). */
export function parseCardDisplay(payload: unknown): CardDisplayMeta | undefined {
  if (!isRec(payload)) return undefined;
  if (cardDisplayCache.has(payload)) return cardDisplayCache.get(payload);
  let result: CardDisplayMeta | undefined;
  if (isRec(payload.display)) {
    result = parseDisplayRecord(payload.display);
  } else if (typeof payload.dsl === "string" && payload.dsl.trim()) {
    const compiled = compileCardDsl(payload.dsl);
    if (compiled.display) result = parseDisplayRecord(compiled.display as unknown as Rec);
  }
  cardDisplayCache.set(payload, result);
  return result;
}

function parseCarouselSlide(raw: unknown): CarouselSlide | null {
  if (!isRec(raw) || typeof raw.kind !== "string") return null;
  switch (raw.kind) {
    case "cover": {
      const headline = nonEmpty(raw.headline, 180);
      if (!headline) return null;
      const subtitle = nonEmpty(raw.subtitle, 140);
      const heroStat = nonEmpty(raw.heroStat, 32);
      const heroStatLabel = nonEmpty(raw.heroStatLabel, 80);
      const spectrum = parseSpectrum(raw.spectrum);
      const image = parseAdaptiveImage(raw.image);
      const footer = nonEmpty(raw.footer, 100);
      return {
        kind: "cover",
        headline,
        ...(subtitle ? { subtitle } : {}),
        ...(heroStat ? { heroStat } : {}),
        ...(heroStatLabel ? { heroStatLabel } : {}),
        ...(spectrum ? { spectrum } : {}),
        ...(image ? { image } : {}),
        ...(footer ? { footer } : {}),
      };
    }
    case "figure": {
      const image = parseAdaptiveImage(raw.image);
      const caption = nonEmpty(raw.caption, 220);
      if (!image || !caption) return null;
      const source = nonEmpty(raw.source, 140);
      const badge = nonEmpty(raw.badge, 48);
      return {
        kind: "figure",
        image,
        caption,
        ...(source ? { source } : {}),
        ...(badge ? { badge } : {}),
      };
    }
    case "points": {
      const title = nonEmpty(raw.title, 140);
      if (!title || !Array.isArray(raw.items)) return null;
      const items: CarouselPointItem[] = [];
      for (const entry of raw.items.slice(0, 5)) {
        if (!isRec(entry)) continue;
        const heading = nonEmpty(entry.heading, 100);
        const body = nonEmpty(entry.body, 260);
        if (!heading || !body) continue;
        items.push({ heading, body });
      }
      if (!items.length) return null;
      const kicker = nonEmpty(raw.kicker, 80);
      return {
        kind: "points",
        ...(kicker ? { kicker } : {}),
        title,
        items,
      };
    }
    case "quote": {
      const quote = nonEmpty(raw.quote, 600);
      if (!quote) return null;
      const note = nonEmpty(raw.note, 360);
      const footer = nonEmpty(raw.footer, 100);
      const chatPrompt = nonEmpty(raw.chatPrompt, 300);
      return {
        kind: "quote",
        quote,
        ...(note ? { note } : {}),
        ...(footer ? { footer } : {}),
        ...(chatPrompt ? { chatPrompt } : {}),
      };
    }
    default:
      return null;
  }
}

function parseCarouselBlock(raw: Rec): CarouselBlock | null {
  const topic = nonEmpty(raw.topic, 80);
  if (!topic || !Array.isArray(raw.slides)) return null;
  const slides: CarouselSlide[] = [];
  for (const entry of raw.slides.slice(0, MAX_CAROUSEL_SLIDES)) {
    const parsed = parseCarouselSlide(entry);
    if (parsed) slides.push(parsed);
  }
  if (slides.length < 2) return null;
  const readTime = nonEmpty(raw.readTime, 32);
  const aspect = typeof raw.aspect === "string" && CAROUSEL_ASPECTS.has(raw.aspect)
    ? (raw.aspect as CarouselBlock["aspect"])
    : undefined;
  return {
    type: "carousel",
    topic,
    ...(readTime ? { readTime } : {}),
    ...(aspect ? { aspect } : {}),
    slides,
  };
}

function parseTimerBlock(raw: Rec): TimerBlock | null {
  const id = nonEmpty(raw.id, 64);
  const label = nonEmpty(raw.label, 80);
  const durationSec = clampInt(raw.durationSec, 15, 7200);
  if (!id || !label || durationSec === undefined) return null;
  const presetsSec = Array.isArray(raw.presetsSec)
    ? [...new Set(raw.presetsSec.map((n) => clampInt(n, 15, 7200)).filter((n): n is number => n !== undefined))].slice(0, 5)
    : undefined;
  const style = typeof raw.style === "string" && TIMER_STYLES.has(raw.style)
    ? (raw.style as TimerBlock["style"])
    : undefined;
  const image = parseAdaptiveImage(raw.image);
  return {
    type: "timer",
    id,
    label,
    durationSec,
    ...(presetsSec?.length ? { presetsSec } : {}),
    ...(style ? { style } : {}),
    chime: raw.chime !== false,
    logCompletion: raw.logCompletion !== false,
    ...(image ? { image } : {}),
  };
}

function parseMetricsBlock(raw: Rec): MetricsBlock | null {
  if (!Array.isArray(raw.items)) return null;
  const items: MetricItem[] = [];
  for (const entry of raw.items.slice(0, 6)) {
    if (!isRec(entry)) continue;
    const label = nonEmpty(entry.label, 40);
    const value = nonEmpty(entry.value, 32);
    if (!label || !value) continue;
    const delta = nonEmpty(entry.delta, 40);
    const tone = typeof entry.tone === "string" && METRIC_TONES.has(entry.tone)
      ? (entry.tone as MetricItem["tone"])
      : undefined;
    const sparkline = Array.isArray(entry.sparkline)
      ? entry.sparkline.filter((n): n is number => typeof n === "number" && Number.isFinite(n)).slice(0, 14)
      : undefined;
    items.push({
      label,
      value,
      ...(delta ? { delta } : {}),
      ...(tone ? { tone } : {}),
      ...(sparkline && sparkline.length >= 3 ? { sparkline } : {}),
    });
  }
  if (!items.length) return null;
  const title = nonEmpty(raw.title, 80);
  const summary = nonEmpty(raw.summary, 360);
  const image = parseAdaptiveImage(raw.image);
  return {
    type: "metrics",
    ...(title ? { title } : {}),
    ...(summary ? { summary } : {}),
    ...(image ? { image } : {}),
    items,
  };
}

function parseScheduleBlock(raw: Rec): ScheduleBlock | null {
  if (!Array.isArray(raw.items)) return null;
  const items: ScheduleItem[] = [];
  for (const entry of raw.items.slice(0, 12)) {
    if (!isRec(entry)) continue;
    const startRaw = nonEmpty(entry.start, 40);
    const start = startRaw && (HHMM_RE.test(startRaw) || validIso(startRaw)) ? startRaw : undefined;
    const title = nonEmpty(entry.title, 120);
    if (!start || !title) continue;
    const endRaw = nonEmpty(entry.end, 40);
    const end = endRaw && (HHMM_RE.test(endRaw) || validIso(endRaw)) ? endRaw : undefined;
    const meta = nonEmpty(entry.meta, 140);
    const joinUrl = cleanUrl(entry.joinUrl);
    const status = typeof entry.status === "string" && SCHEDULE_STATUSES.has(entry.status)
      ? (entry.status as ScheduleItem["status"])
      : undefined;
    items.push({
      start,
      ...(end ? { end } : {}),
      title,
      ...(meta ? { meta } : {}),
      ...(joinUrl ? { joinUrl } : {}),
      ...(status ? { status } : {}),
    });
  }
  if (!items.length) return null;
  const title = nonEmpty(raw.title, 80);
  return { type: "schedule", ...(title ? { title } : {}), items };
}

function parseExcerptBlock(raw: Rec): ExcerptBlock | null {
  const source = nonEmpty(raw.source, 100);
  const heading = nonEmpty(raw.heading, 140);
  const quote = nonEmpty(raw.quote, 1200);
  if (!source || !heading || !quote) return null;
  const spectrum = parseSpectrum(raw.spectrum);
  const relevance = nonEmpty(raw.relevance, 500);
  const expandableBody = nonEmpty(raw.expandableBody, 6000);
  const chatPrompt = nonEmpty(raw.chatPrompt, 300);
  const image = parseAdaptiveImage(raw.image);
  return {
    type: "excerpt",
    source,
    ...(spectrum ? { spectrum } : {}),
    heading,
    quote,
    ...(relevance ? { relevance } : {}),
    ...(expandableBody ? { expandableBody } : {}),
    ...(chatPrompt ? { chatPrompt } : {}),
    ...(image ? { image } : {}),
  };
}

function parseDigestBlock(raw: Rec): DigestBlock | null {
  if (!Array.isArray(raw.items)) return null;
  const items: DigestItem[] = [];
  for (const entry of raw.items.slice(0, 10)) {
    if (!isRec(entry)) continue;
    const agent = nonEmpty(entry.agent, 60);
    const summary = nonEmpty(entry.summary, 280);
    if (!agent || !summary) continue;
    const status = typeof entry.status === "string" && DIGEST_STATUSES.has(entry.status)
      ? (entry.status as DigestItem["status"])
      : undefined;
    const detail = nonEmpty(entry.detail, 1000);
    let cardRef: DigestItem["cardRef"];
    if (isRec(entry.cardRef)) {
      const sourceId = nonEmpty(entry.cardRef.sourceId, 64);
      const cardId = nonEmpty(entry.cardRef.cardId, 120);
      if (sourceId && cardId) cardRef = { sourceId, cardId };
    }
    items.push({
      agent,
      summary,
      ...(status ? { status } : {}),
      ...(detail ? { detail } : {}),
      ...(cardRef ? { cardRef } : {}),
    });
  }
  if (!items.length) return null;
  const title = nonEmpty(raw.title, 80);
  const image = parseAdaptiveImage(raw.image);
  return {
    type: "digest",
    ...(title ? { title } : {}),
    ...(image ? { image } : {}),
    items,
  };
}

function parseBlockArray(rawBlocks: unknown[]): AdaptiveBlock[] {
  try {
    if (JSON.stringify(rawBlocks).length > MAX_ADAPTIVE_BLOCKS_BYTES) return [];
  } catch {
    return [];
  }
  const out: AdaptiveBlock[] = [];
  for (const entry of rawBlocks) {
    if (out.length >= MAX_ADAPTIVE_BLOCKS) break;
    if (!isRec(entry) || typeof entry.type !== "string") continue;
    let parsed: AdaptiveBlock | null;
    switch (entry.type) {
      case "carousel":
        parsed = parseCarouselBlock(entry);
        break;
      case "timer":
        parsed = parseTimerBlock(entry);
        break;
      case "metrics":
        parsed = parseMetricsBlock(entry);
        break;
      case "schedule":
        parsed = parseScheduleBlock(entry);
        break;
      case "excerpt":
        parsed = parseExcerptBlock(entry);
        break;
      case "digest":
        parsed = parseDigestBlock(entry);
        break;
      default:
        parsed = null;
    }
    if (parsed) out.push(parsed);
  }
  return out;
}

/**
 * Parses and sanitizes `payload.blocks` (or lowers concise `payload.dsl` card specs)
 * from an untrusted card payload. Enforces size and count caps; invalid or unknown
 * blocks are silently stripped so cards never crash.
 */
export function parseAdaptiveBlocks(payload: unknown): AdaptiveBlock[] {
  if (!isRec(payload)) return EMPTY_BLOCKS;
  const cached = adaptiveBlocksCache.get(payload);
  if (cached) return cached;
  let result: AdaptiveBlock[] = EMPTY_BLOCKS;
  if (Array.isArray(payload.blocks) && payload.blocks.length > 0) {
    const parsed = parseBlockArray(payload.blocks);
    result = parsed.length > 0 ? parsed : EMPTY_BLOCKS;
  } else if (typeof payload.dsl === "string" && payload.dsl.trim()) {
    const compiled = compileCardDsl(payload.dsl);
    if (compiled.rawBlocks.length > 0) {
      const parsed = parseBlockArray(compiled.rawBlocks);
      result = parsed.length > 0 ? parsed : EMPTY_BLOCKS;
    }
  }
  adaptiveBlocksCache.set(payload, result);
  return result;
}

/**
 * Parses an optional `payload.policyProposal` attached by a Feed Tuner agent.
 * Accepts either `{ policy, promptText?, summary? }` or a bare `FeedPolicyV1`.
 * Applying the proposal still happens exclusively in the owner's browser via `saveFeedPolicy`.
 */
export function parsePolicyProposal(payload: unknown): PolicyProposalPayload | null {
  if (!isRec(payload)) return null;
  if (policyProposalCache.has(payload)) return policyProposalCache.get(payload) ?? null;
  let result: PolicyProposalPayload | null = null;
  const raw = payload.policyProposal;
  if (isRec(raw)) {
    const direct = parseFeedPolicy(raw);
    if (direct) {
      result = { policy: direct };
    } else {
      const nested = parseFeedPolicy(raw.policy);
      if (nested) {
        const promptText = nonEmpty(raw.promptText, 4000);
        const summary = nonEmpty(raw.summary, 600);
        result = {
          policy: nested,
          ...(promptText ? { promptText } : {}),
          ...(summary ? { summary } : {}),
        };
      }
    }
  }
  policyProposalCache.set(payload, result);
  return result;
}
