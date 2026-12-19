import { afterEach, beforeEach, expect, mock, setSystemTime, test } from "bun:test";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { installDom } from "@/test/dom";
import { BriefSheetHost, PyramidBrief } from "./BriefButton";
import { CardBody, PyramidBody } from "./cardKit";
import { CardConversation } from "./CardConversation";
import { HomeCardView } from "./FeedView";
import type { HomeFeedEntry, HomeFeedSource } from "./feedStoreTypes";
import { isDuplicateSummary, normalizeCompareText, splitPyramidBody } from "./pyramidCard";
import { SitrepCard } from "./SitrepCard";
import { SITREP_CONTEXT, SITREP_NOW, syntheticRecord } from "./sitrep.fixtures";
import { OPENKEY_ONE_TAP_VALID_RECORD } from "./sitrep.conformance";
import { typedContexts } from "./sitrepProjection";

mock.module("../components/ui/responsive-sheet", () => ({
  ResponsiveSheet: (props: { open: boolean; title: ReactNode; children?: ReactNode }) =>
    props.open ? <div role="dialog" aria-label="sheet"><h2>{props.title}</h2>{props.children}</div> : null,
  ResponsiveSheetBody: (props: { children?: ReactNode }) => <div>{props.children}</div>,
}));

let restore: (() => void) | undefined;
const roots = new Set<Root>();

beforeEach(() => {
  setSystemTime(new Date(SITREP_NOW));
});

afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
  restore?.();
  restore = undefined;
  setSystemTime();
});

const follows = (a: Node, b: Node) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

test("normalizeCompareText and isDuplicateSummary detect repeated titles and summaries", () => {
  expect(normalizeCompareText("  **Lower** weekly `goal`? ")).toBe("lower weekly goal");
  expect(isDuplicateSummary("Ship the update?", "ship the update.")).toBe(true);
  expect(isDuplicateSummary("Ship the update?", "Ship it now to unblock mobile testing.")).toBe(false);
  expect(isDuplicateSummary("", "Summary text")).toBe(false);
});

test("splitPyramidBody folds explicit details boundaries and drops duplicate opener paragraphs", () => {
  const body = [
    "Lower next week's weight goal?",
    "",
    "- **Recommendation:** Move target to 81.5 kg.",
    "- **Evidence:** Under 82 kg all four mornings.",
    "- **Fallback:** Stays at 82 kg if skipped.",
    "",
    "---",
    "**Details**",
    "- Readings: 81.9, 81.7, 81.6, and 81.4 kg.",
  ].join("\n");

  const split = splitPyramidBody(body, { title: "Lower next week's weight goal?" });
  expect(split.visible).not.toContain("Lower next week's weight goal?");
  expect(split.visible).toContain("Move target to 81.5 kg");
  expect(split.more).toContain("Readings: 81.9, 81.7, 81.6, and 81.4 kg.");
  expect(split.more).not.toMatch(/^---/);
  expect(split.moreLabel).toBe("More details");

  const tech = splitPyramidBody("Summary point.\n\n## Technical details\n- Commit log and benchmarks.\n- Extra timing lines.");
  expect(tech.visible).toBe("Summary point.");
  expect(tech.moreLabel).toBe("Technical details");
});

test("splitPyramidBody caps glanceable bullets at 3 and avoids folding tiny overflows", () => {
  const sixBullets = [
    "- Point one explains the primary outcome clearly.",
    "- Point two adds the user impact and timing.",
    "- Point three states the recommended path.",
    "- Point four provides extra supporting measurement.",
    "- Point five lists historical context from last week.",
    "- Point six shares secondary notes for later review.",
  ].join("\n");
  const split = splitPyramidBody(sixBullets);
  expect(split.visible.split("\n")).toHaveLength(3);
  expect(split.more.split("\n")).toHaveLength(3);
  expect(split.moreLabel).toBe("More details · 3 more points");

  const tinyOverflow = [
    "- Point one explains the primary outcome.",
    "- Point two adds user impact.",
    "- Point three states the recommendation.",
    "- Note: tiny.",
  ].join("\n");
  const kept = splitPyramidBody(tinyOverflow);
  expect(kept.more).toBe("");
  expect(kept.visible).toContain("Note: tiny.");
});

test("CardBody formats safe inline bold/italic/code/ordered lists while CardConversation keeps reply asterisks literal", () => {
  const bodyHtml = renderToStaticMarkup(
    <CardBody text={"1. **First** step uses `foo_bar` and *care*.\n2. Check [Docs](https://docs.tinycloud.xyz) and <script>x</script>."} />,
  );
  expect(bodyHtml).toContain("<ol");
  expect(bodyHtml).toContain("<strong");
  expect(bodyHtml).toContain(">First</strong>");
  expect(bodyHtml).toContain("<code");
  expect(bodyHtml).toContain(">foo_bar</code>");
  expect(bodyHtml).toContain("<em");
  expect(bodyHtml).toContain('href="https://docs.tinycloud.xyz"');
  expect(bodyHtml).not.toContain("<script>");

  const chatHtml = renderToStaticMarkup(
    <CardConversation
      lines={[{ key: "r1", mine: false, who: "Agent", at: SITREP_NOW, text: "Reply keeps **literal** stars." }]}
      onSend={async () => true}
    />,
  );
  expect(chatHtml).toContain("**literal**");
  expect(chatHtml).not.toContain("<strong>literal</strong>");
});

test("HomeCardView renders title first, suppresses duplicate post, and folds PyramidBody details closed by default", () => {
  const duplicateHtml = renderToStaticMarkup(
    <HomeCardView
      sample={false}
      post="Keep sessions at 30 days?"
      card={{
        key: "dup",
        at: SITREP_NOW,
        author: { name: "Agent" },
        render: "post",
        title: "Keep sessions at 30 days?",
        lead: { text: "- **Point:** Fewer prompts.\n- **Risk:** Lost device stays open longer.\n\n---\n**Details**\n- Extended session policy notes and references." },
      }}
    />,
  );
  expect(duplicateHtml).not.toContain("data-card-post");
  expect(duplicateHtml).toContain("data-pyramid-more");
  expect(duplicateHtml).toContain("More details");
  expect(duplicateHtml).not.toContain("<details data-pyramid-more=\"\" open");

  const fullHtml = renderToStaticMarkup(
    <HomeCardView
      sample={false}
      post="Choose 7 or 30 days for web sign-in duration."
      card={{
        key: "ord",
        at: SITREP_NOW,
        author: { name: "Agent" },
        render: "post",
        title: "Session length decision",
        lead: { text: "- **Recommendation:** 30 days for web." },
      }}
    />,
  );
  expect(fullHtml.indexOf("Session length decision")).toBeLessThan(fullHtml.indexOf("data-card-post"));
  expect(fullHtml.indexOf("data-card-post")).toBeLessThan(fullHtml.indexOf("30 days for web"));
});

test("PyramidBrief unfolds inline markdown on More context and keeps Read the brief separate", async () => {
  restore = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);

  await act(async () => {
    root.render(
      <BriefSheetHost>
        <PyramidBrief
          brief={{
            title: "Session length brief",
            markdown: "## Recommendation\nPick 30 days.\n\n## Background & details\nExtra context here.",
          }}
        />
      </BriefSheetHost>,
    );
  });

  const toggle = host.querySelector<HTMLButtonElement>("[data-pyramid-brief-toggle]")!;
  const readBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Read the brief"))!;
  expect(toggle).not.toBeNull();
  expect(readBtn).not.toBeNull();
  expect(toggle.contains(readBtn)).toBe(false);
  expect(host.querySelector("[data-pyramid-brief-body]")).toBeNull();

  await act(async () => toggle.click());
  const inlineBody = host.querySelector("[data-pyramid-brief-body]")!;
  expect(inlineBody).not.toBeNull();
  expect(inlineBody.textContent).toContain("Pick 30 days.");
  expect(inlineBody.textContent).toContain("Extra context here.");
});

test("PyramidBody renders details closed by default and opens on click", () => {
  const html = renderToStaticMarkup(
    <PyramidBody text={"- Supporting point one.\n\n---\n**Details**\n- Deep technical reference line one.\n- Deep technical reference line two."} />,
  );
  expect(html).toContain("<details");
  expect(html).toContain("More details");
  expect(html).toContain("Deep technical reference line one.");
});

function typedEntry(record: Record<string, unknown>, body = "Concise supporting fact."): HomeFeedEntry {
  return {
    source: {
      sourceId: "synthetic-agent",
      agentDid: "did:key:synthetic",
      label: "SyntheticAgent",
      output: { spaceId: "space", database: "xyz.tinycloud.tinychat/feed/feed_output_synthetic" },
      responses: { spaceId: "space", database: "xyz.tinycloud.tinychat/feed/feed_responses_synthetic" },
    },
    state: {
      card: {
        cardId: String(record.id),
        revision: 1,
        issuanceId: `iss-${String(record.id)}`,
        kind: String(record.kind),
        needsResponse: true,
        title: String(record.title),
        body,
        urgency: 2,
        createdAt: String(record.createdAt),
        payload: { sitrep: { version: 1, record } },
      },
      response: null,
      acknowledgement: null,
      outcome: null,
    },
    view: { sourceId: "synthetic-agent", cardId: String(record.id), revision: 1, issuanceId: `iss-${String(record.id)}` },
  };
}

const dummySource: HomeFeedSource = {
  async load() { return { entries: [] }; },
  async saveResponse() { throw new Error("unused"); },
  async snooze() {},
  subscribe() { return () => {}; },
};

async function mountSitrep(record: Record<string, unknown>, body = "Concise supporting fact.", nowIso = SITREP_NOW) {
  restore ??= installDom();
  const entry = typedEntry(record, body);
  const context = typedContexts([entry], undefined, Date.parse(nowIso))(entry)!;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);
  await act(async () => {
    root.render(
      <MemoryRouter>
        <SitrepCard
          entry={entry}
          record={context.record}
          records={context.records}
          entries={context.entries}
          owner={context.owner}
          projection={context.projection}
          source={dummySource}
          now={Date.parse(nowIso)}
          expanded
          onRefused={() => {}}
          onSaved={() => {}}
          onOwnerSaved={() => {}}
          onNavigate={() => {}}
        />
      </MemoryRouter>,
    );
  });
  return host;
}

test("SitrepCard ask renders Why now before folded Background and options at the bottom", async () => {
  const record = { ...syntheticRecord("ask"), context: { ...structuredClone(SITREP_CONTEXT), related: ["earlier-1"] } };
  const host = await mountSitrep(record);
  const whyNow = [...host.querySelectorAll("span")].find((s) => s.textContent === "Why now")!;
  const bgDetails = [...host.querySelectorAll("details")].find((d) => d.querySelector("summary")?.textContent?.startsWith("Background"))!;
  const options = host.querySelector("fieldset")!;
  expect(bgDetails.open).toBe(false);
  expect(follows(whyNow, bgDetails)).toBe(true);
  expect(follows(bgDetails, options)).toBe(true);
});

test("SitrepCard approval folds secondary Request details while keeping Permissions above the action box", async () => {
  const nowIso = "2026-12-14T16:10:00Z";
  setSystemTime(new Date(nowIso));
  const record = structuredClone(OPENKEY_ONE_TAP_VALID_RECORD);
  const host = await mountSitrep(record, "Approve the scoped read request in OpenKey.", nowIso);
  const permissions = [...host.querySelectorAll("p")].find((p) => p.textContent?.includes("Permissions:"))!;
  const details = [...host.querySelectorAll("details")].find((d) => d.querySelector("summary")?.textContent?.startsWith("Request details"))!;
  const actions = host.querySelector("[data-approval-actions]")!;
  expect(details.open).toBe(false);
  expect(follows(permissions, details)).toBe(true);
  expect(follows(details, actions)).toBe(true);
});

test("SitrepCard claim, hold, and incident render supporting facts before action buttons", async () => {
  const claimHost = await mountSitrep(syntheticRecord("claim"));
  const claimQuote = claimHost.querySelector("blockquote")!;
  const keepBtn = [...claimHost.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Keep claim")!;
  expect(follows(claimQuote, keepBtn)).toBe(true);

  const holdHost = await mountSitrep(syntheticRecord("hold"));
  const holdText = [...holdHost.querySelectorAll("p")].find((p) => p.textContent?.includes("On hold:"))!;
  const liftBtn = [...holdHost.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Ask to lift the hold")!;
  expect(follows(holdText, liftBtn)).toBe(true);

  const incHost = await mountSitrep(syntheticRecord("incident"));
  const impact = [...incHost.querySelectorAll("dt")].find((dt) => dt.textContent?.startsWith("Impact"))!;
  const markRead = [...incHost.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Mark as read")!;
  expect(follows(impact, markRead)).toBe(true);
});
