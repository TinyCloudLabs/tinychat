import { expect, test } from "bun:test";
import {
  ADAPTIVE_BLOCK_CATALOG,
  adaptiveCardBuilder,
  compileCardDsl,
  parseAdaptiveBlocks,
  parseCardDisplay,
  renderAgentBlockGuide,
  validateAdaptivePayload,
} from "./index";

const CAROUSEL_DSL = `
@window morning evening
@topic gene-keys
@slot reflection
@dedupe gk-22-daily

carousel "Gene Keys · Key 22" read="2 min" aspect=4:5
  cover "What happens when you give without keeping score?" image="https://images.tryjuice.ai/assets/gen_l1oPCfcRtDRuKhtzYGxZWA6_/0.jpg" alt="Twilight sky" spectrum="Dishonour -> Graciousness -> Grace" subtitle="Gene Keys · Key 22"
  figure "Grace meets tension without closing down" image="https://images.tryjuice.ai/assets/gen_l1oPCfcRtDRuKhtzYGxZWA6_/1.jpg" alt="Limestone arches" source="Study 22.2 · Kyoto" badge="Figure 1"
  points "How to bring Key 22 into today" kicker="Three meetings"
    1. "13:00 · Acme Review" | Offer your clearest judgement upfront.
    2. "14:30 · 1:1 with Sam" | Stay open when friction surfaces.
  quote "Offer what is yours to give." note="Opening your hand restores proportion." discuss="Unpack Key 22"
`;

test("compileCardDsl lowers concise DSL into validated display metadata and a 4-slide carousel", () => {
  const compiled = compileCardDsl(CAROUSEL_DSL);
  expect(compiled.ok).toBe(true);
  expect(compiled.diagnostics).toEqual([]);

  const payload = { dsl: CAROUSEL_DSL };
  const display = parseCardDisplay(payload);
  expect(display?.windows).toEqual(["morning", "evening"]);
  expect(display?.topic).toBe("gene-keys");
  expect(display?.dedupeKey).toBe("gk-22-daily");

  const blocks = parseAdaptiveBlocks(payload);
  expect(blocks).toHaveLength(1);
  expect(blocks[0]!.type).toBe("carousel");
  if (blocks[0]!.type === "carousel") {
    expect(blocks[0]!.slides).toHaveLength(4);
    expect(blocks[0]!.slides[0]!.kind).toBe("cover");
    expect(blocks[0]!.slides[1]!.kind).toBe("figure");
    expect(blocks[0]!.slides[2]!.kind).toBe("points");
    expect(blocks[0]!.slides[3]!.kind).toBe("quote");
  }
});

test("compileCardDsl reports line-numbered diagnostics with fixes on bad syntax", () => {
  const bad = `@bogus foo\nwidget "Nope"\n`;
  const result = compileCardDsl(bad);
  expect(result.ok).toBe(false);
  expect(result.diagnostics.map((d) => [d.line, d.code])).toEqual([
    [1, "UNKNOWN_DIRECTIVE"],
    [2, "UNKNOWN_BLOCK"],
  ]);
  expect(result.diagnostics.every((d) => !!d.fix)).toBe(true);
});

test("validateAdaptivePayload catches unknown blocks, short carousels, and unsafe image URLs", () => {
  const res = validateAdaptivePayload({
    blocks: [
      { type: "carousel", topic: "Too short", slides: [{ kind: "cover", headline: "Only one" }] },
      { type: "timer", id: "t1", label: "Calm", durationSec: 300, image: { url: "http://insecure.example/x.jpg", alt: "bad" } },
      { type: "mystery", foo: 1 },
    ],
  });
  expect(res.ok).toBe(false);
  const codes = res.diagnostics.map((d) => d.code);
  expect(codes).toContain("CAROUSEL_TOO_SHORT");
  expect(codes).toContain("BLOCKED_IMAGE_URL");
  expect(codes).toContain("UNKNOWN_BLOCK_TYPE");
});

test("adaptiveCardBuilder builds valid payloads cleanly", () => {
  const built = adaptiveCardBuilder()
    .windows("evening")
    .topic("meditation")
    .timer({
      id: "winddown",
      label: "Evening breathwork",
      durationSec: 600,
      presetsSec: [300, 600, 900],
      image: { url: "https://images.tryjuice.ai/assets/gen_l1oPCfcRtDRuKhtzYGxZWA6_/4.jpg", alt: "Twilight water" },
    })
    .build();

  const check = validateAdaptivePayload(built);
  expect(check.ok).toBe(true);
  expect(check.blocks).toHaveLength(1);
  expect(check.display?.windows).toEqual(["evening"]);
});

test("renderAgentBlockGuide stays synchronized with every entry in ADAPTIVE_BLOCK_CATALOG", () => {
  const guide = renderAgentBlockGuide();
  for (const entry of ADAPTIVE_BLOCK_CATALOG) {
    expect(guide).toContain(`\`${entry.type}\``);
    expect(guide).toContain(entry.label);
  }
});
