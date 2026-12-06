// Single-source component registry, invariants, and compiler-style pre-publish validator
// inspired by VibeStack's spec-first catalog and VibeLang's capability tiers & typed diagnostics.

import { compileCardDsl } from "./dsl";
import {
  cleanImageUrl,
  MAX_ADAPTIVE_BLOCKS,
  MAX_ADAPTIVE_BLOCKS_BYTES,
  MAX_CAROUSEL_SLIDES,
  parseAdaptiveBlocks,
  parseCardDisplay,
} from "./parse";
import {
  ADAPTIVE_BLOCK_TYPES,
  type AdaptiveBlock,
  type AdaptiveBlockType,
  type CardDisplayMeta,
} from "./types";

export type BlockCapabilityTier = "read_only" | "owner_action";

export interface BlockCatalogEntry {
  type: AdaptiveBlockType;
  label: string;
  tier: BlockCapabilityTier;
  summary: string;
  supportsImage: boolean;
  invariants: readonly string[];
  dslExample: string;
  jsonExample: Record<string, unknown>;
}

/**
 * Canonical registry of every Adaptive Block TinyCloud One renders.
 * Both the validator (`validateAdaptivePayload`) and agent documentation (`renderAgentBlockGuide`)
 * derive from this single catalog so agent instructions never drift from the renderer.
 */
export const ADAPTIVE_BLOCK_CATALOG: readonly BlockCatalogEntry[] = [
  {
    type: "carousel",
    label: "Visual Carousel",
    tier: "owner_action",
    summary: "Swipeable 1/N InstaXiv-style story deck combining cover art, figure images, numbered takeaways, and quotes.",
    supportsImage: true,
    invariants: [
      `2..${MAX_CAROUSEL_SLIDES} slides per carousel`,
      "Figure slides require a safe https:// image URL and caption",
      "Quote slide Discuss-with-Main button activates only for trusted owner agents",
    ],
    dslExample: `carousel "Gene Keys · Key 22" read="2 min"
  cover "What happens when you give without keeping score?" image="https://example.org/cover.jpg" spectrum="Dishonour -> Graciousness -> Grace" subtitle="Gene Keys · Key 22"
  figure "Grace meets tension without closing down" image="https://example.org/study.jpg" source="Study 22.2"
  points "How to bring Key 22 into today" kicker="Three meetings"
    1. "13:00 · Acme Review" | Offer clear judgement without keeping score.
    2. "14:30 · 1:1" | Meet friction without closing down.`,
    jsonExample: {
      type: "carousel",
      topic: "Gene Keys · Key 22",
      readTime: "2 min",
      slides: [
        { kind: "cover", headline: "What happens when you give without keeping score?", spectrum: { shadow: "Dishonour", gift: "Graciousness", siddhi: "Grace" } },
        { kind: "figure", image: { url: "https://example.org/study.jpg", alt: "Light across limestone arches" }, caption: "Grace meets tension without closing down" },
      ],
    },
  },
  {
    type: "excerpt",
    label: "Book / Reflection Excerpt",
    tier: "owner_action",
    summary: "Twilight-indigo reflection card with optional header photograph (falls back to generative pebble art), spectrum, quote, and Main chat handoff.",
    supportsImage: true,
    invariants: [
      "quote <= 1,200 chars, relevance <= 500 chars",
      "Optional image falls back to generative pebble art when omitted or blocked",
      "Discuss with Main activates only for trusted owner agents",
    ],
    dslExample: `excerpt "Gene Keys · Key 22" "Offer what is yours to give without keeping score." source="Gene Keys" spectrum="Dishonour -> Graciousness -> Grace" why="Three calls today ask for calm judgement." discuss="Reflect on Key 22"`,
    jsonExample: {
      type: "excerpt",
      source: "Gene Keys · Key 22",
      heading: "Key 22 (Life's Work)",
      spectrum: { shadow: "Dishonour", gift: "Graciousness", siddhi: "Grace" },
      quote: "Offer what is yours to give without keeping score.",
      relevance: "Three calls today ask for calm judgement.",
      chatPrompt: "Help me reflect on Key 22 before today's calls.",
    },
  },
  {
    type: "timer",
    label: "Meditation / Focus Timer",
    tier: "owner_action",
    summary: "Interactive countdown with optional twilight backdrop image, presets, soft bell chime, and quiet one-tap Log session.",
    supportsImage: true,
    invariants: [
      "durationSec clamped to 15..7200 (15s to 2h)",
      "Never auto-logs completion: only an explicit owner tap on Log session writes a feed.block_event",
      "Untrusted senders cannot write feed.block_event responses",
    ],
    dslExample: `timer "Evening wind-down" duration=10m presets=5m,10m,15m image="https://example.org/twilight.jpg"`,
    jsonExample: {
      type: "timer",
      id: "winddown-10m",
      label: "Evening wind-down",
      durationSec: 600,
      presetsSec: [300, 600, 900],
      chime: true,
      logCompletion: true,
    },
  },
  {
    type: "metrics",
    label: "Health / Stat Strip",
    tier: "read_only",
    summary: "2–3 column numeric stat grid with deltas, inline SVG sparklines, and optional morning banner photograph.",
    supportsImage: true,
    invariants: [
      "1..6 metric items per block",
      "Sparklines require 3..14 finite numbers",
    ],
    dslExample: `metrics "Sleep & morning brief" image="https://example.org/sunrise.jpg" caption="Recovery Good"
  - "Sleep" "7h 42m" delta="+34m vs 7d" tone=good spark=6.8,7.1,7.5,7.7
  - "HRV" "68 ms" spark=58,63,66,68`,
    jsonExample: {
      type: "metrics",
      title: "Sleep & morning brief",
      items: [{ label: "Sleep", value: "7h 42m", delta: "+34m vs 7d", tone: "good", sparkline: [6.8, 7.2, 7.7] }],
    },
  },
  {
    type: "schedule",
    label: "Day Schedule",
    tier: "read_only",
    summary: "Chronological agenda highlighting the current/next meeting with safe Join links.",
    supportsImage: false,
    invariants: [
      "1..12 items with HH:MM or ISO 8601 start times",
      "joinUrl must pass safeUrl and secret checks",
    ],
    dslExample: `schedule "Today's meetings"
  - 13:00 "Acme Contract Review" meta="Meet · 45m" join="https://meet.google.com/abc" status=next`,
    jsonExample: {
      type: "schedule",
      title: "Today's meetings",
      items: [{ start: "13:00", title: "Acme Contract Review", meta: "Meet · 45m", joinUrl: "https://meet.google.com/abc" }],
    },
  },
  {
    type: "digest",
    label: "Agent Rollup Digest",
    tier: "read_only",
    summary: "Collapsible multi-agent overnight summary with OK / Needs you / Watch pills and expandable details.",
    supportsImage: true,
    invariants: [
      "1..10 agent summary rows",
      "Optional cardRef jumps cleanly within the owner's feed",
    ],
    dslExample: `digest "Overnight from your agents"
  - "Holden" "2 threads need your reply" status=needs_you
  - "Mike Ops" "9 tasks closed" status=ok`,
    jsonExample: {
      type: "digest",
      title: "Overnight from your agents",
      items: [{ agent: "Holden", summary: "2 threads need your reply", status: "needs_you" }],
    },
  },
];

export interface PayloadDiagnostic {
  path: string;
  code: string;
  message: string;
  fix?: string;
}

export interface AdaptiveValidationResult {
  ok: boolean;
  display?: CardDisplayMeta;
  blocks: AdaptiveBlock[];
  diagnostics: PayloadDiagnostic[];
}

/**
 * Compiler-style pre-publish validator for agent card payloads (`payload.blocks` or `payload.dsl`).
 * Tells an agent the exact field path, invariant violated, and fix before publishing.
 */
export function validateAdaptivePayload(payload: unknown): AdaptiveValidationResult {
  const diagnostics: PayloadDiagnostic[] = [];
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return {
      ok: false,
      blocks: [],
      diagnostics: [{ path: "payload", code: "NOT_OBJECT", message: "payload must be a JSON object", fix: "Pass an object containing blocks or dsl." }],
    };
  }
  const rec = payload as Record<string, unknown>;

  if (typeof rec.dsl === "string" && rec.dsl.trim()) {
    const dslResult = compileCardDsl(rec.dsl);
    for (const d of dslResult.diagnostics) {
      diagnostics.push({ path: `dsl:${d.line}`, code: d.code, message: d.message, ...(d.fix ? { fix: d.fix } : {}) });
    }
  }

  const rawBlocks = Array.isArray(rec.blocks) ? rec.blocks : undefined;
  if (rawBlocks) {
    if (rawBlocks.length > MAX_ADAPTIVE_BLOCKS) {
      diagnostics.push({
        path: "payload.blocks",
        code: "TOO_MANY_BLOCKS",
        message: `Card has ${rawBlocks.length} blocks; max is ${MAX_ADAPTIVE_BLOCKS}`,
        fix: `Keep at most ${MAX_ADAPTIVE_BLOCKS} blocks per card.`,
      });
    }
    try {
      const size = JSON.stringify(rawBlocks).length;
      if (size > MAX_ADAPTIVE_BLOCKS_BYTES) {
        diagnostics.push({
          path: "payload.blocks",
          code: "PAYLOAD_TOO_LARGE",
          message: `payload.blocks is ${size} bytes (max ${MAX_ADAPTIVE_BLOCKS_BYTES})`,
          fix: "Shorten text or move long bodies into a carousel or linked brief.",
        });
      }
    } catch {
      diagnostics.push({ path: "payload.blocks", code: "UNSERIALIZABLE", message: "payload.blocks could not be serialized as JSON" });
    }

    rawBlocks.forEach((entry, index) => {
      const base = `payload.blocks[${index}]`;
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        diagnostics.push({ path: base, code: "INVALID_BLOCK", message: "Block must be an object with a type field" });
        return;
      }
      const b = entry as Record<string, unknown>;
      if (typeof b.type !== "string" || !(ADAPTIVE_BLOCK_TYPES as readonly string[]).includes(b.type)) {
        diagnostics.push({
          path: `${base}.type`,
          code: "UNKNOWN_BLOCK_TYPE",
          message: `Unknown block type "${String(b.type)}"`,
          fix: `Use one of: ${ADAPTIVE_BLOCK_TYPES.join(", ")}`,
        });
        return;
      }
      if (b.image !== undefined) {
        const imgUrl = typeof b.image === "string" ? b.image : (b.image as Record<string, unknown>)?.url;
        if (!cleanImageUrl(imgUrl)) {
          diagnostics.push({
            path: `${base}.image`,
            code: "BLOCKED_IMAGE_URL",
            message: "Image URL was rejected (must be a clean https:// URL with no secrets or blocked tracker params)",
            fix: "Use a clean https:// image URL without credentials or secret query tokens.",
          });
        }
      }
      if (b.type === "carousel") {
        const slides = Array.isArray(b.slides) ? b.slides : [];
        if (slides.length < 2) {
          diagnostics.push({
            path: `${base}.slides`,
            code: "CAROUSEL_TOO_SHORT",
            message: "Carousel requires at least 2 slides",
            fix: "Provide 2..12 slides (e.g. a cover slide plus figure/points/quote slides).",
          });
        }
      }
    });
  }

  const display = parseCardDisplay(payload);
  const blocks = parseAdaptiveBlocks(payload);
  if (rawBlocks && rawBlocks.length > 0 && blocks.length < Math.min(rawBlocks.length, MAX_ADAPTIVE_BLOCKS) && diagnostics.length === 0) {
    diagnostics.push({
      path: "payload.blocks",
      code: "BLOCK_DROPPED",
      message: `${rawBlocks.length - blocks.length} block(s) were dropped due to missing required fields or invalid values`,
      fix: "Check required fields in ADAPTIVE_BLOCK_CATALOG.",
    });
  }

  return {
    ok: diagnostics.length === 0,
    ...(display ? { display } : {}),
    blocks,
    diagnostics,
  };
}

/** Generates a compact, up-to-date agent guide straight from `ADAPTIVE_BLOCK_CATALOG`. */
export function renderAgentBlockGuide(): string {
  const sections = ADAPTIVE_BLOCK_CATALOG.map(
    (entry, idx) =>
      `### ${idx + 1}. \`${entry.type}\` — ${entry.label} (${entry.tier})\n` +
      `${entry.summary}\n` +
      `- Invariants: ${entry.invariants.join("; ")}.\n` +
      `- Compact DSL:\n\`\`\`text\n${entry.dslExample}\n\`\`\``,
  );

  return [
    "## Adaptive display, images & declarative card blocks",
    "",
    "Agents can publish either structured `payload.blocks` JSON (up to 6 blocks, 48 KiB max) or concise `payload.dsl` text using the exact component catalog below. Run `validateAdaptivePayload(payload)` before publishing to catch invalid fields or blocked image URLs with exact fixes.",
    "",
    "### Display routing (`payload.display` or `@` directives)",
    "- `@window morning | workday | evening | night`",
    "- `@topic <slug>` · `@slot <slug>` · `@tags a,b` · `@dedupe <key>` · `@notBefore <ISO-8601>`",
    "",
    "### Images (`image: { url, alt, caption?, credit?, fit? }`)",
    "- Use clean `https://` URLs with no credentials or secret tokens (checked by TinyCloud One's image privacy filter). Supported on `carousel` slides, `excerpt`, `timer`, `metrics`, and `digest`.",
    "",
    ...sections,
    "",
  ].join("\n");
}
