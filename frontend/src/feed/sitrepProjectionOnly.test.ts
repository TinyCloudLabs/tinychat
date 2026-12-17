import { expect, test } from "bun:test";
import {
  createSitrepProjectionIndex,
  emptySitrepOwnerData,
  projectSitrepCard,
  type BoardRecord,
  type SitrepOwnerData,
} from "@tinyboilerplate/core/feed/sitrep";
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
});

test("indexed projectSitrepCard matches unindexed projection across all record kinds and scales linearly at 120 records", () => {
  const records: BoardRecord[] = Array.from({ length: 120 }, (_, i) => {
    const template = FROZEN_SITREP_RECORDS[i % FROZEN_SITREP_RECORDS.length]!;
    const id = template.kind === "claim" ? `T-${String(i).padStart(3, "0")}` : `${String(template.kind)}-${i}`;
    const base = {
      ...structuredClone(template),
      id,
      title: `Typed ${i}`,
      createdAt: "2026-12-03T10:00:00Z",
      updatedAt: "2026-12-03T10:00:00Z",
    } as Record<string, unknown>;
    if ("context" in template) base.context = SITREP_CONTEXT;
    // Fold every second approval into the preceding ask so askParts / foldedApprovalById are exercised.
    if (template.kind === "approval" && i % 2 === 0) {
      delete base.approvalKind;
      base.approvalType = "secret";
      base.name = `SYNTHETIC_SECRET_${i}`;
      base.url = `https://secrets.tinycloud.xyz/request?name=SYNTHETIC_SECRET_${i}`;
      base.forAsk = { id: `ask-${i - 2}` };
    }
    return base as BoardRecord;
  });
  const owner: SitrepOwnerData = emptySitrepOwnerData();
  const start = performance.now();
  const index = createSitrepProjectionIndex(records, owner, NOW);
  const indexed = records.map((record) => projectSitrepCard(record, records, owner, NOW, index));
  const indexedMs = performance.now() - start;

  for (let i = 0; i < records.length; i += 1) {
    expect(indexed[i]).toEqual(projectSitrepCard(records[i]!, records, owner, NOW));
  }
  expect(indexedMs).toBeLessThan(150);

  // Full typedContexts over 120 valid entries in a single source group also stays linear and fast.
  const entries: HomeFeedEntry[] = records.map((record, i) => ({
    source: {
      sourceId: "agent-bulk",
      agentDid: "did:key:agent-bulk",
      label: "agent-bulk",
      output: { spaceId: "s", database: "xyz.tinycloud.tinychat/feed_output_agent-bulk" },
      responses: { spaceId: "s", database: "xyz.tinycloud.tinychat/feed_responses_agent-bulk" },
    },
    state: {
      card: {
        cardId: `bulk-${i}`,
        revision: 1,
        issuanceId: `iss-bulk-${i}`,
        kind: record.kind,
        needsResponse: i % 2 === 0,
        title: `Typed ${i}`,
        body: "",
        urgency: 1,
        createdAt: "2026-12-03T10:00:00Z",
        payload: { sitrep: { version: 1, record } },
      },
      response: null,
      acknowledgement: null,
      outcome: null,
    },
    view: { sourceId: "agent-bulk", cardId: `bulk-${i}`, revision: 1, issuanceId: `iss-bulk-${i}` },
  } as HomeFeedEntry));
  const ctxStart = performance.now();
  const lookup = typedContexts(entries, undefined, NOW);
  const ctxMs = performance.now() - ctxStart;
  const resolvedCount = entries.filter((item) => Boolean(lookup(item))).length;
  expect(resolvedCount).toBe(120);
  expect(lookup(entries[0]!)).toBeDefined();
  expect(lookup(entries[119]!)).toBeDefined();
  expect(ctxMs).toBeLessThan(250);
});
