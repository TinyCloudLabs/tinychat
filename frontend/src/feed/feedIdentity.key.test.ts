import { expect, test } from "bun:test";
import { homeFeedKey, ownerCardKey } from "./feedIdentity";
import type { HomeFeedEntry } from "./feedStoreTypes";

const entry = (sourceId: string, card: Record<string, unknown>) => ({ source: { sourceId }, state: { card } }) as unknown as HomeFeedEntry;

test("homeFeedKey is the owner card key, kept per card object and remade when any of its four parts changes", () => {
  const card = { cardId: "c", revision: 1, issuanceId: "i1" };
  const first = entry("agent", card);
  expect(homeFeedKey(first)).toBe(ownerCardKey("agent", card as never));
  expect(homeFeedKey(first)).toBe(JSON.stringify(["agent", "c", 1, "i1"]));
  // The same card object under another source, or edited in place, never gets the old key.
  expect(homeFeedKey(entry("other", card))).toBe(JSON.stringify(["other", "c", 1, "i1"]));
  card.revision = 2;
  expect(homeFeedKey(first)).toBe(JSON.stringify(["agent", "c", 2, "i1"]));
  card.issuanceId = "i2";
  expect(homeFeedKey(first)).toBe(JSON.stringify(["agent", "c", 2, "i2"]));
  card.cardId = "d";
  expect(homeFeedKey(first)).toBe(JSON.stringify(["agent", "d", 2, "i2"]));
});
