import { createDefaultFeedPolicy, DEFAULT_FEED_WINDOWS, DEFAULT_URGENT_OVERRIDE, parseFeedPolicy } from "./parse";
import { TIME_WINDOW_IDS, type CuratorRecipe, type FeedPolicyV1, type TimeWindowId, type WindowSlotRule } from "./types";

export interface StarterFeedPrompt {
  id: string;
  label: string;
  prompt: string;
}

export const STARTER_FEED_PROMPTS: readonly StarterFeedPrompt[] = [
  {
    id: "daily-rhythm",
    label: "Daily rhythm & Gene Keys",
    prompt:
      "In the morning, show today's meetings, my sleep and health report, and an overnight summary from my agents. Pull one daily reflection from my Gene Keys book and make it relevant to my day. In the evening, focus on wellness and give me a 10-minute meditation timer. Only P0 alerts should break into quiet hours.",
  },
  {
    id: "calm-focus",
    label: "Calm workday focus",
    prompt:
      "Keep mornings calm with sleep metrics and today's schedule. During the workday, prioritize decisions and agent tasks. Hold routine updates and finances for the evening, and only let P0 urgent alerts interrupt.",
  },
  {
    id: "evening-winddown",
    label: "Quiet evenings",
    prompt:
      "Surface meetings and overnight agent digests in the morning, keep evenings strictly for wellness, Gene Keys reflection, and a meditation timer, and mute finance noise.",
  },
];

export interface PolicySourceStatus {
  id: string;
  label: string;
  status: "connected" | "needs_setup";
  note: string;
}

const KNOWN_SOURCE_META: Record<string, { label: string; connectedNote: string; setupNote: string }> = {
  "gene-keys": {
    label: "Gene Keys",
    connectedNote: "Book & personal profile in TinyCloud",
    setupNote: "Add your Gene Keys TinyApp space",
  },
  "feed-overnight": {
    label: "Connected feed agents",
    connectedNote: "Reads recent overnight agent cards",
    setupNote: "Connect at least one feed agent",
  },
  meetings: {
    label: "Meetings & transcripts",
    connectedNote: "Past meetings synced in Connectors",
    setupNote: "Connect Fireflies or Google Meet",
  },
  healthlog: {
    label: "Health Log",
    connectedNote: "Meals & weight records in TinyCloud",
    setupNote: "Install Health Log TinyApp",
  },
  health: {
    label: "Apple Health / Sleep",
    connectedNote: "Sleep, HR & HRV flowing to TinyCloud",
    setupNote: "Enable Health sync in iOS/Android settings",
  },
  calendar: {
    label: "Upcoming calendar",
    connectedNote: "Rolling 48h schedule snapshot active",
    setupNote: "Enable Google Calendar schedule sync",
  },
  finances: {
    label: "Finances",
    connectedNote: "Transaction records in TinyCloud",
    setupNote: "Connect your Finances TinyApp",
  },
};

const WINDOW_LABELS: Record<TimeWindowId, string> = {
  morning: "Morning",
  workday: "Workday",
  evening: "Evening",
  night: "Night",
};

function hasKeyword(text: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((re) => re.test(text));
}

function addRuleUnique(list: WindowSlotRule[], rule: WindowSlotRule): void {
  if (!list.some((r) => r.id === rule.id)) list.push(rule);
}

/**
 * Deterministic natural-language compiler from plain English to a validated `FeedPolicyV1`.
 * Used immediately offline, in the UI harness, and as a guaranteed fallback if model inference is unavailable.
 */
export function compileFeedPromptLocal(
  prompt: string,
  existing?: FeedPolicyV1 | null,
): FeedPolicyV1 {
  const lower = prompt.toLowerCase();
  const base = createDefaultFeedPolicy(existing?.name || "Daily Rhythm");
  base.windows = (existing?.windows?.length ? existing.windows : DEFAULT_FEED_WINDOWS).map((w) => ({ ...w }));
  if (existing?.timezone) base.timezone = existing.timezone;
  if (existing?.curator) base.curator = { ...existing.curator };

  // Seen behavior: hide seen cards on return by default (except rules with keepWhenSeen: true).
  if (/\b(keep|always\s+show)\s+seen\b/.test(lower)) {
    base.seenBehavior = "keep";
  } else if (/\b(demote|push\s+down|lower)\s+seen\b/.test(lower)) {
    base.seenBehavior = "demote";
  } else {
    base.seenBehavior = "hide_on_return";
  }

  // Urgent override: default P0-only unless user explicitly asks for P1 as well.
  const allowP1 = /\bp1\b/.test(lower) && !/\b(only\s+p0|p0\s+only|hold\s+p1)\b/.test(lower);
  const disableOverride = /\b(no\s+interrupt|never\s+interrupt|strict\s+dnd)\b/.test(lower);
  base.urgentOverride = {
    ...DEFAULT_URGENT_OVERRIDE,
    enabled: !disableOverride,
    maxPriority: allowP1 ? 1 : 0,
    minUrgency: allowP1 ? 4 : 5,
    includeSev1: !disableOverride,
  };

  // Quiet evening/night boundary: when the user asks for quiet hours, P0-only alerts,
  // evening wellness, wind-down, or holding work, mark evening & night as quiet allowlist windows
  // so untagged work cards tuck cleanly into Later today until Morning/Workday.
  const wantsQuietEvenings = hasKeyword(lower, [
    /\bquiet\s+(hours?|evening|evenings|night|nights)\b/,
    /\b(only\s+p0|p0\s+only|p0\s+urgent|p0\s+alerts?)\b/,
    /\b(hold\s+work|no\s+work\s+at\s+night|no\s+work\s+in\s+the\s+evening)\b/,
    /\b(wind[- ]?down|meditat|calm\s+evening)\b/,
    /\bevening\b[^.]*\b(wellness|calm|quiet|strictly)\b/,
  ]);
  if (wantsQuietEvenings) {
    base.windows = base.windows.map((w) =>
      w.id === "evening" || w.id === "night" ? { ...w, mode: "quiet" } : w,
    );
  }

  const recipes: CuratorRecipe[] = [];

  // 1. Morning meetings / calendar
  if (hasKeyword(lower, [/\bmeeting/, /\bcalendar/, /\bschedule/, /\bagenda/])) {
    const win: TimeWindowId = /\bevening\b[^.]*\b(meeting|calendar)/.test(lower) ? "evening" : "morning";
    addRuleUnique(base.windowRules[win], {
      id: "meetings",
      label: "Today's meetings",
      match: { topics: ["meetings", "calendar"], slots: ["meetings"] },
      boost: 45,
      maxVisible: 2,
      hideOutsideWindow: true,
      keepWhenSeen: true,
    });
    recipes.push({
      id: "morning-meetings",
      title: "Today's meetings",
      enabled: true,
      window: win,
      cadence: win === "evening" ? "evening" : "morning",
      sources: ["calendar", "meetings"],
      instructions: "Summarize today's upcoming meetings with times, attendees, and join links.",
      preferredBlocks: ["schedule"],
    });
  }

  // 2. Overnight agent reports / digests
  if (hasKeyword(lower, [/\bovernight/, /\bagent/, /\bdigest/, /\brollup/, /\bwhile i slept/])) {
    addRuleUnique(base.windowRules.morning, {
      id: "overnight-agents",
      label: "Overnight from your agents",
      match: { topics: ["overnight", "agents", "digest"], slots: ["overnight"] },
      boost: 40,
      maxVisible: 2,
      hideOutsideWindow: true,
    });
    recipes.push({
      id: "overnight-digest",
      title: "Overnight agent digest",
      enabled: true,
      window: "morning",
      cadence: "morning",
      sources: ["feed-overnight"],
      instructions: "Roll up what connected agents did overnight, highlighting anything needing input.",
      preferredBlocks: ["digest"],
    });
  }

  // 3. Sleep, health & readiness
  if (hasKeyword(lower, [/\bsleep/, /\bhealth/, /\breadiness/, /\bhrv\b/, /\bheart/, /\bwellness/, /\brecovery/])) {
    addRuleUnique(base.windowRules.morning, {
      id: "health-morning",
      label: "Sleep & readiness",
      match: { topics: ["health", "sleep", "wellness"], slots: ["health"] },
      boost: 38,
      maxVisible: 2,
      keepWhenSeen: true,
    });
    recipes.push({
      id: "morning-health",
      title: "Sleep & readiness report",
      enabled: true,
      window: "morning",
      cadence: "morning",
      sources: ["health", "healthlog"],
      instructions: "Report last night's sleep, resting heart rate, HRV, and daily readiness trend.",
      preferredBlocks: ["metrics"],
    });
    if (hasKeyword(lower, [/\bnight\b/, /\bevening\b/, /\bwind[- ]?down/, /\bwellness/])) {
      addRuleUnique(base.windowRules.evening, {
        id: "wellness-evening",
        label: "Evening wellness",
        match: { topics: ["wellness", "health"], slots: ["wellness"] },
        boost: 36,
        maxVisible: 2,
        hideOutsideWindow: true,
        keepWhenSeen: true,
      });
    }
  }

  // 4. Gene Keys / books reflection
  if (hasKeyword(lower, [/gene\s*keys?/, /\bbook/, /\bpassage/, /\breflect/, /\breading/])) {
    const isGeneKeys = /gene\s*keys?/.test(lower);
    const label = isGeneKeys ? "Gene Keys reflection" : "Book reflection";
    addRuleUnique(base.windowRules.morning, {
      id: "book-reflection",
      label,
      match: { topics: isGeneKeys ? ["gene-keys", "books"] : ["books", "reading"], slots: ["reflection"] },
      boost: 35,
      maxVisible: 1,
      keepWhenSeen: true,
    });
    addRuleUnique(base.windowRules.evening, {
      id: "book-reflection-eve",
      label,
      match: { topics: isGeneKeys ? ["gene-keys", "books"] : ["books", "reading"], slots: ["reflection"] },
      boost: 28,
      maxVisible: 1,
      keepWhenSeen: true,
    });
    recipes.push({
      id: isGeneKeys ? "daily-gene-key" : "daily-book-excerpt",
      title: label,
      enabled: true,
      window: "anytime",
      cadence: "daily",
      sources: isGeneKeys ? ["gene-keys", "meetings"] : ["gene-keys"],
      instructions: isGeneKeys
        ? "Select one Gene Key from Sam's profile and present it as a swipeable visual carousel or reflection connecting its Shadow, Gift, and Siddhi to today's context."
        : "Surface a short visual carousel or passage from the owner's library connected to today's focus.",
      preferredBlocks: ["carousel", "excerpt"],
    });
  }

  // 5. Meditation / breathwork timer in evening/night
  if (hasKeyword(lower, [/\bmeditat/, /\btimer/, /\bbreath/, /\bwind[- ]?down/, /\bcalm/])) {
    const minsMatch = lower.match(/(\d{1,2})\s*[-]?\s*(?:min|minute)/);
    const mins = minsMatch ? Math.max(1, Math.min(60, Number(minsMatch[1]))) : 10;
    addRuleUnique(base.windowRules.evening, {
      id: "evening-meditation",
      label: "Evening wind-down & meditation",
      match: { topics: ["meditation", "wellness", "wind-down"], slots: ["meditation"] },
      boost: 45,
      maxVisible: 1,
      hideOutsideWindow: true,
      keepWhenSeen: true,
    });
    addRuleUnique(base.windowRules.night, {
      id: "night-meditation",
      label: "Night wind-down",
      match: { topics: ["meditation", "wellness", "wind-down"], slots: ["meditation"] },
      boost: 45,
      maxVisible: 1,
      hideOutsideWindow: true,
      keepWhenSeen: true,
    });
    recipes.push({
      id: "evening-winddown",
      title: `Evening wind-down (${mins}m timer)`,
      enabled: true,
      window: "evening",
      cadence: "evening",
      sources: ["health"],
      instructions: `Publish a calm evening wellness check-in with a ${mins}-minute meditation timer and one-tap session logging.`,
      preferredBlocks: ["timer"],
    });
  }

  // 6. Workday decisions & ops
  if (hasKeyword(lower, [/\bworkday/, /\bdecision/, /\btask/, /\bops\b/, /\bproject/])) {
    addRuleUnique(base.windowRules.workday, {
      id: "workday-decisions",
      label: "Workday decisions & tasks",
      match: { kinds: ["decision", "ask", "approval", "task"] },
      boost: 32,
      hideOutsideWindow: wantsQuietEvenings,
    });
  } else {
    // Sensible workday default so daytime work stays organized
    addRuleUnique(base.windowRules.workday, {
      id: "workday-focus",
      label: "Decisions & agent updates",
      match: { kinds: ["decision", "ask", "approval"] },
      boost: 25,
    });
  }

  // 7. Finances: mute or hold for evening/afternoon
  if (/\b(mute|hide|less)\b[^.]*\bfinance/.test(lower)) {
    base.mutedTopics.push("finances");
  } else if (/\bfinance/.test(lower)) {
    const win: TimeWindowId = /\bevening\b/.test(lower) ? "evening" : "workday";
    addRuleUnique(base.windowRules[win], {
      id: "finances-window",
      label: "Finance updates",
      match: { topics: ["finances"], sourceIds: ["tinycloud-finances"] },
      boost: 20,
      hideOutsideWindow: true,
    });
  }

  // Fallback if prompt was very short/generic so policy always has a clear structure
  if (
    recipes.length === 0 &&
    base.windowRules.morning.length === 0 &&
    base.windowRules.evening.length === 0
  ) {
    addRuleUnique(base.windowRules.morning, {
      id: "morning-brief",
      label: "Morning brief",
      match: { topics: ["overnight", "meetings", "health"] },
      boost: 35,
    });
    addRuleUnique(base.windowRules.evening, {
      id: "evening-calm",
      label: "Evening wind-down",
      match: { topics: ["wellness", "meditation", "gene-keys"] },
      boost: 35,
    });
  }

  base.recipes = recipes;
  return parseFeedPolicy(base) ?? createDefaultFeedPolicy("Daily Rhythm");
}

export type FeedCompilerComplete = (
  messages: Array<{ role: "system" | "user"; content: string }>,
  options: { maxTokens: number; signal?: AbortSignal },
) => Promise<string>;

const COMPILER_SYSTEM_PROMPT = `You compile a user's plain-English feed description into a strict FeedPolicyV1 JSON object.
Return ONLY valid JSON (no markdown fences, no commentary) matching:
{
  "version": 1,
  "name": "short name",
  "windows": [
    {"id":"morning","label":"Morning","start":"05:30","end":"11:30","mode":"open"},
    {"id":"workday","label":"Workday","start":"11:30","end":"17:30","mode":"open"},
    {"id":"evening","label":"Evening","start":"17:30","end":"23:30","mode":"quiet"},
    {"id":"night","label":"Night","start":"23:30","end":"05:30","mode":"quiet"}
  ],
  "windowRules": { "morning": [], "workday": [], "evening": [], "night": [] },
  "urgentOverride": { "enabled": true, "maxPriority": 0, "minUrgency": 5, "includeSev1": true },
  "sourceWeights": {},
  "mutedTopics": [],
  "seenBehavior": "hide_on_return",
  "recipes": []
}
Default quiet-window urgentOverride is P0-only (maxPriority: 0, minUrgency: 5, includeSev1: true).
Set keepWhenSeen: true on persistent daily window rules (meetings, meditation timer, daily reflection) so they stay visible even after being seen; omit it for routine updates/digests so seen cards hide on return.
Allowed preferredBlocks: "carousel", "timer", "metrics", "schedule", "excerpt", "digest".`;

function extractJsonObject(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) return fenced[1].trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) return trimmed.slice(start, end + 1);
  return trimmed;
}

/**
 * Compiles a natural-language description into a validated `FeedPolicyV1`, optionally calling
 * TinyCloud One's chat completion endpoint and falling back deterministically if offline or invalid.
 */
export async function compileFeedPrompt(
  prompt: string,
  options?: {
    existing?: FeedPolicyV1 | null;
    complete?: FeedCompilerComplete;
    signal?: AbortSignal;
  },
): Promise<{ policy: FeedPolicyV1; usedModel: boolean }> {
  const cleaned = prompt.trim();
  if (!cleaned) {
    return { policy: options?.existing ?? createDefaultFeedPolicy("Daily Rhythm"), usedModel: false };
  }
  if (options?.complete) {
    try {
      const response = await options.complete(
        [
          { role: "system", content: COMPILER_SYSTEM_PROMPT },
          { role: "user", content: cleaned },
        ],
        { maxTokens: 1200, signal: options.signal },
      );
      const parsed = parseFeedPolicy(extractJsonObject(response));
      if (parsed) {
        if (!parsed.curator && options.existing?.curator) {
          parsed.curator = { ...options.existing.curator };
        }
        return { policy: parsed, usedModel: true };
      }
    } catch {
      /* Fall back cleanly to deterministic local compiler. */
    }
  }
  return { policy: compileFeedPromptLocal(cleaned, options?.existing), usedModel: false };
}

export interface WindowSummaryLine {
  windowId: TimeWindowId;
  label: string;
  range: string;
  quiet: boolean;
  items: string[];
}

/** Readable per-window schedule summary for previewing a compiled policy. */
export function summarizePolicyWindows(policy: FeedPolicyV1): WindowSummaryLine[] {
  return TIME_WINDOW_IDS.map((id) => {
    const def = policy.windows.find((w) => w.id === id) ?? DEFAULT_FEED_WINDOWS.find((w) => w.id === id)!;
    const rules = policy.windowRules[id] ?? [];
    const items = rules.map((r) =>
      r.maxVisible ? `${r.label} (max ${r.maxVisible})` : r.label,
    );
    return {
      windowId: id,
      label: def.label || WINDOW_LABELS[id],
      range: `${def.start}–${def.end}`,
      quiet: def.mode === "quiet",
      items,
    };
  });
}

/** Concise human-readable diff between an existing policy and a proposed policy. */
export function diffPolicies(next: FeedPolicyV1, prev?: FeedPolicyV1 | null): string[] {
  const lines: string[] = [];
  for (const id of TIME_WINDOW_IDS) {
    const nextRules = next.windowRules[id] ?? [];
    const prevIds = new Set((prev?.windowRules[id] ?? []).map((r) => r.id));
    const added = nextRules.filter((r) => !prevIds.has(r.id));
    if (added.length) {
      const winLabel = next.windows.find((w) => w.id === id)?.label ?? WINDOW_LABELS[id];
      lines.push(`${winLabel}: ${added.map((r) => r.label).join(", ")}`);
    }
  }
  if (next.urgentOverride.enabled) {
    lines.push(
      next.urgentOverride.maxPriority === 0
        ? "Quiet hours: only P0 urgent alerts break through"
        : `Quiet hours: P0–P${next.urgentOverride.maxPriority} alerts break through`,
    );
  } else {
    lines.push("Quiet hours: no urgent interruptions");
  }
  if (next.mutedTopics.length) {
    lines.push(`Muted topics: ${next.mutedTopics.join(", ")}`);
  }
  const seenMode = next.seenBehavior ?? "hide_on_return";
  if (seenMode === "hide_on_return") {
    lines.push("Seen cards: hide on next visit (algo-pinned window cards stay)");
  } else if (seenMode === "demote") {
    lines.push("Seen cards: move below unseen cards");
  } else {
    lines.push("Seen cards: stay in feed");
  }
  if (next.curator) {
    const baseLine =
      next.curator.mode === "courier_peer" && next.curator.peerHandle
        ? `Curator: @${next.curator.peerHandle} via Courier (${next.curator.threadSubject || "Feed Tuning & Curation"})`
        : "Curator: Private Agent (in-app tuning chat)";
    if (next.curator.roles?.length === 1) {
      const primaryRoleLabel = next.curator.roles[0] === "tuner" ? "algorithm & tuning" : "daily context curation";
      const otherRoleLabel = next.curator.roles[0] === "tuner" ? "daily context curation" : "algorithm & tuning";
      const companionLabel =
        next.curator.companion?.mode === "courier_peer" && next.curator.companion.peerHandle
          ? `@${next.curator.companion.peerHandle} via Courier`
          : "Private Agent";
      lines.push(`${baseLine} — ${primaryRoleLabel}; ${otherRoleLabel}: ${companionLabel}`);
    } else {
      lines.push(baseLine);
    }
  }
  if (next.recipes.length) {
    lines.push(`${next.recipes.length} curator ${next.recipes.length === 1 ? "recipe" : "recipes"} ready`);
  }
  return lines;
}

/**
 * Evaluates which personal data sources the policy's recipes require, marking each as
 * `connected` or `needs_setup` against the owner's live connected sources.
 */
export function checkPolicySources(
  policy: FeedPolicyV1,
  connectedSources: readonly string[] = [],
): PolicySourceStatus[] {
  const connected = new Set(connectedSources.map((s) => s.trim().toLowerCase()).filter(Boolean));
  const referenced = new Set<string>();
  for (const recipe of policy.recipes) {
    for (const src of recipe.sources) referenced.add(src.toLowerCase());
  }
  if (referenced.size === 0) {
    referenced.add("feed-overnight");
  }

  return [...referenced].map((id) => {
    const meta = KNOWN_SOURCE_META[id];
    const isConnected = connected.has(id);
    return {
      id,
      label: meta?.label ?? id,
      status: isConnected ? "connected" : "needs_setup",
      note: isConnected
        ? (meta?.connectedNote ?? "Connected")
        : (meta?.setupNote ?? "Connect this source in TinyCloud"),
    };
  });
}
