import { expect, test } from "bun:test";
import { MotionGlobalConfig } from "motion/react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { installDom } from "@/test/dom";
import { HomeFeedEntries } from "../HomeFeedEntries";
import { saveFeedViewMode } from "../feedViewMode";
import type { HomeFeedEntry, HomeFeedSource } from "../feedStoreTypes";

function card(sourceId: string, cardId: string, title: string, blocks: unknown[] = []): HomeFeedEntry {
  const view = { sourceId, cardId, revision: 1, issuanceId: `issued-${sourceId}-${cardId}` };
  return {
    view,
    source: {
      sourceId, agentDid: `did:key:${sourceId}`, label: sourceId,
      output: { spaceId: "test", database: `feed_output_${sourceId}` },
      responses: { spaceId: "test", database: `feed_responses_${sourceId}` },
    },
    state: {
      card: { ...view, title, payload: { blocks }, kind: "update", body: "", urgency: 1, needsResponse: false, createdAt: new Date().toISOString() },
      response: null, acknowledgement: null, outcome: null,
    },
  };
}

test("a live digest opens the correct agent's card and has no inert links to itself or missing cards", async () => {
  const restore = installDom();
  saveFeedViewMode("compact");
  window.innerWidth = 800;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  MotionGlobalConfig.skipAnimations = true;
  const entries = [
    card("digest", "overview", "Summary", [{
      type: "digest",
      items: [
        { agent: "Second", summary: "Ready", cardRef: { sourceId: "second", cardId: "update" } },
        { agent: "Missing", summary: "Removed", cardRef: { sourceId: "missing", cardId: "update" } },
        { agent: "Digest", summary: "Self", cardRef: { sourceId: "digest", cardId: "overview" } },
      ],
    }]),
    card("first", "update", "Other source"),
    card("second", "update", "Intended card"),
  ];
  const source: HomeFeedSource = {
    load: async () => ({ entries, settings: { defaultSelector: "both" } }),
    async saveResponse() { throw new Error("Navigation must not answer a card"); },
    async markSeen() {}, async snooze() {}, async setDefaultSelector() {},
    subscribe() { return () => {}; },
  };
  try {
    await act(async () => root.render(<MemoryRouter><HomeFeedEntries source={source} adaptive={{ enabled: true }} /></MemoryRouter>));
    const row = host.querySelector<HTMLButtonElement>('li[data-card-key*="overview"] button[data-card-row]')!;
    await act(async () => row.click());
    const digest = host.querySelector<HTMLElement>('[data-adaptive-block="digest"]')!;
    expect(digest.textContent?.match(/Card unavailable/g)).toHaveLength(2);
    const links = [...digest.querySelectorAll("button")].filter(button => button.textContent === "Open");
    expect(links).toHaveLength(1);
    await act(async () => links[0]!.click());
    expect(host.querySelector('li[data-card-key*="second"] article h2')?.textContent).toBe("Intended card");
    expect(host.querySelector('li[data-card-key*="first"] article')?.textContent).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    MotionGlobalConfig.skipAnimations = false;
    host.remove();
    restore();
  }
});
