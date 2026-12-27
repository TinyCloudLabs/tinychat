import { expect, test } from "bun:test";
import { homeFeedKey, humanFeedReference, humanFeedReferenceIndex, ownerCardKey } from "./feedIdentity";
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

test("indexed display references preserve collisions, duplicate identities and a card outside the list", () => {
  const unique = entry("a", { cardId: "11111111-a", revision: 1, issuanceId: "aaaaaaaa-a" });
  const first = entry("a", { cardId: "22222222-a", revision: 1, issuanceId: "bbbbbbbb-a" });
  const second = entry("b", { cardId: "22222222-b", revision: 1, issuanceId: "bbbbbbbb-b" });
  const external = entry("c", { cardId: "11111111-c", revision: 1, issuanceId: "aaaaaaaa-c" });
  const entries = [unique, first, second, unique];
  const index = humanFeedReferenceIndex(entries);
  for (const candidate of [...entries, external]) {
    expect(humanFeedReference(candidate, entries, index)).toBe(humanFeedReference(candidate, entries));
  }
  expect(humanFeedReference(unique, entries, index)).toBe("F-11111111/1/aaaaaaaa");
  expect(humanFeedReference(second, entries, index)).toBe("b:22222222-b/1/bbbbbbbb-b");
  expect(humanFeedReference(external, entries, index)).toBe("c:11111111-c/1/aaaaaaaa-c");
});
