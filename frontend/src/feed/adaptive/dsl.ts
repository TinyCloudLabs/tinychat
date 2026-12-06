// VibeLang-inspired concise declarative DSL + fluent builder for agent-authored Adaptive Feed cards.
// Agents can publish either raw `payload.blocks` JSON OR a compact `payload.dsl` script that lowers
// deterministically to validated `payload.display` + `payload.blocks` with line-numbered diagnostics.

import type {
  AdaptiveBlock,
  AdaptiveImage,
  CardDisplayMeta,
  CarouselBlock,
  CarouselSlide,
  DigestBlock,
  ExcerptBlock,
  ExcerptSpectrum,
  MetricsBlock,
  ScheduleBlock,
  TimeWindowId,
  TimerBlock,
} from "./types";

export interface CardDslDiagnostic {
  line: number;
  code: string;
  message: string;
  fix?: string;
}

export interface CompiledCardDsl {
  ok: boolean;
  display?: Partial<CardDisplayMeta>;
  rawBlocks: Record<string, unknown>[];
  diagnostics: CardDslDiagnostic[];
}

/** Parses `key="quoted value"` or `key=bare` pairs and leading quoted positional args on one DSL line. */
function parseArgs(rest: string): { positional: string[]; attrs: Record<string, string> } {
  const positional: string[] = [];
  const attrs: Record<string, string> = {};
  let i = 0;
  const len = rest.length;

  const readQuoted = (): string => {
    const quote = rest[i]!;
    i++;
    let out = "";
    while (i < len && rest[i] !== quote) {
      if (rest[i] === "\\" && i + 1 < len) {
        i++;
        out += rest[i];
      } else {
        out += rest[i];
      }
      i++;
    }
    if (i < len && rest[i] === quote) i++;
    return out;
  };

  while (i < len) {
    while (i < len && /\s/.test(rest[i]!)) i++;
    if (i >= len) break;

    if (rest[i] === '"' || rest[i] === "'") {
      positional.push(readQuoted());
      continue;
    }

    // Check key=value
    const start = i;
    while (i < len && !/[\s=]/.test(rest[i]!)) i++;
    const token = rest.slice(start, i);
    if (i < len && rest[i] === "=") {
      i++;
      let val: string;
      if (i < len && (rest[i] === '"' || rest[i] === "'")) {
        val = readQuoted();
      } else {
        const vStart = i;
        while (i < len && !/\s/.test(rest[i]!)) i++;
        val = rest.slice(vStart, i);
      }
      attrs[token.toLowerCase()] = val;
    } else if (token) {
      positional.push(token);
    }
  }
  return { positional, attrs };
}

function parseSpectrumText(raw?: string): ExcerptSpectrum | undefined {
  if (!raw) return undefined;
  const parts = raw.split(/\s*(?:->|→)\s*/).map((s) => s.trim()).filter(Boolean);
  if (parts.length !== 3) return undefined;
  return { shadow: parts[0]!, gift: parts[1]!, siddhi: parts[2]! };
}

function parseImageAttr(attrs: Record<string, string>): AdaptiveImage | undefined {
  const url = attrs.image ?? attrs.img;
  if (!url) return undefined;
  return {
    url,
    alt: attrs.alt ?? "",
    ...(attrs.caption ? { caption: attrs.caption } : {}),
    ...(attrs.credit ? { credit: attrs.credit } : {}),
    ...(attrs.fit === "contain" || attrs.fit === "cover" ? { fit: attrs.fit } : {}),
  };
}

function parseDurationToSec(raw?: string): number | undefined {
  if (!raw) return undefined;
  const m = raw.trim().match(/^(\d+)(s|m|h)?$/i);
  if (!m) return undefined;
  const num = Number(m[1]);
  const unit = (m[2] ?? "s").toLowerCase();
  if (unit === "h") return num * 3600;
  if (unit === "m") return num * 60;
  return num;
}

/**
 * Compiles concise agent-friendly card DSL text into raw `display` + `blocks` payloads.
 * Supported headers: `@window`, `@topic`, `@slot`, `@tags`, `@dedupe`, `@notBefore`.
 * Supported blocks: `carousel`, `timer`, `metrics`, `schedule`, `excerpt`, `digest`.
 */
export function compileCardDsl(source: string): CompiledCardDsl {
  const diagnostics: CardDslDiagnostic[] = [];
  const display: Partial<CardDisplayMeta> = {};
  const rawBlocks: Record<string, unknown>[] = [];
  const lines = source.split(/\r?\n/);

  let activeBlock: Record<string, unknown> | null = null;
  let activePointsSlide: Record<string, unknown> | null = null;

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const rawLine = lines[idx]!;
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) continue;

    const indent = rawLine.length - rawLine.trimStart().length;

    // Top-level `@` display directives
    if (indent === 0 && trimmed.startsWith("@")) {
      const spaceIdx = trimmed.search(/\s/);
      const directive = (spaceIdx < 0 ? trimmed.slice(1) : trimmed.slice(1, spaceIdx)).toLowerCase();
      const val = spaceIdx < 0 ? "" : trimmed.slice(spaceIdx).trim();
      if (!val) {
        diagnostics.push({ line: lineNo, code: "EMPTY_DIRECTIVE", message: `@${directive} needs a value`, fix: `Add a value after @${directive}` });
        continue;
      }
      if (directive === "window" || directive === "windows") {
        display.windows = val.split(/[\s,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean) as TimeWindowId[];
      } else if (directive === "topic") {
        display.topic = val.toLowerCase();
      } else if (directive === "slot") {
        display.slot = val.toLowerCase();
      } else if (directive === "tags") {
        display.tags = val.split(/[\s,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
      } else if (directive === "dedupe" || directive === "dedupekey") {
        display.dedupeKey = val;
      } else if (directive === "notbefore") {
        display.notBefore = val;
      } else {
        diagnostics.push({
          line: lineNo,
          code: "UNKNOWN_DIRECTIVE",
          message: `Unknown directive @${directive}`,
          fix: "Use @window, @topic, @slot, @tags, @dedupe, or @notBefore",
        });
      }
      continue;
    }

    // Top-level block declarations
    if (indent === 0) {
      activePointsSlide = null;
      const spaceIdx = trimmed.search(/\s/);
      const keyword = (spaceIdx < 0 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
      const rest = spaceIdx < 0 ? "" : trimmed.slice(spaceIdx).trim();
      const { positional, attrs } = parseArgs(rest);
      const image = parseImageAttr(attrs);

      switch (keyword) {
        case "carousel": {
          const topic = positional[0] ?? attrs.topic;
          if (!topic) {
            diagnostics.push({ line: lineNo, code: "MISSING_TOPIC", message: "carousel requires a quoted topic", fix: 'carousel "Gene Keys · Key 22" read="2 min"' });
            activeBlock = null;
            continue;
          }
          activeBlock = {
            type: "carousel",
            topic,
            ...(attrs.read || attrs.readtime ? { readTime: attrs.read ?? attrs.readtime } : {}),
            ...(attrs.aspect ? { aspect: attrs.aspect } : {}),
            slides: [],
          };
          rawBlocks.push(activeBlock);
          break;
        }
        case "timer": {
          const label = positional[0] ?? attrs.label;
          const durationSec = parseDurationToSec(attrs.duration ?? positional[1]) ?? 600;
          const presetsSec = attrs.presets
            ? attrs.presets.split(",").map((p) => parseDurationToSec(p)).filter((n): n is number => n !== undefined)
            : undefined;
          if (!label) {
            diagnostics.push({ line: lineNo, code: "MISSING_LABEL", message: "timer requires a label", fix: 'timer "Evening breathwork" duration=10m presets=5m,10m,15m' });
            activeBlock = null;
            continue;
          }
          activeBlock = {
            type: "timer",
            id: attrs.id ?? label.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 48),
            label,
            durationSec,
            ...(presetsSec?.length ? { presetsSec } : {}),
            ...(attrs.style ? { style: attrs.style } : {}),
            chime: attrs.chime !== "false",
            logCompletion: attrs.log !== "false",
            ...(image ? { image } : {}),
          };
          rawBlocks.push(activeBlock);
          break;
        }
        case "metrics": {
          activeBlock = {
            type: "metrics",
            ...(positional[0] ? { title: positional[0] } : {}),
            ...(attrs.summary ? { summary: attrs.summary } : {}),
            ...(image ? { image } : {}),
            items: [],
          };
          rawBlocks.push(activeBlock);
          break;
        }
        case "schedule": {
          activeBlock = {
            type: "schedule",
            ...(positional[0] ? { title: positional[0] } : {}),
            items: [],
          };
          rawBlocks.push(activeBlock);
          break;
        }
        case "digest": {
          activeBlock = {
            type: "digest",
            ...(positional[0] ? { title: positional[0] } : {}),
            ...(image ? { image } : {}),
            items: [],
          };
          rawBlocks.push(activeBlock);
          break;
        }
        case "excerpt": {
          const heading = positional[0] ?? attrs.heading;
          const quote = positional[1] ?? attrs.quote;
          const spectrum = parseSpectrumText(attrs.spectrum);
          if (!heading || !quote) {
            diagnostics.push({ line: lineNo, code: "EXCERPT_FIELDS", message: "excerpt requires heading and quote", fix: 'excerpt "Key 22" "Quote..." source="Gene Keys"' });
            activeBlock = null;
            continue;
          }
          activeBlock = {
            type: "excerpt",
            source: attrs.source ?? heading,
            heading,
            quote,
            ...(spectrum ? { spectrum } : {}),
            ...(attrs.why || attrs.relevance ? { relevance: attrs.why ?? attrs.relevance } : {}),
            ...(attrs.passage || attrs.body ? { expandableBody: attrs.passage ?? attrs.body } : {}),
            ...(attrs.discuss || attrs.chatprompt ? { chatPrompt: attrs.discuss ?? attrs.chatprompt } : {}),
            ...(image ? { image } : {}),
          };
          rawBlocks.push(activeBlock);
          break;
        }
        default: {
          diagnostics.push({
            line: lineNo,
            code: "UNKNOWN_BLOCK",
            message: `Unknown block "${keyword}"`,
            fix: "Supported blocks: carousel, timer, metrics, schedule, excerpt, digest",
          });
          activeBlock = null;
        }
      }
      continue;
    }

    // Indented child items inside an active block
    if (!activeBlock) {
      diagnostics.push({ line: lineNo, code: "ORPHAN_LINE", message: "Indented line has no parent block", fix: "Declare a block (carousel, metrics, schedule, digest) at column 0 first." });
      continue;
    }

    const blockType = activeBlock.type;

    if (blockType === "carousel") {
      const slides = activeBlock.slides as Record<string, unknown>[];
      // Numbered point item under a `points` slide: `1. "Heading" | Body text`
      const pointMatch = trimmed.match(/^\d+[.)]\s+(.*)$/);
      if (pointMatch && activePointsSlide) {
        const parts = pointMatch[1]!.split("|");
        const headRaw = parts[0]?.trim().replace(/^["']|["']$/g, "") ?? "";
        const bodyRaw = parts.slice(1).join("|").trim();
        if (headRaw && bodyRaw) {
          (activePointsSlide.items as { heading: string; body: string }[]).push({ heading: headRaw, body: bodyRaw });
        } else {
          diagnostics.push({ line: lineNo, code: "POINT_SYNTAX", message: 'Point item needs "Heading" | Body', fix: '1. "Acme Review" | Offer clear judgement upfront.' });
        }
        continue;
      }

      activePointsSlide = null;
      const spaceIdx = trimmed.search(/\s/);
      const kind = (spaceIdx < 0 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
      const rest = spaceIdx < 0 ? "" : trimmed.slice(spaceIdx).trim();
      const { positional, attrs } = parseArgs(rest);
      const image = parseImageAttr(attrs);

      if (kind === "cover") {
        const spectrum = parseSpectrumText(attrs.spectrum);
        slides.push({
          kind: "cover",
          headline: positional[0] ?? attrs.headline ?? "",
          ...(attrs.subtitle ? { subtitle: attrs.subtitle } : {}),
          ...(attrs.stat ? { heroStat: attrs.stat } : {}),
          ...(attrs.statlabel ? { heroStatLabel: attrs.statlabel } : {}),
          ...(spectrum ? { spectrum } : {}),
          ...(image ? { image } : {}),
          ...(attrs.footer ? { footer: attrs.footer } : {}),
        });
      } else if (kind === "figure") {
        slides.push({
          kind: "figure",
          caption: positional[0] ?? attrs.caption ?? "",
          ...(image ? { image } : {}),
          ...(attrs.source ? { source: attrs.source } : {}),
          ...(attrs.badge ? { badge: attrs.badge } : {}),
        });
      } else if (kind === "points") {
        const slide: Record<string, unknown> = {
          kind: "points",
          title: positional[0] ?? attrs.title ?? "",
          ...(attrs.kicker ? { kicker: attrs.kicker } : {}),
          items: [],
        };
        slides.push(slide);
        activePointsSlide = slide;
      } else if (kind === "quote") {
        slides.push({
          kind: "quote",
          quote: positional[0] ?? attrs.quote ?? "",
          ...(attrs.note ? { note: attrs.note } : {}),
          ...(attrs.footer ? { footer: attrs.footer } : {}),
          ...(attrs.discuss || attrs.chatprompt ? { chatPrompt: attrs.discuss ?? attrs.chatprompt } : {}),
        });
      } else {
        diagnostics.push({ line: lineNo, code: "UNKNOWN_SLIDE", message: `Unknown carousel slide "${kind}"`, fix: "Use cover, figure, points, or quote" });
      }
      continue;
    }

    if (blockType === "metrics") {
      const { positional, attrs } = parseArgs(trimmed.replace(/^-\s+/, ""));
      const sparkline = attrs.spark
        ? attrs.spark.split(",").map(Number).filter(Number.isFinite)
        : undefined;
      if (positional[0] && positional[1]) {
        (activeBlock.items as Record<string, unknown>[]).push({
          label: positional[0],
          value: positional[1],
          ...(attrs.delta ? { delta: attrs.delta } : {}),
          ...(attrs.tone ? { tone: attrs.tone } : {}),
          ...(sparkline?.length ? { sparkline } : {}),
        });
      } else {
        diagnostics.push({ line: lineNo, code: "METRIC_SYNTAX", message: 'Metric row needs "Label" "Value"', fix: '- "Sleep" "7h 42m" delta="+34m vs 7d" tone=good' });
      }
      continue;
    }

    if (blockType === "schedule") {
      const { positional, attrs } = parseArgs(trimmed.replace(/^-\s+/, ""));
      if (positional[0] && positional[1]) {
        (activeBlock.items as Record<string, unknown>[]).push({
          start: positional[0],
          title: positional[1],
          ...(attrs.end ? { end: attrs.end } : {}),
          ...(attrs.meta ? { meta: attrs.meta } : {}),
          ...(attrs.join ? { joinUrl: attrs.join } : {}),
          ...(attrs.status ? { status: attrs.status } : {}),
        });
      } else {
        diagnostics.push({ line: lineNo, code: "SCHEDULE_SYNTAX", message: 'Schedule row needs start time and "Title"', fix: '- 13:00 "Acme Review" meta="Meet · 45m" status=next' });
      }
      continue;
    }

    if (blockType === "digest") {
      const { positional, attrs } = parseArgs(trimmed.replace(/^-\s+/, ""));
      if (positional[0] && positional[1]) {
        (activeBlock.items as Record<string, unknown>[]).push({
          agent: positional[0],
          summary: positional[1],
          ...(attrs.status ? { status: attrs.status } : {}),
          ...(attrs.detail ? { detail: attrs.detail } : {}),
        });
      } else {
        diagnostics.push({ line: lineNo, code: "DIGEST_SYNTAX", message: 'Digest row needs "Agent" "Summary"', fix: '- "Holden" "2 threads need reply" status=needs_you' });
      }
      continue;
    }
  }

  return {
    ok: diagnostics.length === 0,
    ...(Object.keys(display).length > 0 ? { display } : {}),
    rawBlocks,
    diagnostics,
  };
}

/** Fluent TypeScript builder for Curator agents to compose validated Adaptive Feed payloads cleanly. */
export function adaptiveCardBuilder() {
  const display: CardDisplayMeta = {};
  const blocks: AdaptiveBlock[] = [];

  const api = {
    windows(...windows: TimeWindowId[]) {
      display.windows = windows;
      return api;
    },
    topic(topic: string) {
      display.topic = topic;
      return api;
    },
    slot(slot: string) {
      display.slot = slot;
      return api;
    },
    dedupe(dedupeKey: string) {
      display.dedupeKey = dedupeKey;
      return api;
    },
    carousel(topic: string, slides: CarouselSlide[], opts?: { readTime?: string; aspect?: CarouselBlock["aspect"] }) {
      blocks.push({ type: "carousel", topic, slides, ...opts });
      return api;
    },
    timer(block: Omit<TimerBlock, "type">) {
      blocks.push({ type: "timer", ...block });
      return api;
    },
    metrics(block: Omit<MetricsBlock, "type">) {
      blocks.push({ type: "metrics", ...block });
      return api;
    },
    schedule(block: Omit<ScheduleBlock, "type">) {
      blocks.push({ type: "schedule", ...block });
      return api;
    },
    excerpt(block: Omit<ExcerptBlock, "type">) {
      blocks.push({ type: "excerpt", ...block });
      return api;
    },
    digest(block: Omit<DigestBlock, "type">) {
      blocks.push({ type: "digest", ...block });
      return api;
    },
    build(): { display?: CardDisplayMeta; blocks: AdaptiveBlock[] } {
      return {
        ...(Object.keys(display).length > 0 ? { display } : {}),
        blocks,
      };
    },
  };
  return api;
}
