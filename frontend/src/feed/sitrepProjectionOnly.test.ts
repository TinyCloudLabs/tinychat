import { expect, test } from "bun:test";
import { typedContexts } from "./sitrepProjection";
import { FROZEN_SITREP_RECORDS, SITREP_CONTEXT } from "./sitrep.fixtures";
import type { HomeFeedEntry } from "./feedStoreTypes";

// Fix C (feed-perf-root-cause.md): asking typedContexts for one entry's group gives that entry exactly the context the
// full call gives it.
const NOW = Date.parse("2026-12-03T12:00:00Z");
function typed(i: number, sourceId: string, modelScope?: string, valid = true): HomeFeedEntry {
  const template = FROZEN_SITREP_RECORDS[i % FROZEN_SITREP_RECORDS.length]!;
  const record = { ...structuredClone(template), id: `${String(template.kind)}-${i}`, title: `Typed ${i}`, context: SITREP_CONTEXT,
    createdAt: "2026-12-03T10:00:00Z", updatedAt: "2026-12-03T10:00:00Z" } as Record<string, unknown>;
  const cardId = `typed-${i}`;
  return {
    source: { sourceId, agentDid: `did:key:${sourceId}`, label: sourceId,
      output: { spaceId: "s", database: `xyz.tinycloud.tinychat/feed_output_${sourceId}` },
      responses: { spaceId: "s", database: `xyz.tinycloud.tinychat/feed_responses_${sourceId}` } },
    ...(modelScope ? { modelScope } : {}),
    state: { card: { cardId, revision: 1, issuanceId: `iss-${cardId}`, kind: String(template.kind), needsResponse: i % 2 === 0, title: `Typed ${i}`, body: "", urgency: 1,
      createdAt: "2026-12-03T10:00:00Z", payload: { sitrep: valid ? { version: 1, record } : { version: 1, record: { kind: template.kind } } } },
      response: null, acknowledgement: null, outcome: null },
    view: { sourceId, cardId, revision: 1, issuanceId: `iss-${cardId}` },
  } as HomeFeedEntry;
}

test("one entry's group, asked for alone, matches the full projection for every entry", () => {
  const entries = [
    ...Array.from({ length: 8 }, (_, i) => typed(i, "agent-a")),
    ...Array.from({ length: 6 }, (_, i) => typed(10 + i, "agent-b", "scope-1")),
    ...Array.from({ length: 4 }, (_, i) => typed(20 + i, "agent-c", "scope-1")),
    typed(30, "agent-d"), typed(31, "agent-d", undefined, false),
  ];
  const full = typedContexts(entries, undefined, NOW);
  let withContext = 0;
  for (const entry of entries) {
    const alone = typedContexts(entries, undefined, NOW, entry)(entry);
    expect(alone).toEqual(full(entry));
    if (alone) withContext += 1;
  }
  expect(withContext).toBeGreaterThanOrEqual(8);
  // Other groups are not built when one entry is asked for.
  expect(typedContexts(entries, undefined, NOW, entries[0])(entries[8]!)).toBeUndefined();
  // Nor are the other cards of its own group: a History revision costs one projection, not one per card.
  expect(full(entries[1]!)).toBeDefined();
  expect(typedContexts(entries, undefined, NOW, entries[0])(entries[1]!)).toBeUndefined();
});
