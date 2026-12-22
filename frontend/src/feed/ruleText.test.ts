// The rule safety floor against the table it shares with the publisher (feed-publish-decision.mjs): which cards a rule may
// answer, for each part of the floor and for the ways a card's words can be written.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { FeedCard } from "@tinycloud/sdk-services/feed";
import { ruleFloorRefusal } from "./feedRules";
import { ruleTextRefusal, ruleWordsRefusal, RULE_TEXT_SOURCES } from "./ruleText";

const file = readFileSync(new URL("./ruleFloorCases.json", import.meta.url), "utf8");
interface Case { name: string; refusal: string | null; omit?: string[]; payload?: Record<string, unknown>; card?: Record<string, unknown>; choiceId?: string }
const table = JSON.parse(file) as { patterns: typeof RULE_TEXT_SOURCES; base: FeedCard; cards: Case[]; waits: Record<string, string[]>; passes: string[] };
const cardOf = ({ omit = [], payload, card }: Case): FeedCard => {
  const built = structuredClone(table.base);
  Object.assign(built, card);
  built.payload = { ...built.payload, ...payload } as FeedCard["payload"];
  for (const key of omit) delete (built.payload as Record<string, unknown>)[key];
  return built;
};

test("this is the table and these are the patterns the publisher is tested with", () => {
  // Changing either means changing the publisher's copy and its test in the same way.
  expect(createHash("sha256").update(file).digest("hex")).toBe("a4502a7f2eb7b48018e5329b1fdeddbc6f4cd3570eb1f411a4f7f16369e99219");
  expect(RULE_TEXT_SOURCES).toEqual(table.patterns);
});

describe("the floor", () => {
  for (const item of table.cards) test(item.name, () => {
    expect(ruleFloorRefusal(cardOf(item), item.choiceId ?? "ok") ?? null).toBe(item.refusal);
  });
});

// Words of one and two letters in no order, the same on every run.
const pieces = (count: number, seed = 7) => Array.from({ length: count }, () => {
  seed = (seed * 48271) % 2147483647;
  return "bcfgjkqvxz"[seed % 10]! + (seed % 3 ? "bcfgjkqvxz"[(seed >> 8) % 10] : "");
}).join(" ");

describe("the words of a card", () => {
  test("text about these acts keeps a card with the owner, however it is written", () => {
    const found = Object.entries(table.waits).flatMap(([refusal, texts]) => texts.map((text) => ({ text, refusal, found: ruleWordsRefusal(text) })));
    expect(found.filter((item) => item.found !== item.refusal)).toEqual([]);
    expect(found.length).toBeGreaterThan(150);
  });

  test("other text does not", () => {
    expect(table.passes.map((text) => ({ text, found: ruleWordsRefusal(text) })).filter((item) => item.found)).toEqual([]);
  });

  test("more text, or deeper, than a card holds is not checked, so the card waits", () => {
    const { base } = table;
    expect(ruleTextRefusal({ ...base, body: "word ".repeat(39_000) })).toBeUndefined();
    expect(ruleTextRefusal({ ...base, body: "word ".repeat(41_000) })).toBe("its text can't be checked");
    let deep: unknown = "fine";
    for (let level = 0; level < 20; level++) deep = [deep];
    expect(ruleTextRefusal({ ...base, payload: { ...base.payload, deep } })).toBe("its text can't be checked");
  });

  test("a card is read up to a fixed amount of words, over all its texts; past it, the card waits", () => {
    const { base } = table;
    const unreadable = "its text can't be checked";
    expect(ruleWordsRefusal(pieces(500))).toBeUndefined();
    expect(ruleWordsRefusal(pieces(2_500))).toBe(unreadable);
    expect(ruleWordsRefusal("n o w e ".repeat(9_000))).toBeUndefined();
    expect(ruleWordsRefusal("n o w e ".repeat(11_000))).toBe(unreadable);
    // Long everyday text passes, and one card's reading does not count for the next.
    const everyday = table.passes.filter((text) => /^[A-Z][a-z ]+\??$/.test(text)).join(". ");
    for (let card = 0; card < 5; card++) expect(ruleTextRefusal({ ...base, body: `${everyday}. `.repeat(40) })).toBeUndefined();
    // Texts that fit one by one, but not together.
    const texts = [1, 2, 3, 4].map((seed) => pieces(500, seed));
    for (const text of texts) expect(ruleTextRefusal({ ...base, body: text })).toBeUndefined();
    expect(ruleTextRefusal({ ...base, payload: { ...base.payload, details: texts } })).toBe(unreadable);
  });

  test("a long run of accent marks is read like any other text", () => {
    // Long enough to notice a slow reading, short enough that one still ends within seconds.
    const marks = "\u0301\u0316".repeat(30_000);
    const start = performance.now();
    expect(ruleWordsRefusal(`a${marks}`)).toBeUndefined();
    expect(ruleWordsRefusal(`d${marks}elete`)).toBe(ruleWordsRefusal("delete"));
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});
