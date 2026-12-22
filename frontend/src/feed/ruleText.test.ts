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
  expect(createHash("sha256").update(file).digest("hex")).toBe("f70e3d3ce777b2133a24445959a91050b45dde0cc9ec2e766b9ee94b4e2a020a");
  expect(RULE_TEXT_SOURCES).toEqual(table.patterns);
});

describe("the floor", () => {
  for (const item of table.cards) test(item.name, () => {
    expect(ruleFloorRefusal(cardOf(item), item.choiceId ?? "ok") ?? null).toBe(item.refusal);
  });
});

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
});
