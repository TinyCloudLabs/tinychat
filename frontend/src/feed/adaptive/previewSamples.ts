import type {
  AdaptiveBlock,
  CardDisplayMeta,
  FeedPolicyV1,
  TimeWindowId,
  WindowSlotRule,
} from "./types";

const CALM_TWILIGHT_IMAGE = "https://images.tryjuice.ai/assets/gen_l1oPCfcRtDRuKhtzYGxZWA6_/0.jpg";
const CALM_ARCHES_IMAGE = "https://images.tryjuice.ai/assets/gen_l1oPCfcRtDRuKhtzYGxZWA6_/1.jpg";
const CALM_SUNRISE_IMAGE = "https://images.tryjuice.ai/assets/gen_l1oPCfcRtDRuKhtzYGxZWA6_/3.jpg";
const CALM_WATER_IMAGE = "https://images.tryjuice.ai/assets/gen_l1oPCfcRtDRuKhtzYGxZWA6_/4.jpg";

export interface PreviewSampleCard {
  id: string;
  slotId: string;
  title: string;
  badge: string;
  reason: string;
  surface: "surface" | "bleed" | "reflection";
  blocks: AdaptiveBlock[];
  /** Stable pre-allocated payload reference so memoized `AdaptiveBlocks` skips re-renders. */
  payload: { blocks: AdaptiveBlock[] };
}

export interface BuiltInCalmFloorCard {
  id: string;
  title: string;
  subtitle: string;
  blocks: AdaptiveBlock[];
  /** Stable pre-allocated payload reference so memoized `AdaptiveBlocks` skips re-renders. */
  payload: { blocks: AdaptiveBlock[] };
}

interface ActiveSlotProbe {
  slotId?: string;
  display?: CardDisplayMeta;
  blockTypes?: readonly string[];
}

type SampleSlotKind = "meetings" | "health" | "overnight" | "reflection" | "meditation";

function inferSlotKind(rule: WindowSlotRule): SampleSlotKind | null {
  const hay = [
    rule.id,
    rule.label,
    ...(rule.match.slots ?? []),
    ...(rule.match.topics ?? []),
  ]
    .join(" ")
    .toLowerCase();
  if (/meditat|wind[- ]?down/.test(hay)) return "meditation";
  if (/meeting|calendar|schedule|agenda/.test(hay)) return "meetings";
  if (/sleep|health|readiness|hrv|recovery/.test(hay)) return "health";
  if (/overnight|digest|rollup/.test(hay)) return "overnight";
  if (/gene[- ]?keys|reflect|book|reading|excerpt/.test(hay)) return "reflection";
  return null;
}

function slotAlreadyCovered(
  kind: SampleSlotKind,
  rule: WindowSlotRule,
  activeCards: readonly ActiveSlotProbe[],
): boolean {
  for (const card of activeCards) {
    if (card.slotId && card.slotId === rule.id) return true;
    const slot = card.display?.slot?.toLowerCase();
    const topic = card.display?.topic?.toLowerCase();
    const tags = (card.display?.tags ?? []).map((t) => t.toLowerCase());
    const types = new Set(card.blockTypes ?? []);
    if (kind === "meetings" && (slot === "meetings" || topic === "meetings" || topic === "calendar" || types.has("schedule"))) {
      return true;
    }
    if (kind === "health" && (slot === "health" || topic === "health" || topic === "sleep" || types.has("metrics"))) {
      return true;
    }
    if (kind === "overnight" && (slot === "overnight" || topic === "overnight" || topic === "digest" || types.has("digest"))) {
      return true;
    }
    if (
      kind === "reflection" &&
      (slot === "reflection" || topic === "gene-keys" || topic === "books" || types.has("carousel") || types.has("excerpt"))
    ) {
      return true;
    }
    if (
      kind === "meditation" &&
      (slot === "meditation" || topic === "meditation" || tags.includes("meditation") || types.has("timer"))
    ) {
      return true;
    }
  }
  return false;
}

function hasOperatorAssigned(policy: FeedPolicyV1): boolean {
  return (
    policy.curator?.mode === "courier_peer" &&
    Boolean(policy.curator.peerHandle || policy.curator.agentId || policy.curator.agentLabel)
  );
}

function makeSampleCard(
  fields: Omit<PreviewSampleCard, "payload">,
): PreviewSampleCard {
  return { ...fields, payload: { blocks: fields.blocks } };
}

/**
 * Synthesizes clearly badged `Preview sample` cards ONLY for Preview mode when a window rule
 * expects a slot (meetings, sleep, overnight digest, reflection, meditation) and zero real cards
 * exist for it yet. Never mixed into the live feed.
 */
export function buildPreviewSampleCards(
  policy: FeedPolicyV1,
  windowId: TimeWindowId,
  activeCards: readonly ActiveSlotProbe[],
  connectedSources: readonly string[] = [],
): PreviewSampleCard[] {
  const connected = new Set(connectedSources.map((s) => s.toLowerCase()));
  const rules = policy.windowRules[windowId] ?? [];
  const seenKinds = new Set<SampleSlotKind>();
  const out: PreviewSampleCard[] = [];
  const curatorTag = hasOperatorAssigned(policy)
    ? policy.curator?.peerHandle
      ? `@${policy.curator.peerHandle}`
      : (policy.curator?.agentLabel ?? policy.curator?.agentId ?? "your Feed Agent")
    : "your Feed Agent";

  for (const rule of rules) {
    const kind = inferSlotKind(rule);
    if (!kind || seenKinds.has(kind)) continue;
    if (slotAlreadyCovered(kind, rule, activeCards)) continue;
    seenKinds.add(kind);

    if (kind === "meetings") {
      out.push(makeSampleCard({
        id: `preview-sample-meetings-${windowId}`,
        slotId: rule.id,
        title: "Today's meetings",
        badge: "Preview sample",
        reason: connected.has("calendar")
          ? `Example slot · waiting for ${curatorTag} to publish today's schedule`
          : "Example slot · connect Google Calendar or let your Feed Agent populate this",
        surface: "surface",
        blocks: [
          {
            type: "schedule",
            title: "Today's meetings (example)",
            items: [
              { start: "09:30", end: "10:00", title: "Weekly product rhythm", meta: "Calendar · 30m · 4 people · Video", status: "next" },
              { start: "13:00", end: "13:45", title: "Design critique & feed tuning", meta: "Calendar · 45m · 3 people · Video", status: "upcoming" },
              { start: "16:00", end: "16:30", title: "1:1 check-in", meta: "Calendar · 30m", status: "upcoming" },
            ],
          },
        ],
      }));
    } else if (kind === "health") {
      out.push(makeSampleCard({
        id: `preview-sample-health-${windowId}`,
        slotId: rule.id,
        title: "Sleep & morning brief",
        badge: "Preview sample",
        reason: connected.has("health")
          ? `Example slot · waiting for ${curatorTag} to publish today's sleep brief`
          : "Example slot · enable Apple Health sync or connect Health Log",
        surface: "bleed",
        blocks: [
          {
            type: "metrics",
            title: "Sleep & morning brief (example)",
            summary: "Example numbers — your real sleep, HRV, and resting heart rate appear here once Health syncs.",
            image: {
              url: CALM_SUNRISE_IMAGE,
              alt: "Calm morning light over misty hills",
              caption: "Preview Sample · Morning Brief",
            },
            items: [
              { label: "Sleep", value: "7h 42m", delta: "+24m vs 7d", tone: "good", sparkline: [6.8, 7.1, 7.0, 7.4, 7.2, 7.5, 7.7] },
              { label: "HRV", value: "68 ms", delta: "+5 ms", tone: "good", sparkline: [58, 61, 63, 60, 65, 64, 68] },
              { label: "Resting HR", value: "54 bpm", tone: "good", sparkline: [57, 56, 56, 55, 55, 54, 54] },
            ],
          },
        ],
      }));
    } else if (kind === "overnight") {
      out.push(makeSampleCard({
        id: `preview-sample-overnight-${windowId}`,
        slotId: rule.id,
        title: "Overnight from your agents",
        badge: "Preview sample",
        reason: `Example slot · ${curatorTag} rolls up overnight agent activity here`,
        surface: "surface",
        blocks: [
          {
            type: "digest",
            title: "Overnight from your agents (example)",
            items: [
              { agent: "Engineering", summary: "Nightly checks passed · 2 PRs ready for review", status: "ok" },
              { agent: "Approvals", summary: "1 release note draft waiting when workday starts", status: "needs_you" },
              { agent: "Ops", summary: "All nodes healthy · zero alerts overnight", status: "ok" },
            ],
          },
        ],
      }));
    } else if (kind === "reflection") {
      out.push(makeSampleCard({
        id: `preview-sample-reflection-${windowId}`,
        slotId: rule.id,
        title: rule.label,
        badge: "Preview sample",
        reason: connected.has("gene-keys")
          ? `Example slot · waiting for ${curatorTag} to publish today's reflection`
          : `Example slot · ${curatorTag} synthesizes a daily reflection carousel here`,
        surface: "bleed",
        blocks: [
          {
            type: "carousel",
            topic: `${rule.label} · Example`,
            readTime: "2 min",
            aspect: "4:5",
            slides: [
              {
                kind: "cover",
                headline: "A quiet daily contemplation tailored to your day",
                subtitle: "Example carousel · your Curator connects your library to your live context",
                spectrum: { shadow: "Tension", gift: "Presence", siddhi: "Stillness" },
                image: { url: CALM_TWILIGHT_IMAGE, alt: "Misty twilight horizon in calm indigo light" },
              },
              {
                kind: "figure",
                caption: "Swipeable visual notes, quotes, and reflection prompts stay calm and unhurried.",
                source: "Preview sample",
                badge: "Sample",
                image: { url: CALM_ARCHES_IMAGE, alt: "Quiet morning light across pale stone arches" },
              },
            ],
          },
        ],
      }));
    } else if (kind === "meditation") {
      out.push(makeSampleCard({
        id: `preview-sample-meditation-${windowId}`,
        slotId: rule.id,
        title: "Evening wind-down & meditation",
        badge: "Preview sample",
        reason: `Example slot · quiet evening ritual (only P0 alerts break through)`,
        surface: "surface",
        blocks: [
          {
            type: "timer",
            id: `preview-winddown-${windowId}`,
            label: "Evening wind-down & meditation",
            durationSec: 600,
            presetsSec: [300, 600, 900],
            style: "meditation",
            chime: true,
            logCompletion: true,
            image: {
              url: CALM_WATER_IMAGE,
              alt: "Still indigo twilight lake reflecting soft violet evening sky",
            },
          },
        ],
      }));
    }
  }

  return out;
}

/**
 * Live-mode calm floor: when the user's active policy enables a meditation wind-down in
 * Evening/Night and no Curator card exists for today's meditation slot yet (neither active nor
 * seen earlier), provides a real, functional built-in meditation timer—zero fabricated data,
 * automatically superseded once the Curator publishes its own card.
 */
export function buildCalmFloorCard(
  policy: FeedPolicyV1 | null,
  windowId: TimeWindowId | null,
  existingCards: readonly ActiveSlotProbe[],
  dateStamp: string,
): BuiltInCalmFloorCard | null {
  if (!policy || (windowId !== "evening" && windowId !== "night")) return null;
  const rules = policy.windowRules[windowId] ?? [];
  const medRule = rules.find((r) => inferSlotKind(r) === "meditation");
  const medRecipe = policy.recipes.find((r) => r.enabled && r.preferredBlocks.includes("timer"));
  if (!medRule && !medRecipe) return null;

  const syntheticRule: WindowSlotRule = medRule ?? {
    id: "built-in-meditation",
    label: "Evening wind-down",
    match: { topics: ["meditation"], slots: ["meditation"] },
    boost: 45,
  };
  if (slotAlreadyCovered("meditation", syntheticRule, existingCards)) return null;

  const minsMatch = medRecipe?.title.match(/(\d{1,2})\s*m/i);
  const durationSec = minsMatch ? Math.max(60, Math.min(3600, Number(minsMatch[1]) * 60)) : 600;

  const blocks: AdaptiveBlock[] = [
    {
      type: "timer",
      id: `calm-floor-winddown-${dateStamp}`,
      label: "Evening wind-down & meditation",
      durationSec,
      presetsSec: [300, 600, 900],
      style: "meditation",
      chime: true,
      logCompletion: true,
      image: {
        url: CALM_WATER_IMAGE,
        alt: "Still indigo twilight lake reflecting soft violet evening sky",
      },
    },
  ];

  return {
    id: `built-in-calm-floor-${dateStamp}`,
    title: "Evening wind-down & meditation",
    subtitle: "Built-in quiet ritual · your Feed Agent can customize this anytime",
    blocks,
    payload: { blocks },
  };
}
