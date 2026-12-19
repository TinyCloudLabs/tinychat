// Pure Pyramid-Principle structuring helpers for Feed cards.
// Splits a card body into a glanceable Layer 2 (lead + up to 3 supporting bullets,
// deduplicated against title/summary) and a folded Layer 3 (`more`) that unfolds
// progressively right above the decision.

export interface PyramidBodyParts {
  visible: string;
  more: string;
  moreLabel: string;
}

type LogicalBlock =
  | { kind: "rule"; text: string }
  | { kind: "heading"; text: string; headingText: string }
  | { kind: "label"; text: string; labelText: string }
  | { kind: "list"; text: string; items: string[] }
  | { kind: "code"; text: string }
  | { kind: "table"; text: string }
  | { kind: "paragraph"; text: string };

const RULE_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const HEADING_RE = /^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const TABLE_DIVIDER_RE = /^ *\|? *:?-+:? *(?:\| *:?-+:? *)*\|? *$/;
const LIST_ITEM_RE = /^( *)([-*•+]|\d{1,9}[.)])[ \t]+(.*)/;
const DETAILS_BOUNDARY_RE =
  /^(?:#{1,6}\s+|\*\*)?(?:details|technical details|full details|more details|background|references|appendix|verification|notes)\b/i;
const TECH_DETAILS_LABEL_RE = /^(?:technical details|verification|references|appendix)\b/i;
const STANDALONE_DETAILS_LABEL_RE =
  /^\*\*(?:details|technical details|full details|more details|background|references|appendix|verification|notes)\*\*(?:\s*\([^)]*\))?\s*:?\s*$/i;

const LEAD_PARAGRAPH_MAX_CHARS = 240;
const TWO_PARAGRAPH_MAX_CHARS = 320;
const MAX_VISIBLE_LIST_ITEMS = 3;
const TINY_OVERFLOW_MIN_CHARS = 40;

/** Normalizes text for duplicate title/summary/opener checks without altering displayed text. */
export function normalizeCompareText(text: string): string {
  return text
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.?!:]+$/g, "")
    .trim();
}

/** True when `summary` repeats `title` after stripping formatting, case, whitespace, and trailing punctuation. */
export function isDuplicateSummary(title?: string, summary?: string): boolean {
  if (!title?.trim() || !summary?.trim()) return false;
  const a = normalizeCompareText(title);
  const b = normalizeCompareText(summary);
  return a.length > 0 && a === b;
}

function parseLogicalBlocks(raw: string): LogicalBlock[] {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const blocks: LogicalBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }

    const fence = FENCE_RE.exec(line);
    if (fence) {
      const buf = [line];
      i++;
      while (i < lines.length) {
        buf.push(lines[i]!);
        const closed = lines[i]!.trimStart().startsWith(fence[1]!);
        i++;
        if (closed) break;
      }
      blocks.push({ kind: "code", text: buf.join("\n") });
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      blocks.push({ kind: "heading", text: line.trim(), headingText: heading[1]!.trim() });
      i++;
      continue;
    }

    if (RULE_RE.test(line)) {
      blocks.push({ kind: "rule", text: line.trim() });
      i++;
      continue;
    }

    if (STANDALONE_DETAILS_LABEL_RE.test(line.trim())) {
      const stripped = line.trim().replace(/^\*\*|\*\*(?=\s*\(|\s*:|\s*$)/g, "").replace(/\*\*/g, "").trim();
      blocks.push({ kind: "label", text: line.trim(), labelText: stripped });
      i++;
      continue;
    }

    if (line.includes("|") && i + 1 < lines.length && TABLE_DIVIDER_RE.test(lines[i + 1]!) && lines[i + 1]!.includes("-")) {
      const buf = [line, lines[i + 1]!];
      i += 2;
      while (i < lines.length && lines[i]!.trim() && lines[i]!.includes("|")) {
        buf.push(lines[i]!);
        i++;
      }
      blocks.push({ kind: "table", text: buf.join("\n") });
      continue;
    }

    if (LIST_ITEM_RE.test(line)) {
      const items: string[] = [];
      const buf: string[] = [];
      while (i < lines.length) {
        const cur = lines[i]!;
        if (!cur.trim()) break;
        const m = LIST_ITEM_RE.exec(cur);
        if (m) {
          items.push(cur);
          buf.push(cur);
          i++;
          continue;
        }
        // Continuation line indented under the current list item.
        if (cur.startsWith("  ") && buf.length > 0) {
          items[items.length - 1] = `${items[items.length - 1]}\n${cur}`;
          buf.push(cur);
          i++;
          continue;
        }
        break;
      }
      blocks.push({ kind: "list", text: buf.join("\n"), items });
      continue;
    }

    const buf = [line];
    i++;
    while (i < lines.length) {
      const cur = lines[i]!;
      if (
        !cur.trim()
        || FENCE_RE.test(cur)
        || HEADING_RE.test(cur)
        || RULE_RE.test(cur)
        || STANDALONE_DETAILS_LABEL_RE.test(cur.trim())
        || LIST_ITEM_RE.test(cur)
        || (cur.includes("|") && i + 1 < lines.length && TABLE_DIVIDER_RE.test(lines[i + 1]!) && lines[i + 1]!.includes("-"))
      ) {
        break;
      }
      buf.push(cur);
      i++;
    }
    blocks.push({ kind: "paragraph", text: buf.join("\n").trim() });
  }

  return blocks;
}

function isDetailsBoundary(block: LogicalBlock): boolean {
  if (block.kind === "rule") return true;
  if (block.kind === "heading") return DETAILS_BOUNDARY_RE.test(block.headingText);
  if (block.kind === "label") return DETAILS_BOUNDARY_RE.test(block.labelText);
  return false;
}

function labelForMore(moreBlocks: readonly LogicalBlock[], moreText: string, explicitBoundary: boolean): string {
  const first = moreBlocks[0];
  if (explicitBoundary && first) {
    const rawHeading =
      first.kind === "heading" ? first.headingText
        : first.kind === "label" ? first.labelText
          : "";
    if (TECH_DETAILS_LABEL_RE.test(rawHeading)) return "Technical details";
  }

  // Count list items if the folded overflow is primarily a list.
  const listBlocks = moreBlocks.filter((b): b is Extract<LogicalBlock, { kind: "list" }> => b.kind === "list");
  if (listBlocks.length > 0 && moreBlocks.every((b) => b.kind === "list")) {
    const count = listBlocks.reduce((sum, b) => sum + b.items.length, 0);
    if (count >= 2) return `More details · ${count} more points`;
  }

  if (moreText.trim().length > 0) return "More details";
  return "More details";
}

function isTinyOverflow(moreText: string): boolean {
  const trimmed = moreText.trim();
  if (!trimmed) return true;
  const nonEmptyLines = trimmed.split("\n").filter((l) => l.trim().length > 0).length;
  return trimmed.length < TINY_OVERFLOW_MIN_CHARS && nonEmptyLines < 2;
}

/**
 * Splits a card body into glanceable supporting facts (`visible`) and progressive
 * unfolding detail (`more`), preserving original Markdown for both halves.
 */
export function splitPyramidBody(
  body: string,
  context?: { title?: string; summary?: string },
): PyramidBodyParts {
  const trimmed = body.trim();
  if (!trimmed) return { visible: "", more: "", moreLabel: "More details" };

  let blocks = parseLogicalBlocks(trimmed);
  if (blocks.length === 0) return { visible: "", more: "", moreLabel: "More details" };

  // Drop a leading paragraph that merely repeats the card's title or summary.
  const first = blocks[0]!;
  if (
    first.kind === "paragraph"
    && (
      (context?.title && normalizeCompareText(first.text) === normalizeCompareText(context.title))
      || (context?.summary && normalizeCompareText(first.text) === normalizeCompareText(context.summary))
    )
  ) {
    blocks = blocks.slice(1);
  }
  if (blocks.length === 0) return { visible: "", more: "", moreLabel: "More details" };

  // Check for an explicit details boundary (`---`, `## Details`, `**Details**`, etc.).
  const boundaryIdx = blocks.findIndex(isDetailsBoundary);
  const headBlocks = boundaryIdx >= 0 ? blocks.slice(0, boundaryIdx) : blocks;
  let explicitTailBlocks = boundaryIdx >= 0 ? blocks.slice(boundaryIdx) : [];
  if (explicitTailBlocks[0]?.kind === "rule") {
    explicitTailBlocks = explicitTailBlocks.slice(1);
  }

  // Apply the glanceable cap to blocks before any explicit boundary.
  const visibleBlocks: LogicalBlock[] = [];
  const overflowBlocks: LogicalBlock[] = [];

  let seenList = false;
  let visibleParagraphCount = 0;
  let visibleParagraphChars = 0;
  let visibleListItems = 0;
  let overflowed = false;

  for (const block of headBlocks) {
    if (overflowed) {
      overflowBlocks.push(block);
      continue;
    }

    if (block.kind === "code" || block.kind === "table" || block.kind === "heading" || block.kind === "label") {
      if (visibleBlocks.length === 0 && block.kind === "heading") {
        // Don't leave the visible half completely blank if it starts with a non-details heading.
        visibleBlocks.push(block);
        continue;
      }
      overflowed = true;
      overflowBlocks.push(block);
      continue;
    }

    if (block.kind === "list") {
      const remaining = MAX_VISIBLE_LIST_ITEMS - visibleListItems;
      if (remaining <= 0) {
        overflowed = true;
        overflowBlocks.push(block);
        continue;
      }
      seenList = true;
      if (block.items.length <= remaining) {
        visibleBlocks.push(block);
        visibleListItems += block.items.length;
      } else {
        const keptItems = block.items.slice(0, remaining);
        const restItems = block.items.slice(remaining);
        visibleBlocks.push({ kind: "list", text: keptItems.join("\n"), items: keptItems });
        overflowBlocks.push({ kind: "list", text: restItems.join("\n"), items: restItems });
        visibleListItems += keptItems.length;
        overflowed = true;
      }
      continue;
    }

    if (block.kind === "paragraph") {
      const len = block.text.length;
      if (!seenList) {
        if (visibleParagraphCount === 0) {
          visibleBlocks.push(block);
          visibleParagraphCount = 1;
          visibleParagraphChars = len;
          continue;
        }
        // Without a list yet, allow up to 2 short paragraphs totaling <= 320 chars.
        if (
          visibleParagraphCount === 1
          && visibleParagraphChars <= LEAD_PARAGRAPH_MAX_CHARS
          && visibleParagraphChars + len <= TWO_PARAGRAPH_MAX_CHARS
        ) {
          visibleBlocks.push(block);
          visibleParagraphCount = 2;
          visibleParagraphChars += len;
          continue;
        }
      }
      overflowed = true;
      overflowBlocks.push(block);
    }
  }

  const allMoreBlocks = [...overflowBlocks, ...explicitTailBlocks];
  const explicitBoundary = explicitTailBlocks.length > 0;
  const visible = visibleBlocks.map((b) => b.text).join("\n\n").trim();
  const more = allMoreBlocks.map((b) => b.text).join("\n\n").trim();

  if (!more) {
    return { visible, more: "", moreLabel: "More details" };
  }

  // Tiny-overflow guard: avoid a silly disclosure toggle for a single tiny trailing line
  // unless the author explicitly placed a details boundary.
  if (!explicitBoundary && visible && isTinyOverflow(more)) {
    return {
      visible: headBlocks.map((b) => b.text).join("\n\n").trim(),
      more: "",
      moreLabel: "More details",
    };
  }

  return {
    visible,
    more,
    moreLabel: labelForMore(allMoreBlocks, more, explicitBoundary),
  };
}
