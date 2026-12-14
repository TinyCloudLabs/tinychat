import { DEFAULT_FEED_WINDOWS } from "./parse";
import {
  TIME_WINDOW_IDS,
  type AdaptiveCardInput,
  type CardMatchRule,
  type FeedPolicyV1,
  type RankedAdaptiveItem,
  type RankedFeedResult,
  type TimeWindowDef,
  type TimeWindowId,
  type WindowSlotRule,
} from "./types";

const HOUR_MS = 3_600_000;

function hhmmToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

/** IANA timezone of the current browser/device runtime, when available. */
export function deviceTimeZone(): string | undefined {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof tz === "string" && tz.trim().length > 0 ? tz : undefined;
  } catch {
    return undefined;
  }
}

/** Calendar date `YYYY-MM-DD` in `timezone` (or device local time if unset/invalid). */
export function localDateStamp(nowMs: number, timezone?: string): string {
  const date = new Date(nowMs);
  if (timezone) {
    try {
      const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).formatToParts(date);
      const y = parts.find((p) => p.type === "year")?.value;
      const m = parts.find((p) => p.type === "month")?.value;
      const d = parts.find((p) => p.type === "day")?.value;
      if (y && m && d) return `${y}-${m}-${d}`;
    } catch {
      /* Fall back to local device timezone if IANA string is unsupported. */
    }
  }
  const y = String(date.getFullYear()).padStart(4, "0");
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Timestamp of the next time-of-day window boundary after `nowMs`, or `null` when windows do not rotate. */
export function nextWindowBoundaryMs(policy: FeedPolicyV1, nowMs: number): number | null {
  const windows = policy.windows.length ? policy.windows : DEFAULT_FEED_WINDOWS;
  const boundaries = new Set<number>();
  for (const win of windows) {
    if (win.start === win.end) continue;
    boundaries.add(((hhmmToMinutes(win.start) % 1440) + 1440) % 1440);
    boundaries.add(((hhmmToMinutes(win.end) % 1440) + 1440) % 1440);
  }
  if (boundaries.size === 0) return null;
  const currentMin = localMinutesOfDay(nowMs, policy.timezone);
  let minDelta = 1441;
  for (const boundary of boundaries) {
    let delta = boundary - currentMin;
    if (delta <= 0) delta += 1440;
    if (delta < minDelta) minDelta = delta;
  }
  if (minDelta > 1440) return null;
  // Aim 500ms past the minute mark so any timer firing slightly early still lands in the new window.
  const subMinuteMs = ((nowMs % 60_000) + 60_000) % 60_000;
  return Math.max(nowMs + 1_000, nowMs + minDelta * 60_000 - subMinuteMs + 500);
}

/** Minutes since midnight [0..1439] in `timezone` (or device local time if unset/invalid). */
export function localMinutesOfDay(nowMs: number, timezone?: string): number {
  const date = new Date(nowMs);
  if (timezone) {
    try {
      const parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: timezone,
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).formatToParts(date);
      const hour = Number(parts.find((p) => p.type === "hour")?.value ?? NaN);
      const minute = Number(parts.find((p) => p.type === "minute")?.value ?? NaN);
      if (Number.isFinite(hour) && Number.isFinite(minute)) {
        return (hour % 24) * 60 + minute;
      }
    } catch {
      /* Fall back to local device timezone if IANA string is unsupported. */
    }
  }
  return date.getHours() * 60 + date.getMinutes();
}

function inWindowRange(minuteOfDay: number, startMin: number, endMin: number): boolean {
  if (startMin === endMin) return true;
  if (startMin < endMin) return minuteOfDay >= startMin && minuteOfDay < endMin;
  // Wraps past midnight, e.g. 23:30..05:30.
  return minuteOfDay >= startMin || minuteOfDay < endMin;
}

/** Resolves the active time-of-day window for `nowMs` deterministically, or honors an explicit manual `windowOverride`. */
export function activeTimeWindow(
  policy: FeedPolicyV1,
  nowMs: number,
  windowOverride?: TimeWindowId | null,
): TimeWindowDef {
  const windows = policy.windows.length ? policy.windows : DEFAULT_FEED_WINDOWS;
  if (windowOverride) {
    const manual =
      windows.find((w) => w.id === windowOverride) ??
      DEFAULT_FEED_WINDOWS.find((w) => w.id === windowOverride);
    if (manual) return manual;
  }
  const minutes = localMinutesOfDay(nowMs, policy.timezone);
  for (const win of windows) {
    if (inWindowRange(minutes, hhmmToMinutes(win.start), hhmmToMinutes(win.end))) {
      return win;
    }
  }
  return windows[0]!;
}

function matchesRule<T>(card: AdaptiveCardInput<T>, rule: CardMatchRule): boolean {
  if (rule.sourceIds?.length && !rule.sourceIds.includes(card.sourceId.toLowerCase())) {
    return false;
  }
  if (rule.kinds?.length && !rule.kinds.includes(card.kind.toLowerCase())) {
    return false;
  }
  if (rule.slots?.length) {
    const slot = card.display?.slot?.toLowerCase();
    if (!slot || !rule.slots.includes(slot)) return false;
  }
  if (rule.topics?.length) {
    const cardTopics = new Set<string>();
    if (card.display?.topic) cardTopics.add(card.display.topic.toLowerCase());
    for (const tag of card.display?.tags ?? []) cardTopics.add(tag.toLowerCase());
    if (!rule.topics.some((t) => cardTopics.has(t.toLowerCase()))) return false;
  }
  return true;
}

/**
 * Whether a card triggers the urgent override (by default: P0, sev1 incident, or urgency 5).
 * P1 and routine cards return false so quiet windows stay calm.
 */
export function isUrgentOverride<T>(card: AdaptiveCardInput<T>, policy: FeedPolicyV1): boolean {
  const cfg = policy.urgentOverride;
  if (!cfg.enabled) return false;
  if (card.priority !== undefined && card.priority <= cfg.maxPriority) return true;
  if (cfg.includeSev1 && card.severity === "sev1") return true;
  if (card.urgency >= cfg.minUrgency) return true;
  return false;
}

function isMuted<T>(card: AdaptiveCardInput<T>, policy: FeedPolicyV1): boolean {
  if (!policy.mutedTopics.length) return false;
  const muted = new Set(policy.mutedTopics.map((t) => t.toLowerCase()));
  if (card.display?.topic && muted.has(card.display.topic.toLowerCase())) return true;
  return (card.display?.tags ?? []).some((tag) => muted.has(tag.toLowerCase()));
}

/** Whether a card is explicitly claimed by another window with `hideOutsideWindow: true`. */
function hiddenByOtherWindowRule<T>(
  card: AdaptiveCardInput<T>,
  policy: FeedPolicyV1,
  activeId: TimeWindowId,
): string | undefined {
  for (const id of TIME_WINDOW_IDS) {
    if (id === activeId) continue;
    for (const rule of policy.windowRules[id] ?? []) {
      if (rule.hideOutsideWindow && matchesRule(card, rule.match)) {
        const winLabel = policy.windows.find((w) => w.id === id)?.label ?? id;
        return `Held for ${winLabel}`;
      }
    }
  }
  return undefined;
}

function recencyScore(createdAt: string, nowMs: number): number {
  const createdMs = Date.parse(createdAt);
  if (!Number.isFinite(createdMs)) return 0;
  const ageHours = Math.max(0, (nowMs - createdMs) / HOUR_MS);
  // Smooth decay: +24 at 0h, ~+12 at 6h, ~+4 at 24h, approaches 0 after a few days.
  return Math.round((24 / (1 + ageHours / 6)) * 10) / 10;
}

function compareRanked<T>(a: RankedAdaptiveItem<T>, b: RankedAdaptiveItem<T>, createdMap: Map<string, number>): number {
  if (a.urgent !== b.urgent) return a.urgent ? -1 : 1;
  if (b.score !== a.score) return b.score - a.score;
  const aMs = createdMap.get(a.key) ?? 0;
  const bMs = createdMap.get(b.key) ?? 0;
  if (bMs !== aMs) return bMs - aMs;
  return a.key.localeCompare(b.key);
}

export interface EvaluateAdaptiveFeedOptions {
  /** Manually evaluate the feed as if this time-of-day window were active (used for View Preview mode). */
  windowOverride?: TimeWindowId | null;
  /** Temporarily show routine/window-held cards in the active stream (still keeps muted and scheduled cards out). */
  bypassQuiet?: boolean;
}

/**
 * Pure, deterministic adaptive feed ranker and time-window router.
 *
 * 1. Cards with `display.notBefore > nowMs` go to `scheduled`.
 * 2. Cards sharing `display.dedupeKey` collapse so only the newest card participates.
 * 3. Urgent overrides (`P0` / `sev1` / urgency 5 by default) always stay in `active`.
 * 4. Out-of-window or muted cards tuck cleanly into `laterToday`.
 * 5. Active cards are scored deterministically and capped per slot (`maxVisible`); overflow goes to `laterToday`.
 */
export function evaluateAdaptiveFeed<T>(
  inputs: readonly AdaptiveCardInput<T>[],
  policy: FeedPolicyV1,
  nowMs: number,
  options?: EvaluateAdaptiveFeedOptions,
): RankedFeedResult<T> {
  const activeWindow = activeTimeWindow(policy, nowMs, options?.windowOverride);
  const activeRules = policy.windowRules[activeWindow.id] ?? [];
  const createdMap = new Map<string, number>();

  // Step 1: Collapse dedupeKey collisions (newest createdAt wins; tie-break by key).
  const dedupedByKey = new Map<string, AdaptiveCardInput<T>>();
  const candidates: AdaptiveCardInput<T>[] = [];
  for (const card of inputs) {
    const ms = Date.parse(card.createdAt);
    createdMap.set(card.key, Number.isFinite(ms) ? ms : 0);
    const dk = card.display?.dedupeKey;
    if (!dk) {
      candidates.push(card);
      continue;
    }
    const prev = dedupedByKey.get(dk);
    if (!prev) {
      dedupedByKey.set(dk, card);
    } else {
      const prevMs = createdMap.get(prev.key) ?? 0;
      const curMs = createdMap.get(card.key) ?? 0;
      if (curMs > prevMs || (curMs === prevMs && card.key > prev.key)) {
        dedupedByKey.set(dk, card);
      }
    }
  }
  for (const winner of dedupedByKey.values()) candidates.push(winner);

  const scheduled: RankedAdaptiveItem<T>[] = [];
  const laterToday: RankedAdaptiveItem<T>[] = [];
  const seenEarlier: RankedAdaptiveItem<T>[] = [];
  const scoredActive: { ranked: RankedAdaptiveItem<T>; matchedRule?: WindowSlotRule }[] = [];

  for (const card of candidates) {
    // Step 2: Future `notBefore` scheduling gate.
    const notBeforeMs = card.display?.notBefore ? Date.parse(card.display.notBefore) : NaN;
    if (Number.isFinite(notBeforeMs) && notBeforeMs > nowMs) {
      scheduled.push({
        key: card.key,
        item: card.item,
        score: 0,
        urgent: false,
        reason: "Scheduled for later",
      });
      continue;
    }

    const urgent = isUrgentOverride(card, policy);

    // Step 3: Quiet-window & topic routing (bypassed by urgent override).
    if (!urgent) {
      if (isMuted(card, policy)) {
        laterToday.push({
          key: card.key,
          item: card.item,
          score: -100,
          urgent: false,
          reason: `Muted topic${card.display?.topic ? ` · ${card.display.topic}` : ""}`,
        });
        continue;
      }

      if (!options?.bypassQuiet) {
        const explicitWindows = card.display?.windows;
        const explicitlyInWindow = Boolean(explicitWindows?.includes(activeWindow.id));
        if (explicitWindows?.length && !explicitlyInWindow) {
          const targetWin = policy.windows.find((w) => w.id === explicitWindows[0])?.label ?? explicitWindows[0]!;
          laterToday.push({
            key: card.key,
            item: card.item,
            score: 0,
            urgent: false,
            reason: `Scheduled for ${targetWin}`,
          });
          continue;
        }

        const positiveActiveRule = activeRules.find((r) => r.boost > 0 && matchesRule(card, r.match));
        const strongSuppressRule = !positiveActiveRule
          ? activeRules.find((r) => r.boost <= -50 && matchesRule(card, r.match))
          : undefined;
        if (strongSuppressRule) {
          laterToday.push({
            key: card.key,
            item: card.item,
            score: strongSuppressRule.boost,
            urgent: false,
            reason: `${activeWindow.label} · ${strongSuppressRule.label}`,
          });
          continue;
        }
        if (!positiveActiveRule) {
          if (activeWindow.mode === "quiet" && !explicitlyInWindow) {
            laterToday.push({
              key: card.key,
              item: card.item,
              score: 0,
              urgent: false,
              reason: `Quiet ${activeWindow.label.toLowerCase()} · Held for Morning`,
            });
            continue;
          }
          const heldReason = hiddenByOtherWindowRule(card, policy, activeWindow.id);
          if (heldReason) {
            laterToday.push({
              key: card.key,
              item: card.item,
              score: 0,
              urgent: false,
              reason: heldReason,
            });
            continue;
          }
        }
      }
    }

    // Step 4: Match active window rule and apply algorithm-aware seen filtering.
    let bestRule: WindowSlotRule | undefined;
    for (const rule of activeRules) {
      if (matchesRule(card, rule.match) && (!bestRule || rule.boost > bestRule.boost)) {
        bestRule = rule;
      }
    }

    const seenBehavior = policy.seenBehavior ?? "hide_on_return";
    const keptByAlgo = bestRule?.keepWhenSeen === true;
    // Apply both hiding and demotion only on return. Otherwise reading one card in Expanded
    // moves the next into view, marking it seen in turn and reshuffling the feed again.
    const seenBeforeVisit = card.seen && !card.seenThisSession;
    if (seenBeforeVisit && !urgent && !card.needsResponse && seenBehavior === "hide_on_return" && !keptByAlgo) {
      seenEarlier.push({
        key: card.key,
        item: card.item,
        score: -50,
        urgent: false,
        reason: bestRule ? `Seen · ${bestRule.label}` : "Seen earlier",
        ...(bestRule ? { slotId: bestRule.id } : {}),
      });
      continue;
    }

    const slotBoost = bestRule?.boost ?? 0;
    const sourceWeight = policy.sourceWeights[card.sourceId.toLowerCase()] ?? 0;
    const needsBonus = card.needsResponse ? 18 : 0;
    const priorityBonus = card.priority !== undefined ? Math.max(0, (5 - card.priority) * 5) : 0;
    const recency = recencyScore(card.createdAt, nowMs);
    const seenPenalty = seenBeforeVisit && !keptByAlgo && seenBehavior !== "keep" ? -12 : 0;
    const urgentBand = urgent ? 1000 : 0;

    const score = Math.round((urgentBand + slotBoost + sourceWeight + needsBonus + priorityBonus + recency + seenPenalty) * 10) / 10;

    const reason = urgent
      ? card.severity === "sev1"
        ? "Urgent · sev1 incident"
        : card.priority !== undefined && card.priority <= policy.urgentOverride.maxPriority
          ? `Urgent · P${card.priority}`
          : `Urgent · U${card.urgency}`
      : bestRule
        ? `${activeWindow.label} · ${bestRule.label}`
        : card.needsResponse
          ? "Needs your response"
          : activeWindow.label;

    const isCurated = Boolean((bestRule && bestRule.boost > 0) || card.display?.windows?.includes(activeWindow.id));
    scoredActive.push({
      ranked: {
        key: card.key,
        item: card.item,
        score,
        urgent,
        reason,
        ...(bestRule ? { slotId: bestRule.id } : {}),
        ...(isCurated ? { curated: true } : {}),
        ...(keptByAlgo || seenBehavior === "keep" ? { keptByAlgo: true } : {}),
      },
      matchedRule: bestRule,
    });
  }

  // Step 5: Sort deterministically, then apply per-slot `maxVisible` caps (urgent cards never capped).
  scoredActive.sort((a, b) => compareRanked(a.ranked, b.ranked, createdMap));
  const slotCounts = new Map<string, number>();
  const active: RankedAdaptiveItem<T>[] = [];

  for (const { ranked, matchedRule } of scoredActive) {
    if (!ranked.urgent && matchedRule?.maxVisible !== undefined) {
      const used = slotCounts.get(matchedRule.id) ?? 0;
      if (used >= matchedRule.maxVisible) {
        laterToday.push({
          ...ranked,
          reason: `More from ${matchedRule.label}`,
        });
        continue;
      }
      slotCounts.set(matchedRule.id, used + 1);
    }
    active.push(ranked);
  }

  laterToday.sort((a, b) => compareRanked(a, b, createdMap));
  seenEarlier.sort((a, b) => compareRanked(a, b, createdMap));
  scheduled.sort((a, b) => compareRanked(a, b, createdMap));

  return { activeWindow, active, laterToday, seenEarlier, scheduled };
}
