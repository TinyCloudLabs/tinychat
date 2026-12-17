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

test("humanFeedReference uses short refs when unique, full refs on collision, and matches indexed lookup", () => {
  const unique = entry("agent-a", { cardId: "11111111-aaaa", revision: 1, issuanceId: "aaaaaaaa-1111" });
  const collideA = entry("agent-a", { cardId: "22222222-xxxx", revision: 1, issuanceId: "bbbbbbbb-1111" });
  const collideB = entry("agent-b", { cardId: "22222222-yyyy", revision: 1, issuanceId: "bbbbbbbb-2222" });
  const duplicateSameKey = entry("agent-a", { cardId: "11111111-aaaa", revision: 1, issuanceId: "aaaaaaaa-1111" });
  const externalColliding = entry("agent-c", { cardId: "11111111-zzzz", revision: 1, issuanceId: "aaaaaaaa-9999" });
  const entries = [unique, collideA, collideB, duplicateSameKey];
  const index = humanFeedReferenceIndex(entries);

  expect(humanFeedReference(unique, entries)).toBe("F-11111111/1/aaaaaaaa");
  expect(humanFeedReference(unique, entries, index)).toBe("F-11111111/1/aaaaaaaa");
  expect(humanFeedReference(collideA, entries)).toBe("agent-a:22222222-xxxx/1/bbbbbbbb-1111");
  expect(humanFeedReference(collideA, entries, index)).toBe("agent-a:22222222-xxxx/1/bbbbbbbb-1111");
  expect(humanFeedReference(collideB, entries)).toBe("agent-b:22222222-yyyy/1/bbbbbbbb-2222");
  expect(humanFeedReference(collideB, entries, index)).toBe("agent-b:22222222-yyyy/1/bbbbbbbb-2222");
  // An entry outside `entries` whose short ref matches a different key in `entries` still disambiguates.
  expect(humanFeedReference(externalColliding, entries)).toBe("agent-c:11111111-zzzz/1/aaaaaaaa-9999");
  expect(humanFeedReference(externalColliding, entries, index)).toBe("agent-c:11111111-zzzz/1/aaaaaaaa-9999");
});

test("humanFeedReference scales linearly across 360 entries", () => {
  const entries = Array.from({ length: 360 }, (_, i) =>
    entry(`agent-${i % 6}`, {
      cardId: `card-${String(i).padStart(4, "0")}-long-id`,
      revision: 1,
      issuanceId: `iss-${String(i).padStart(4, "0")}-long-id`,
    }),
  );
  const start = performance.now();
  const refs = entries.map((item) => humanFeedReference(item, entries));
  const elapsedMs = performance.now() - start;
  expect(refs).toHaveLength(360);
  expect(refs[0]).toBe("F-card-000/1/iss-0000");
  // Colliding first-8-char prefixes ("card-000" matches 0000..0009) disambiguate cleanly.
  expect(refs[1]).toBe("F-card-000/1/iss-0001");
  expect(elapsedMs).toBeLessThan(100);
});

test("humanFeedReference WeakMap cache invalidates on same-length in-place replacement or card mutation", () => {
  const firstCard = { cardId: "33333333-aaaa", revision: 1, issuanceId: "cccccccc-1111" };
  const secondCard = { cardId: "44444444-bbbb", revision: 1, issuanceId: "dddddddd-1111" };
  const entries = [entry("agent-a", firstCard), entry("agent-b", secondCard)];

  // Prime cache: both short refs are unique.
  expect(humanFeedReference(entries[0]!, entries)).toBe("F-33333333/1/cccccccc");

  // Same-length in-place array replacement introducing a short-ref collision must bust the cache.
  entries[1] = entry("agent-b", { cardId: "33333333-zzzz", revision: 1, issuanceId: "cccccccc-9999" });
  expect(humanFeedReference(entries[0]!, entries)).toBe("agent-a:33333333-aaaa/1/cccccccc-1111");
  expect(humanFeedReference(entries[1]!, entries)).toBe("agent-b:33333333-zzzz/1/cccccccc-9999");

  // In-place card mutation removing the collision must also bust the cache.
  entries[1].state.card.cardId = "55555555-zzzz";
  expect(humanFeedReference(entries[0]!, entries)).toBe("F-33333333/1/cccccccc");
});
