// A Rocinante question in the Home feed with a field the card does not draw, so its Details has both columns (the
// "Not shown" list beside the "This card" rail from 900px), and an agent ID long enough to test the rail's width.
// Driven by test/home-feed-details-layout.e2e.test.ts (Clarissa, #711: the rail ran 170px under the list at 1280).
import { FeedViewEntries } from "@/feed/FeedView";
import type { HomeFeedEntry, HomeFeedSnapshot, HomeFeedSource } from "@/feed/feedStoreTypes";
import { syntheticRecord } from "@/feed/sitrep.fixtures";
import type { HarnessScreen } from "../screen";

function source(): HomeFeedSource {
  const record: Record<string, unknown> = { ...syntheticRecord("ask"), from: "Holden", title: "Seed the doc reviewer on tee?" };
  const cardId = `synthetic-ask-${String(record.id)}`;
  const owner = { answers: [], states: [], claimDecisions: [], threads: [], deliveries: [], heldNotes: [] };
  const entry = {
    source: { sourceId: "rocinante", agentDid: "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK", label: "Rocinante", output: { spaceId: "owner", database: "xyz.tinycloud.tinychat/feed/feed_output_rocinante" }, responses: { spaceId: "owner", database: "xyz.tinycloud.tinychat/feed/feed_responses_rocinante" } },
    state: {
      card: { cardId, revision: 1, issuanceId: "issuance-1", kind: "ask", needsResponse: true, title: String(record.title), body: String(record.body), urgency: 2, createdAt: String(record.createdAt),
        payload: { sitrep: { version: 1, record }, project: "doc-reviewer-seed", source: { label: "Rocinante board", ref: "xyz.tinycloud.rocinante/board/ask/doc-reviewer-seed-needs-host-or-production" }, reviewer: { host: "tee", attempts: 2 } } },
      response: null, acknowledgement: null, outcome: null,
    },
    view: { sourceId: "rocinante", cardId, revision: 1, issuanceId: "issuance-1" },
  } as unknown as HomeFeedEntry;
  const snapshot = { entries: [entry], settings: { defaultSelector: "needs-action" } } as unknown as HomeFeedSnapshot;
  const quiet = async () => {};
  return {
    async load() { return Object.assign(structuredClone(snapshot), { sitrep: structuredClone(owner) }); },
    async saveResponse(_entry: unknown, response: Record<string, unknown>) { return { ...response, sequence: 1 }; },
    saveOwnerState: quiet, saveHeldNote: quiet, markSeen: quiet, snooze: quiet, setDefaultSelector: quiet,
    subscribe() { return () => {}; },
  } as unknown as HomeFeedSource;
}

const BRIEF_MARKDOWN = [
  "## Background",
  "",
  "Review round `landing-teleport-r4` covers the 27-second Teleport animation and three landing-page tabs. Check the [interactive preview](https://explorer.tinycloud.xyz/review) before choosing.",
  "",
  "## Options & trade-offs",
  "",
  "- **Answer the round myself:** opens the review page so you can leave per-question notes.",
  "- **Ship it for review:** moves the change onto `main` for PR review without deploying live.",
  "- **Wait for now:** leaves the watcher running and keeps the branch on the agent's machine.",
  "",
  "## Verification",
  "",
  "All unit, lint and Playwright checks passed across desktop and phone viewports.",
].join("\n");

function briefAndLinksSource(): HomeFeedSource {
  const createdAt = new Date(Date.parse("2026-10-29T12:00:00.000Z") - 15 * 60_000).toISOString();
  const teleport: HomeFeedEntry = {
    source: {
      sourceId: "rocinante",
      agentDid: "did:key:lab-nimbus",
      label: "Nimbus",
      output: { spaceId: "owner", database: "xyz.tinycloud.tinychat/feed/feed_output_rocinante" },
      responses: { spaceId: "owner", database: "xyz.tinycloud.tinychat/feed/feed_responses_rocinante" },
    },
    state: {
      card: {
        cardId: "teleport-brief-card",
        revision: 1,
        issuanceId: "issuance-teleport-1",
        kind: "ask",
        needsResponse: true,
        title: "Ready to answer the Teleport review round?",
        body: [
          "- Do: Calls today. Briefs: [Veer](https://reports.synthetic-example.ts.net/brief-veer.html) · [cyber.Fund](https://reports.synthetic-example.ts.net/brief-cyberfund.html)",
          "- Do: Put Drive at explorer.tinycloud.xyz once ready.",
        ].join("\n"),
        urgency: 2,
        createdAt,
        choices: [
          { id: "self", label: "Answer the round myself" },
          { id: "ship", label: "Ship it for review" },
          { id: "wait", label: "Wait for now" },
        ],
        payload: {
          type: "review",
          priority: 1,
          summary: "Do: Calls today. Briefs: [Veer](https://reports.synthetic-example.ts.net/brief-veer.html) · [cyber.Fund](https://reports.synthetic-example.ts.net/brief-cyberfund.html)",
          brief: {
            title: "Ready to answer the Teleport review round?",
            markdown: BRIEF_MARKDOWN,
          },
        },
      },
      response: null,
      acknowledgement: null,
      outcome: null,
    },
    view: { sourceId: "rocinante", cardId: "teleport-brief-card", revision: 1, issuanceId: "issuance-teleport-1" },
  };
  const quiet = async () => {};
  return {
    async load() {
      return structuredClone({ entries: [teleport], historicalEntries: [], settings: { defaultSelector: "needs-action" as const } });
    },
    async saveResponse(_entry, response) { return { ...response, sequence: 1 }; },
    markSeen: quiet,
    snooze: quiet,
    setDefaultSelector: quiet,
    subscribe() { return () => {}; },
  };
}

export const homeFeedDetailsScreens: HarnessScreen[] = [
  { id: "home-feed-details", group: "homeFeedDetails", layout: "document", interactive: true, render: () => <FeedViewEntries realEntries={[]} source={source()} /> },
  { id: "home-feed-brief-links", group: "homeFeedDetails", layout: "document", interactive: true, render: () => <FeedViewEntries realEntries={[]} source={briefAndLinksSource()} /> },
];
