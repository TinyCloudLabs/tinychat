import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { FeedResponse } from "@tinycloud/sdk-services/feed";
import { installDom } from "@/test/dom";
import type { FeedRuleRecord } from "./feedRules";
import type { HomeFeedEntry } from "./feedStoreTypes";
import { RuleCenter } from "./RulesPanel";
import { DISMISSED_RULES_KEY } from "./ruleDismissedStore";

// Approving a rule and answering with it are behind VITE_FEED_RULE_APPROVAL_ENABLED (answering: ruleEnforcer.test.ts).
// With it off the suggestion and the approve steps are not rendered and nothing can write a rule; the Rules
// list and Revoke work either way.
const FLAG = "VITE_FEED_RULE_APPROVAL_ENABLED";
const env = import.meta.env as Record<string, unknown>;
const NOW = Date.parse("2026-12-03T12:00:00Z");

function answered(cardId: string, day: number): HomeFeedEntry {
  return {
    source: { sourceId: "agent-one", agentDid: "did:key:rules-test-agent", label: "Avery" },
    state: {
      card: { cardId, revision: 1, issuanceId: `issuance-${cardId}`, kind: "decision", needsResponse: true, title: `Review ${cardId}?`, body: "", urgency: 1, createdAt: "2026-12-01T10:00:00Z", choices: [{ id: "ok", label: "Looks good" }, { id: "hold", label: "Hold" }], payload: { type: "review", project: "tinychat", priority: 3, outward: false, destructive: false } },
      response: { responseId: `answer-${cardId}`, cardId, revision: 1, issuanceId: `issuance-${cardId}`, kind: "answer", choiceId: "ok", createdAt: `2026-12-0${day}T09:00:00Z`, sequence: day } as FeedResponse,
      acknowledgement: null, outcome: null,
    },
    view: { sourceId: "agent-one", cardId, revision: 1, issuanceId: `issuance-${cardId}` },
  } as unknown as HomeFeedEntry;
}
const entries = [answered("a", 1), answered("b", 2), answered("c", 3)];
const saved: FeedRuleRecord = {
  sourceId: "agent-one", agent: "Avery",
  rule: { id: "rule-a", condition: { type: "review", project: "tinychat" }, action: { choiceId: "ok", choiceLabel: "Looks good" }, createdAt: "2026-12-01T00:00:00Z", approvedByResponseId: "resp-a", expiresAt: null, state: "active" },
  response: { responseId: "resp-a", cardId: "a", revision: 1, issuanceId: "issuance-a", createdAt: "2026-12-01T00:00:00Z" },
};

let restore: () => void;
let root: Root;
let sent: { cardId: string; type?: string }[];
beforeEach(() => {
  restore = installDom();
  sent = [];
});
afterEach(async () => {
  await act(async () => root?.unmount());
  restore();
  delete env[FLAG];
});

async function mount(records: FeedRuleRecord[], open: string | false = false): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const send = async (entry: HomeFeedEntry, _message: unknown, payload: { type: string }) => { sent.push({ cardId: entry.state.card.cardId, type: payload.type }); };
  await act(async () => root.render(<RuleCenter records={records} open={open} onOpen={() => {}} entries={entries} current={entries} now={NOW} send={send} onWritten={() => {}} onRevoked={() => {}} />));
  await act(async () => {});
  return host;
}
const button = (root: ParentNode, text: string) => [...root.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === text || node.getAttribute("aria-label")?.startsWith(text));

test("flag off (the default): a rule suggestion that would show renders no approve control and nothing is written", async () => {
  const host = await mount([]);
  expect(host.querySelector("[data-rule-suggestion]")).toBeNull();
  expect(button(host, "Review rule")).toBeUndefined();
  expect(button(host, "Approve rule")).toBeUndefined();
  expect(host.textContent).not.toContain("Approve this rule?");
  expect(host.textContent).not.toContain("Until I revoke it");
  expect(sent).toHaveLength(0);
});

test("flag off: a saved rule stays listed and Revoke still writes the revocation", async () => {
  const host = await mount([saved], "");
  expect(host.querySelector('[aria-label="Active rules"]')?.textContent).toContain("Answer “Looks good” on review cards for tinychat.");
  expect(button(host, "Approve rule")).toBeUndefined();
  await act(async () => button(host, "Revoke rule")!.click());
  await act(async () => {});
  expect(sent).toEqual([{ cardId: "a", type: "feed.rule" }]);
});

test("flag on: the same suggestion renders Review rule, and Approve rule writes the rule", async () => {
  env[FLAG] = "true";
  const host = await mount([]);
  expect(button(host, "Review rule")).toBeDefined();
  await act(async () => button(host, "Review rule")!.click());
  expect(host.textContent).toContain("Until I revoke it");
  expect(sent).toHaveLength(0);
  await act(async () => button(host, "Approve rule")!.click());
  await act(async () => {});
  expect(sent).toEqual([{ cardId: "c", type: "feed.rule" }]);
});

test("flag off: a dismissal already on the device is left alone and no suggestion is offered", async () => {
  window.localStorage.setItem(DISMISSED_RULES_KEY, JSON.stringify(["x"]));
  const host = await mount([]);
  expect(host.querySelector("[data-rule-suggestion]")).toBeNull();
  expect(window.localStorage.getItem(DISMISSED_RULES_KEY)).toBe(JSON.stringify(["x"]));
});
