import { afterEach, beforeEach, expect, mock, setSystemTime, test } from "bun:test";
import type { ReactNode } from "react";
import { act } from "react";
import { MotionGlobalConfig } from "motion/react";
import { createRoot, type Root } from "react-dom/client";
import type { NewFeedResponse } from "@tinycloud/sdk-services/feed";
import { installDom } from "@/test/dom";
import { installFakeClock } from "@/test/fakeClock.fixture";
import type { HomeFeedEntry, HomeFeedMessageDraft, HomeFeedSnapshot, HomeFeedSource } from "./feedStoreTypes";
import { SITREP_CREATED, SITREP_NOW, SITREP_REASKED, syntheticRecord } from "./sitrep.fixtures";
import { emptySitrepOwnerData, foldsInto, parseSitrepCardPayload } from "@tinyboilerplate/core/feed/sitrep";
import { homeFeedKey } from "./feedIdentity";

// The synthetic records date from SITREP_NOW: on the real clock their default expiry has long passed and they would read Expired.
beforeEach(() => { setSystemTime(new Date(SITREP_NOW)); });

// Radix portals do not attach in this DOM (happy-dom), so the sheet's chrome (BottomSheet / Dialog) is swapped for an
// inline stand-in with the same props. Everything inside it, and every component around it, is the real one; the
// static import of the Home UI must wait until the mock is registered, hence the dynamic import below.
mock.module("../components/ui/responsive-sheet", () => ({
  ResponsiveSheet: (props: { open: boolean; title: ReactNode; description?: ReactNode; children?: ReactNode; footer?: ReactNode; contentProps?: Record<string, string> }) =>
    props.open ? <div role="dialog" aria-label="sheet" {...props.contentProps}><h2>{props.title}</h2><p>{props.description}</p>{props.children}<div>{props.footer}</div></div> : null,
  ResponsiveSheetBody: (props: { children?: ReactNode }) => <div>{props.children}</div>,
}));
const { FeedViewEntries } = await import("./FeedView");

type PrivatePayload = { type: string; version: number; data: unknown };
function typedFixture(record: Record<string, unknown>) {
  const owner = { answers: [] as unknown[], states: [] as unknown[], claimDecisions: [] as unknown[], threads: [] as unknown[], deliveries: [] as unknown[], heldNotes: [] as unknown[] };
  const entry: HomeFeedEntry = {
    source: { sourceId: "synthetic-agent-token", agentDid: "did:key:synthetic-publisher", label: "SyntheticOfficer", output: { spaceId: "isolated-owner", database: "xyz.tinycloud.tinychat/feed/feed_output_synthetic" }, responses: { spaceId: "isolated-owner", database: "xyz.tinycloud.tinychat/feed/feed_responses_synthetic" } },
    state: {
      card: { cardId: `synthetic-${String(record.kind)}-${String(record.id)}`, revision: 1, issuanceId: "synthetic-issuance", kind: String(record.kind), needsResponse: !["incident", "ship", "order", "progress"].includes(String(record.kind)), title: String(record.title), body: String(record.body), urgency: 2, createdAt: String(record.createdAt),
        payload: { sitrep: { version: 1, record } } },
      response: null, acknowledgement: null, outcome: null,
    },
    view: { sourceId: "synthetic-agent-token", cardId: `synthetic-${String(record.kind)}-${String(record.id)}`, revision: 1, issuanceId: "synthetic-issuance" },
  };
  const saved: { response: NewFeedResponse | HomeFeedMessageDraft; payload?: PrivatePayload }[] = [];
  const ownerWrites: { eventId: string; state: unknown }[] = [];
  const snapshot: HomeFeedSnapshot = { entries: [entry], settings: { defaultSelector: "both" } };
  const listeners = new Set<() => void>();
  const source: HomeFeedSource = {
    async load(focused) {
      const loaded = structuredClone(snapshot);
      // Raw synthetic owner inputs exercise the real renderer/model boundary.
      Object.assign(loaded, { sitrep: structuredClone(owner), ...(focused ? { focusedEntry: structuredClone(entry) } : {}) });
      return loaded;
    },
    async saveResponse(_entry, response, payload?: PrivatePayload) {
      saved.push(structuredClone({ response, ...(payload ? { payload } : {}) }));
      const value = { ...response, sequence: saved.length };
      entry.state.response = value;
      const card = { kind: record.kind, id: record.id };
      if (payload?.type === "sitrep.answer") owner.answers.push({ sourceKey: `owner-response/${response.responseId}`, card, value: payload.data });
      if (payload?.type === "sitrep.state") throw new Error("Private owner state must not enter the answer outbox");
      if (payload?.type === "sitrep.claim") owner.claimDecisions.push({ sourceKey: `owner-response/${response.responseId}`, card, value: payload.data });
      if (payload?.type === "sitrep.thread") owner.threads.push(payload.data);
      return value;
    },
    async sendMessage(_entry, message, payload?: PrivatePayload) {
      saved.push(structuredClone({ response: message, ...(payload ? { payload } : {}) }));
      const value = { ...message, sequence: saved.length };
      if (payload?.type === "sitrep.thread") owner.threads.push(payload.data);
      if (payload?.type === "sitrep.claim" || payload?.type === "sitrep.answer") throw new Error("A message cannot decide a card");
      return value;
    },
    async saveOwnerState(_entry, event) {
      ownerWrites.push(structuredClone(event));
      owner.states.push(structuredClone(event.state));
    },
    async saveHeldNote(_entry, note) { owner.heldNotes.push(structuredClone(note)); },
    async markSeen() { entry.view.seenAt = SITREP_NOW; },
    async snooze(_entry, until) {
      entry.view.snoozedUntil = until;
      (entry.viewEvents ??= []).push({ sequence: entry.viewEvents.length + 1, kind: "snoozed", createdAt: SITREP_NOW, snoozedUntil: until });
    },
    async setDefaultSelector(selector) { snapshot.settings.defaultSelector = selector; },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  return { entry, owner, ownerWrites, saved, source, snapshot, notify() { for (const listener of listeners) listener(); } };
}

let restore: (() => void) | undefined;
let clock: { restore(): void } | undefined;
const roots = new Set<Root>();
afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear(); MotionGlobalConfig.skipAnimations = false; clock?.restore(); clock = undefined; restore?.(); restore = undefined;
  setSystemTime();
});
async function mount(source: HomeFeedSource) {
  restore ??= installDom();
  MotionGlobalConfig.skipAnimations = true;
  // Every card open at once (these tests act on several): Expanded, since a phone opens one row at a time.
  if (window.localStorage.getItem("tinychat:feed-view-mode:v1") === null) window.localStorage.setItem("tinychat:feed-view-mode:v1", "expanded");
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host); roots.add(root);
  await act(async () => root.render(<FeedViewEntries realEntries={[]} source={source} />));
  await openAll(host);
  return { host, async unmount() { await act(async () => root.unmount()); roots.delete(root); host.remove(); } };
}
/**
 * Opens every card in place, as these tests read and act on the open card (Needs you opens its first card itself;
 * the rest are rows a tap opens). Answered cards wait in the Pending card at the end: it is opened first.
 */
async function openAll(host: ParentNode) {
  const pending = host.querySelector<HTMLButtonElement>('section[aria-label="Pending"] > button[aria-expanded="false"]');
  if (pending) await act(async () => pending.click());
  const historyToggle = host.querySelector<HTMLButtonElement>('section[aria-label="History"] button[data-history-toggle][aria-expanded="false"]');
  if (historyToggle) await act(async () => historyToggle.click());
  // Opening one card re-renders the list, so look again each time.
  for (let next = row(host); next; next = row(host)) await act(async () => next!.click());
}
/** A card still shown as a row (a post's row opens a page, so it is left alone). */
function row(host: ParentNode) {
  return [...host.querySelectorAll<HTMLElement>("li[data-card-key]")].filter((item) => !item.querySelector("article") && !item.closest("[inert]"))
    .map((item) => item.querySelector<HTMLButtonElement>('button[aria-expanded="false"]:not([aria-haspopup])')).find(Boolean) ?? null;
}
/** Finds a button by its visible text in `scope`. */
function button(scope: ParentNode, label: string) {
  const found = [...scope.querySelectorAll("button")].find((node) => node.textContent?.trim() === label);
  expect(found !== undefined).toBe(true); return found!;
}
function hasButton(scope: ParentNode, label: string) {
  return [...scope.querySelectorAll("button")].some((node) => node.textContent?.trim() === label);
}
async function enter(scope: ParentNode, label: string, text: string) {
  const input = scope.querySelector<HTMLTextAreaElement | HTMLInputElement>(`textarea[aria-label="${label}"], input[aria-label="${label}"]`);
  expect(input !== null).toBe(true);
  await act(async () => {
    const prototype = input!.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(input, text);
    input!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
/** Opens every card again; the Feed is one list, so there is no view to pick first (the first argument names the section the test looks at). */
async function show(host: HTMLElement, _section: "All" | "Needs action" | "History") {
  await openAll(host);
}
/** An open card, by the title it shows. */
function card(scope: ParentNode, title: string) {
  const found = [...scope.querySelectorAll<HTMLElement>("article")].find((node) => [...node.children].some((child) => child.tagName === "H2" && child.textContent === title));
  expect(found !== undefined).toBe(true); return found!;
}
/** The question's options (AnswerOptions): a fieldset whose legend is "Choose an option". */
function answers(scope: ParentNode) { return [...scope.querySelectorAll("fieldset")].find((node) => node.querySelector("legend")?.textContent === "Choose an option") ?? null; }
function answeredPanel(scope: ParentNode) { return scope.querySelector('[role="status"][aria-label="Your answer"]'); }
function option(scope: ParentNode, label: string) {
  const found = [...(answers(scope)?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find((node) => node.textContent?.startsWith(label));
  expect(found !== undefined).toBe(true); return found!;
}
/** Opens the card's Details from its foot: it unfolds in the card. */
async function details(article: HTMLElement) {
  const toggle = [...article.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")].find((node) => node.textContent?.trim().startsWith("Details"));
  expect(toggle !== undefined).toBe(true);
  await act(async () => toggle!.click());
  expect(article.querySelector('[aria-label="Details"]') !== null).toBe(true);
}
/** The "Undo · N" pill of an action counting down in `scope`. */
function undoPill(scope: ParentNode) {
  return scope.querySelector<HTMLButtonElement>('button[aria-label^="Undo,"]');
}

const visibleFields = [
  ["ask", "Fast but limited."], ["task", "Verify the isolated result"],
  ["incident", "Only the disposable rehearsal is affected."], ["work", "Resume only after a valid decision"],
  ["ship", "0.0.1-test"], ["order", "Keep every rehearsal action inside its disposable directory."],
  ["claim", "Only the isolated marker action has been demonstrated."], ["hold", "A reversible check is incomplete."],
  ["progress", "Review belongs to the assigned owner."],
] as const;
test.each(visibleFields)("%s retains its type-specific content and private report target", async (kind, content) => {
  const fixture = typedFixture(syntheticRecord(kind));
  const view = await mount(fixture.source);
  const article = card(view.host, String(fixture.entry.state.card.title));
  expect(article.textContent).toContain(content);
  expect(article.querySelector("a[href='https://reports.synthetic-example.ts.net/rehearsal.md']") !== null).toBe(true);
  if (["incident", "ship", "order", "progress"].includes(kind)) {
    expect(view.host.querySelector('[aria-label="Your own answer"]')).toBeNull();
    expect(answers(view.host)).toBeNull();
  }
});

test("a go waits out the undo window, then writes its own exact-issuance action once", async () => {
  setSystemTime(new Date(SITREP_NOW));
  const record = syntheticRecord("approval");
  const fixture = typedFixture(record);
  const view = await mount(fixture.source);
  const timer = installFakeClock(); clock = timer;
  await act(async () => button(view.host, "Give the go").click());
  expect(undoPill(view.host)?.textContent).toBe("Undo · 5");
  await timer.advance(4000);
  expect(undoPill(view.host)?.textContent).toBe("Undo · 1");
  expect(fixture.saved).toEqual([]);
  await timer.advance(1000);
  expect(undoPill(view.host)).toBeNull();
  expect(fixture.saved).toHaveLength(1);
  expect(fixture.saved[0]?.payload).toMatchObject({ type: "sitrep.answer", version: 1, data: { askId: record.id, action: "done", issuedAt: record.issuedAt } });
  expect(fixture.saved[0]?.response).toMatchObject({ cardId: fixture.entry.state.card.cardId, revision: 1, issuanceId: "synthetic-issuance" });
  await timer.advance(10_000);
  expect(fixture.saved).toHaveLength(1);
});

test("an undone go writes nothing", async () => {
  setSystemTime(new Date(SITREP_NOW));
  const fixture = typedFixture(syntheticRecord("approval"));
  const view = await mount(fixture.source);
  const timer = installFakeClock(); clock = timer;
  await act(async () => button(view.host, "Give the go").click());
  await timer.advance(2000);
  await act(async () => undoPill(view.host)!.click());
  await timer.advance(10_000);
  expect(fixture.saved).toEqual([]);
  expect(button(view.host, "Give the go").disabled).toBe(false);
});

test("a go whose approval expires during the undo window writes nothing and says so", async () => {
  setSystemTime(new Date(SITREP_NOW));
  const record = { ...syntheticRecord("approval"), expiresAt: new Date(Date.parse(SITREP_NOW) + 3000).toISOString() };
  const fixture = typedFixture(record);
  const view = await mount(fixture.source);
  const timer = installFakeClock(); clock = timer;
  await act(async () => button(view.host, "Give the go").click());
  expect(fixture.saved).toEqual([]);
  setSystemTime(new Date(Date.parse(SITREP_NOW) + 5000));
  await timer.advance(5000);
  expect(fixture.saved).toEqual([]);
  expect(view.host.textContent).toContain("This approval expired before it was sent. Nothing was sent.");
});

test("an expired go cannot be submitted and the earlier issuance is not treated as current", async () => {
  const record = { ...syntheticRecord("approval"), expiresAt: "2000-01-01T00:00:00.000Z" };
  const fixture = typedFixture(record);
  fixture.owner.answers.push({ sourceKey: "legacy-stale-go", card: { kind: "approval", id: record.id }, value: { askId: record.id, action: "done", issuedAt: SITREP_CREATED, text: "", at: SITREP_CREATED } });
  const view = await mount(fixture.source);
  // Past its expiry the card is out of the live sections, in History and under the Expired filter.
  const filterButton = view.host.querySelector<HTMLButtonElement>('button[aria-controls="home-feed-filters"]')!;
  await act(async () => filterButton.click());
  const expiredToggle = [...view.host.querySelectorAll<HTMLButtonElement>("#home-feed-filters button")]
    .find((node) => node.textContent?.startsWith("Expired"))!;
  await act(async () => expiredToggle.click());
  await openAll(view.host);
  // Nothing to give the go on: the action is gone, and the expiry reads in the past tense.
  const article = card(view.host, String(record.title));
  expect(hasButton(article, "Give the go")).toBe(false);
  expect(article.textContent).toMatch(/Expired \d{1,2} \w{3}/);
  expect(article.textContent).not.toContain("Expires");
  expect(answeredPanel(view.host)).toBeNull();
  expect(fixture.saved).toEqual([]);
});

test("a reasked question remains actionable when the last imported response belongs to an older asking", async () => {
  const record = { ...syntheticRecord("ask"), lastAskedAt: SITREP_REASKED };
  const fixture = typedFixture(record);
  fixture.owner.answers.push({ sourceKey: "old-answer", card: { kind: "ask", id: record.id }, value: { askId: record.id, action: "answer", choice: "quick", text: "Old owner answer", at: SITREP_CREATED } });
  fixture.entry.state.response = { cardId: fixture.entry.state.card.cardId, revision: 1, issuanceId: "synthetic-issuance", responseId: "imported-last", sequence: 999, kind: "answer", text: "Old owner answer", createdAt: SITREP_CREATED };
  const view = await mount(fixture.source);
  await show(view.host, "Needs action");
  const article = card(view.host, String(record.title));
  expect(answers(article) !== null).toBe(true);
  expect(answeredPanel(article)).toBeNull();
});

test("typed code entry is always visible as plain text, auto-trims surrounding spaces, rejects links/internal spaces, and keeps the code out of the response header", async () => {
  const record = { ...syntheticRecord("approval"), approvalType: "openkey", approvalKind: undefined, url: "https://openkey.so/delegate?fixture=synthetic", codeExpected: true };
  delete record.approvalKind;
  const fixture = typedFixture(record);
  const view = await mount(fixture.source);
  expect(hasButton(view.host, "Got a code? Paste it")).toBe(false);
  expect(view.host.textContent).not.toContain("can read it");
  const input = view.host.querySelector<HTMLInputElement>('[aria-label="Approval code"]');
  expect(input?.type).toBe("text");

  await enter(view.host, "Approval code", "https://openkey.so/delegate");
  expect(button(view.host, "Send code").disabled).toBe(true);
  expect(view.host.textContent).toContain("That looks like a link, not the code.");

  await enter(view.host, "Approval code", "AB CD");
  expect(button(view.host, "Send code").disabled).toBe(true);
  expect(view.host.textContent).toContain("Paste the one-time code with no spaces.");

  await enter(view.host, "Approval code", " SYNTHETIC-CODE ");
  expect(button(view.host, "Send code").disabled).toBe(false);
  const timer = installFakeClock(); clock = timer;
  await act(async () => button(view.host, "Send code").click());
  expect(undoPill(view.host) !== null).toBe(true);
  expect(fixture.saved).toEqual([]);
  await timer.advance(5000);
  expect(fixture.saved).toHaveLength(1);
  expect(fixture.saved[0]?.payload).toMatchObject({ type: "sitrep.answer", version: 1, data: { action: "code", text: "SYNTHETIC-CODE", issuedAt: record.issuedAt } });
  expect(JSON.stringify(fixture.saved[0]?.response)).not.toContain("SYNTHETIC-CODE");
  const done = view.host.querySelector("[data-openkey-done]");
  expect(done?.textContent).toContain("Approval code: SYNTHETIC-CODE");
  expect(done?.querySelector('input[aria-label="Approval code"]')).toBeNull();
  await act(async () => button(view.host, "OK").click());
  expect(view.host.textContent).not.toContain("SYNTHETIC-CODE");
});

test("a comment saved privately is confirmed before leaving the approval result", async () => {
  const record = { ...syntheticRecord("approval"), approvalType: "openkey", approvalKind: undefined, url: "https://openkey.so/delegate?fixture=synthetic", codeExpected: true };
  delete record.approvalKind;
  const fixture = typedFixture(record);
  fixture.entry.recipientRoute = { recipients: [], unresolved: ["Trip coordinator"] };
  const view = await mount(fixture.source);
  await enter(view.host, "Approval code", "SYNTHETIC-CODE");
  const timer = installFakeClock(); clock = timer;
  await act(async () => button(view.host, "Send code").click());
  await timer.advance(5000);
  const done = view.host.querySelector("[data-openkey-done]")!;
  const comment = done.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(comment, "Use the Thursday itinerary.");
    comment.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button(done, "OK").click());
  expect(done.textContent).toContain("Trip coordinator: kept private, not sent.");
  expect(fixture.owner.heldNotes).toMatchObject([{ text: "Use the Thursday itinerary." }]);
  await act(async () => button(done, "OK").click());
  expect(view.host.querySelector("[data-openkey-done]")).toBeNull();
  expect(fixture.owner.heldNotes).toHaveLength(1);
});

test("a task tick persists as owner state and an incomplete task stays in Needs action after reload", async () => {
  const fixture = typedFixture(syntheticRecord("task"));
  const view = await mount(fixture.source);
  const label = [...view.host.querySelectorAll("label")].find((node) => node.textContent?.includes("Verify the isolated result"));
  const tick = label?.querySelector<HTMLInputElement>('input[type="checkbox"]');
  expect(tick !== undefined && tick !== null).toBe(true);
  await act(async () => tick!.click());
  expect(fixture.ownerWrites[0]?.state).toMatchObject({ kind: "task", id: "task-synthetic", steps: { verify: expect.any(String) } });
  expect(fixture.saved).toEqual([]);
  expect(fixture.owner.answers).toEqual([]);
  await view.unmount();
  const reopened = await mount(fixture.source);
  await show(reopened.host, "Needs action");
  expect(reopened.host.textContent).toContain("Confirm the action is reversible");
  expect(answeredPanel(reopened.host)).toBeNull();
});

test("a claim decision waits out the undo window and stays distinct from an ask answer", async () => {
  const fixture = typedFixture(syntheticRecord("claim"));
  const view = await mount(fixture.source);
  const timer = installFakeClock(); clock = timer;
  await act(async () => button(view.host, "Keep claim").click());
  expect(undoPill(view.host) !== null).toBe(true);
  expect(fixture.saved).toEqual([]);
  await timer.advance(5000);
  expect(fixture.saved).toHaveLength(1);
  expect(fixture.saved[0]?.response.kind).toBe("answer");
  expect(fixture.saved[0]?.payload).toMatchObject({ type: "sitrep.claim", version: 1, data: { choice: "keep", at: expect.any(String) } });
  expect(fixture.owner.answers).toEqual([]);
  expect(fixture.owner.claimDecisions).toContainEqual(expect.objectContaining({ card: { kind: "claim", id: "T-001" }, value: expect.objectContaining({ choice: "keep" }) }));
});

test("a blocker clear waits out the undo window and is a request for that hold/reference, not an answer or implicit lift", async () => {
  const fixture = typedFixture(syntheticRecord("hold"));
  const view = await mount(fixture.source);
  const timer = installFakeClock(); clock = timer;
  await act(async () => button(view.host, "Mark blocker cleared").click());
  expect(fixture.saved).toEqual([]);
  expect(fixture.ownerWrites).toEqual([]);
  await timer.advance(5000);
  expect(fixture.saved[0]?.payload).toMatchObject({ type: "sitrep.state", version: 1, data: { kind: "hold", id: "hold-synthetic", clears: [expect.objectContaining({ ref: "task:task-synthetic", id: expect.any(String) })] } });
  expect(fixture.saved[0]?.response.kind).toBe("message");
  expect(fixture.owner.answers).toEqual([]);
  expect(fixture.entry.state.card.payload?.sitrep).toMatchObject({ record: { status: "active" } });
});

test("an undone task completion writes nothing, private or sent", async () => {
  const fixture = typedFixture(syntheticRecord("task"));
  const view = await mount(fixture.source);
  const timer = installFakeClock(); clock = timer;
  await act(async () => button(view.host, "Mark done").click());
  await act(async () => undoPill(view.host)!.click());
  await timer.advance(10_000);
  expect(fixture.saved).toEqual([]);
  expect(fixture.ownerWrites).toEqual([]);
  await act(async () => button(view.host, "Mark done").click());
  await timer.advance(5000);
  expect(fixture.ownerWrites[0]?.state).toMatchObject({ kind: "task", doneAt: expect.any(String) });
  expect(fixture.saved[0]?.payload).toMatchObject({ type: "sitrep.state", data: { kind: "task", doneAt: expect.any(String) } });
});

test("existing private notes stay read-only under Details and are never sent or turned into answers", async () => {
  const fixture = typedFixture(syntheticRecord("ask"));
  fixture.owner.states.push({ kind: "ask", id: "ask-synthetic", steps: {}, updatedAt: "2026-10-29T11:00:00.000Z", notes: [{ id: "note-1", at: "2026-10-29T11:00:00.000Z", text: "This is an update, not a decision." }] });
  const view = await mount(fixture.source);
  const article = card(view.host, String(fixture.entry.state.card.title));
  await details(article);
  expect(article.querySelector('[aria-label="Your private notes"]')?.textContent).toContain("This is an update, not a decision.");
  expect(fixture.saved).toEqual([]);
  expect(fixture.ownerWrites).toEqual([]);
  expect(fixture.owner.answers).toEqual([]);
  await show(view.host, "Needs action");
  expect(answers(card(view.host, String(fixture.entry.state.card.title))) !== null).toBe(true);
});

test("unconfirmed thread delivery stays historical until an explicit resend creates a new immutable message", async () => {
  const fixture = typedFixture(syntheticRecord("ask"));
  const messageId = "20261029T110100000Z-00000000000000000000000000000001";
  fixture.owner.threads.push({ side: "sam", kind: "ask", id: "ask-synthetic", messageId, at: "2026-10-29T11:01:00.000Z", text: "Existing synthetic owner message" });
  fixture.owner.deliveries.push({ sourceKey: "watch.threads.json", eventSourceKey: `xyz.tinycloud.rocinante/sam/thread/ask/ask-synthetic/${messageId}.json`, eventKey: `xyz.tinycloud.rocinante/sam/thread/ask/ask-synthetic/${messageId}.json`, publisherId: "legacy-synthetic-publisher", identity: { cardId: fixture.entry.state.card.cardId, revision: 1, issuanceId: "synthetic-issuance" }, responseId: "old-thread-response", recipientKey: "synthetic-officer-key", recipient: "SyntheticOfficer", state: "unconfirmed", routedTo: "owner", dispatch: "never", dispatchBefore: null, evidence: "explicit", originalReceipt: { state: "unconfirmed" } });
  const target = { recipientKey: "synthetic-officer-key", agentId: "00000000-0000-4000-8000-000000000001" };
  fixture.entry.recipientRoute = { recipients: [{ recipientKey: target.recipientKey, legacyName: "SyntheticOfficer", runtimeTarget: { agentId: target.agentId } }], unresolved: [] };
  fixture.entry.threadRoutes = { [JSON.stringify(["ask", "ask-synthetic", messageId])]: { kind: "recipients", delivery: { version: 1, targets: [target] } } };
  const view = await mount(fixture.source);
  const article = card(view.host, String(fixture.entry.state.card.title));
  const thread = article.querySelector<HTMLElement>('section[aria-label="Comments"]');
  expect(thread?.textContent).toContain("Existing synthetic owner message");
  expect(thread?.textContent).toContain("Unconfirmed");
  expect(fixture.saved).toEqual([]);
  const timer = installFakeClock(); clock = timer;
  await act(async () => button(thread!, "Send again").click());
  expect(fixture.saved).toEqual([]);
  await timer.advance(5000);
  expect(fixture.saved[0]?.payload).toMatchObject({ type: "sitrep.thread", version: 1, data: { kind: "ask", id: "ask-synthetic", text: "Existing synthetic owner message", resendOf: messageId, delivery: { version: 1, targets: [target] } } });
  expect(fixture.saved[0]?.response.responseId).not.toBe("old-thread-response");
  expect(fixture.owner.answers).toEqual([]);
});

test("an unknown typed record is visibly unsupported and never receives an actionable fallback form", async () => {
  const fixture = typedFixture({ ...syntheticRecord("ask"), kind: "future-kind", title: "Unknown preserved record" });
  const view = await mount(fixture.source);
  const article = card(view.host, "Unknown preserved record");
  expect(article.querySelector('[role="status"]') !== null).toBe(true);
  expect(article.querySelector('[aria-label="Your own answer"]')).toBeNull();
  expect(answers(article)).toBeNull();
  // No answer, note or snooze control: besides folding it back to a row ("Show less"), only Details, which lists
  // everything the card carries.
  expect([...article.querySelectorAll("button, input, textarea, select")].filter((node) => node.getAttribute("aria-label") !== "Show less").map((node) => node.textContent?.trim().replace(/\+\d+$/, ""))).toEqual(["Details"]);
  expect(fixture.saved).toEqual([]);
});

test("an already-proceeded question stays answerable but no longer offers to accept its default", async () => {
  const record = { ...syntheticRecord("ask"), mode: "proceeding", recommend: "careful", default: "quick", decideBy: "2000-01-01T00:00:00.000Z", proceededAt: "2000-01-01T00:01:00.000Z" };
  const fixture = typedFixture(record);
  const view = await mount(fixture.source);
  const article = card(view.host, String(record.title));
  expect(answers(article) !== null).toBe(true);
  expect([...article.querySelectorAll("button")].some((node) => node.textContent?.trim() === "Fine, go ahead")).toBe(false);
  expect(fixture.saved).toEqual([]);
});

test("a folded approval step follows skipOn but becomes needed again after the parent reasks", async () => {
  const ask = syntheticRecord("ask");
  const fixture = typedFixture(ask);
  const view = await mount(fixture.source);
  const part = { ...syntheticRecord("approval"), id: "folded-secret", title: "Synthetic key requirement", approvalType: "secret", approvalKind: undefined, name: "SYNTHETIC_KEY", url: "https://secrets.tinycloud.xyz/request?fixture=synthetic", forAsk: { id: ask.id, skipOn: ["quick"] } };
  delete part.approvalKind;
  fixture.snapshot.entries.push(typedFixture(part).entry);
  await act(async () => fixture.notify());
  const article = card(view.host, String(ask.title));
  expect(article.querySelector('[aria-label="Folded approval step"]')?.textContent).toContain("Synthetic key requirement");
  const timer = installFakeClock(); clock = timer;
  await act(async () => option(article, "Quick option").click());
  expect(fixture.saved).toEqual([]);
  await timer.advance(5000);
  expect(fixture.saved[0]?.payload).toMatchObject({ type: "sitrep.answer", data: { askId: ask.id, action: "answer", choice: "quick" } });
  expect(view.host.querySelector('[aria-label="Folded approval step"] button')).toBeNull();
  ask.lastAskedAt = "2099-01-01T00:00:00.000Z";
  await act(async () => fixture.notify());
  await openAll(view.host);
  const reasked = card(view.host, String(ask.title));
  expect(reasked.querySelector('[aria-label="Folded approval step"]')?.textContent).toContain("Synthetic key requirement");
  expect(view.host.querySelector('[aria-label="Folded approval step"] button') !== null).toBe(true);
  expect(answers(reasked) !== null).toBe(true);
});

test("a folded approval step opens its own card after an ambiguous snapshot is refreshed", async () => {
  const ask = syntheticRecord("ask");
  const fixture = typedFixture(ask);
  const view = await mount(fixture.source);
  const approval = { ...syntheticRecord("approval"), id: "folded-open", title: "Open this synthetic approval", approvalType: "secret", approvalKind: undefined, name: "SYNTHETIC_KEY", url: "https://secrets.tinycloud.xyz/request?fixture=synthetic", forAsk: { id: ask.id, skipOn: ["quick"] } };
  delete approval.approvalKind;
  const first = typedFixture(approval).entry;
  const duplicate = structuredClone(first);
  duplicate.source.sourceId = "another-synthetic-agent";
  fixture.snapshot.entries.push(first, duplicate);
  await act(async () => fixture.notify());

  const folded = view.host.querySelector<HTMLElement>('[aria-label="Folded approval step"]');
  if (!folded) throw new Error("Folded approval step is missing");
  const open = folded.querySelector<HTMLButtonElement>("button");
  if (!open) throw new Error("Folded approval navigation is missing");
  fixture.snapshot.entries.pop();
  await act(async () => open.click());
  await openAll(view.host);

  expect([...view.host.querySelectorAll("article")].some((article) => [...article.children].some((child) => child.tagName === "H2" && child.textContent === approval.title))).toBe(true);
});

test("an expired ask's folded approval step offers no way to open its own card", async () => {
  restore ??= installDom();
  MotionGlobalConfig.skipAnimations = true;
  const { SitrepCard } = await import("./SitrepCard");
  const { projectSitrepCard } = await import("@tinyboilerplate/core/feed/sitrep");
  const ask = syntheticRecord("ask");
  const approval = { ...syntheticRecord("approval"), id: "folded-unlisted", title: "Unlisted synthetic approval", approvalType: "secret", name: "SYNTHETIC_KEY", url: "https://secrets.tinycloud.xyz/request?fixture=synthetic", forAsk: { id: ask.id, skipOn: ["quick"] } };
  delete approval.approvalKind;
  const fixture = typedFixture(ask);
  const render = async (expiresAt: string) => {
    const parsed = parseSitrepCardPayload({ version: 1, record: { ...ask, expiresAt } })!.record;
    const folded = parseSitrepCardPayload({ version: 1, record: approval })!.record;
    const owner = emptySitrepOwnerData();
    const projection = projectSitrepCard(parsed, [parsed, folded], owner, Date.parse(SITREP_NOW));
    const host = document.createElement("div"); document.body.append(host);
    const root = createRoot(host); roots.add(root);
    // The step's own card is not among the Feed's entries here, so the step offers to find and open it.
    await act(async () => root.render(<SitrepCard entry={fixture.entry} record={parsed} records={[parsed, folded]} entries={[fixture.entry]} owner={owner} projection={projection}
      source={fixture.source} now={Date.parse(SITREP_NOW)} expanded onSaved={() => {}} onSnoozed={() => {}} onNavigate={() => {}} />));
    const step = host.querySelector<HTMLElement>('[aria-label="Folded approval step"]');
    expect(step?.textContent).toContain("Unlisted synthetic approval");
    return { host, step: step! };
  };
  // Live, for contrast, it offers the way.
  const live = await render("2099-01-01T00:00:00.000Z");
  expect(live.step.querySelector("button")?.textContent).toBe("Open this step's own card.");
  const expired = await render("2026-01-01T00:00:00.000Z");
  // Changed: the expired ask's own options used to be locked. A late answer is now taken, with a line saying the
  // agent may no longer be waiting; the folded approval step still offers no way to its own card.
  expect([...expired.host.querySelectorAll<HTMLButtonElement>("fieldset button")].some((node) => !node.disabled)).toBe(true);
  expect(expired.host.textContent).toContain("may no longer be waiting for it.");
  expect(expired.step.querySelector("button")).toBeNull();
});

test("a typed question's foot is one row (Ask me later, Drop this card, Details) under its closed comment box", async () => {
  const fixture = typedFixture(syntheticRecord("ask"));
  const view = await mount(fixture.source);
  const article = card(view.host, String(fixture.entry.state.card.title));
  const foot = article.querySelector('[aria-label="Card actions"]');
  expect([...foot!.querySelectorAll("button")].map((node) => node.textContent?.replace(/\+\d+$/, ""))).toEqual(["Ask me later", "Drop this card", "Details"]);
  const comment = button(article, "Leave a comment for SyntheticOfficer");
  expect(comment.compareDocumentPosition(foot!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  // The context sits in its panel above the options, then the card's timing line (this fixture expires).
  const options = article.querySelector("fieldset");
  const why = [...article.querySelectorAll("span")].find((node) => node.textContent === "Why now");
  expect(why && options && why.compareDocumentPosition(options) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(options?.textContent).toContain("Expires ");
});

test("Accept recommendation and Drop this card wait under Undo before anything is written", async () => {
  const fixture = typedFixture(syntheticRecord("ask"));
  const view = await mount(fixture.source);
  const article = card(view.host, String(fixture.entry.state.card.title));
  const timer = installFakeClock(); clock = timer;
  await act(async () => button(article, "Drop this card").click());
  expect(article.textContent).toContain("Dropping in 5s");
  await act(async () => button(article, "Undo").click());
  await timer.advance(10_000);
  expect(fixture.saved).toEqual([]);
  await act(async () => option(article, "Careful option").click());
  await timer.advance(4000);
  expect(fixture.saved).toEqual([]);
  await timer.advance(1000);
  expect(fixture.saved).toHaveLength(1);
  expect(fixture.saved[0]?.payload).toMatchObject({ type: "sitrep.answer", data: { askId: "ask-synthetic", action: "answer", choice: "careful" } });
});

test("typed Ask me later offers three presets and appends owner history without creating an answer", async () => {
  const fixture = typedFixture(syntheticRecord("ask"));
  const view = await mount(fixture.source);
  const article = card(view.host, String(fixture.entry.state.card.title));
  await act(async () => button(article, "Ask me later").click());
  expect(article.querySelector('section[aria-label="Ask me later"]')?.querySelectorAll("button").length).toBe(3);
  expect(hasButton(article, "Next week")).toBe(false);
  await act(async () => button(article, "Tomorrow morning").click());
  expect(fixture.entry.viewEvents).toContainEqual(expect.objectContaining({ kind: "snoozed", snoozedUntil: expect.any(String), createdAt: SITREP_NOW }));
  expect(fixture.saved).toEqual([]);
  expect(fixture.owner.answers).toEqual([]);
});

test("matching display labels never turn an unresolved owner into an authenticated message destination", async () => {
  const fixture = typedFixture(syntheticRecord("ask"));
  fixture.entry.recipientRoute = { recipients: [], unresolved: ["SyntheticOfficer"] };
  const view = await mount(fixture.source);
  const article = card(view.host, String(fixture.entry.state.card.title));
  await act(async () => button(article, "Leave a comment for SyntheticOfficer").click());
  await enter(article, "Leave a comment for SyntheticOfficer", "Keep this held until its actual recipient is mapped.");
  const timer = installFakeClock(); clock = timer;
  await act(async () => button(article, "Send").click());
  await timer.advance(5000);
  expect(fixture.saved).toEqual([]);
  expect(fixture.owner.heldNotes).toContainEqual(expect.objectContaining({ intendedRecipient: "SyntheticOfficer", text: "Keep this held until its actual recipient is mapped." }));
  timer.restore(); clock = undefined;
  setSystemTime(new Date(SITREP_NOW));
  await view.unmount();
  const reopened = await mount(fixture.source);
  const thread = card(reopened.host, String(fixture.entry.state.card.title)).querySelector('section[aria-label="Comments"]');
  expect(thread?.textContent).toContain("Keep this held until its actual recipient is mapped.");
  expect(thread?.textContent).toContain("Not sent · saved until SyntheticOfficer can get it");
  expect(fixture.saved).toEqual([]);
});

test("an explicit owner note shows its approved recipients and sends a message without answering", async () => {
  const fixture = typedFixture(syntheticRecord("ask"));
  fixture.entry.recipientRoute = { recipients: [{ recipientKey: "approved-officer", legacyName: "SyntheticOfficer", runtimeTarget: { agentId: "00000000-0000-4000-8000-000000000002", provider: "omp" } }], unresolved: [] };
  const view = await mount(fixture.source);
  const article = card(view.host, String(fixture.entry.state.card.title));
  await details(article);
  expect(article.textContent).toContain("Messages on this card go to: SyntheticOfficer · 00000000-0000-4000-8000-000000000002");
  await act(async () => button(article, "Leave a comment for SyntheticOfficer").click());
  await enter(article, "Leave a comment for SyntheticOfficer", "Explicitly send this update.");
  const timer = installFakeClock(); clock = timer;
  await act(async () => button(article, "Send").click());
  expect(fixture.saved).toEqual([]);
  await timer.advance(5000);
  expect(fixture.saved[0]?.response.kind).toBe("message");
  expect(fixture.saved[0]?.payload).toMatchObject({ type: "sitrep.thread", data: { text: "Explicitly send this update.", delivery: { version: 1, targets: [{ recipientKey: "approved-officer", agentId: "00000000-0000-4000-8000-000000000002", provider: "omp" }] } } });
  expect(fixture.owner.answers).toEqual([]);
  await show(view.host, "Needs action");
  expect(answers(card(view.host, String(fixture.entry.state.card.title))) !== null).toBe(true);
});

test("a typed information card cannot manufacture a human question from its extension payload", async () => {
  const fixture = typedFixture(syntheticRecord("ask"));
  fixture.entry.state.card.needsResponse = false;
  const view = await mount(fixture.source);
  const article = card(view.host, String(syntheticRecord("ask").title));
  expect(article.querySelector('[aria-label="Your own answer"]') === null).toBe(true);
  expect(answers(article)).toBeNull();
  expect(fixture.saved).toEqual([]);
});

test("matching display authors cannot fold an approval from a different registered source into this question", async () => {
  const parent = typedFixture(syntheticRecord("ask"));
  const part = { ...syntheticRecord("approval"), approvalType: "secret", approvalKind: undefined, name: "SYNTHETIC_KEY", url: "https://secrets.tinycloud.xyz/request?fixture=synthetic", forAsk: { id: "ask-synthetic" } };
  delete part.approvalKind;
  const approval = typedFixture(part);
  const askPayload = parseSitrepCardPayload(parent.entry.state.card.payload?.sitrep);
  const partPayload = parseSitrepCardPayload(approval.entry.state.card.payload?.sitrep);
  if (askPayload?.record.kind !== "ask" || partPayload?.record.kind !== "approval") throw new Error("Invalid synthetic fold fixture");
  expect(foldsInto(partPayload.record, askPayload.record)).toBe(true);
  approval.entry.source = { ...approval.entry.source, sourceId: "other-source", agentDid: "did:key:other-registered-source", output: { ...approval.entry.source.output, database: "xyz.tinycloud.tinychat/feed/feed_output_other" }, responses: { ...approval.entry.source.responses, database: "xyz.tinycloud.tinychat/feed/feed_responses_other" } };
  parent.snapshot.entries.push(approval.entry);
  const view = await mount(parent.source);
  const parentCard = card(view.host, parent.entry.state.card.title);
  expect(parentCard.querySelector('[aria-label="Folded approval step"]') === null).toBe(true);
  expect(card(view.host, approval.entry.state.card.title) !== parentCard).toBe(true);
});

test("a failed card message keeps its exact words until Retry saves them", async () => {
  const fixture = typedFixture(syntheticRecord("ask"));
  const send = fixture.source.sendMessage!;
  let fail = true;
  fixture.source.sendMessage = async (...args) => { if (fail) { fail = false; throw new Error("Isolated message write refused"); } return send(...args); };
  const view = await mount(fixture.source);
  const article = card(view.host, String(fixture.entry.state.card.title));
  await act(async () => button(article, "Leave a comment for SyntheticOfficer").click());
  await enter(article, "Leave a comment for SyntheticOfficer", "Keep this exact draft after the refused write.");
  const timer = installFakeClock(); clock = timer;
  await act(async () => button(article, "Send").click());
  await timer.advance(5000);
  const failed = article.querySelector('[data-outgoing="error"]');
  expect(failed?.textContent).toContain("Keep this exact draft after the refused write.");
  expect(fixture.saved).toEqual([]);
  await act(async () => button(failed!, "Retry").click());
  expect(article.querySelector('[data-outgoing="error"]')).toBeNull();
  expect(fixture.owner.answers).toEqual([]);
  expect(fixture.saved[0]?.payload).toMatchObject({ type: "sitrep.thread", data: { text: "Keep this exact draft after the refused write." } });
});

test("open cards in one named group fold together without losing their separate response identities", async () => {
  const first = typedFixture({ ...syntheticRecord("ask"), group: "Synthetic rollout" });
  const second = typedFixture({ ...syntheticRecord("task"), group: "Synthetic rollout" });
  first.snapshot.entries.push(second.entry);
  const view = await mount(first.source);
  const group = view.host.querySelector<HTMLElement>('section[aria-label="Card group Synthetic rollout"]');
  if (!group) throw new Error("Named group is not shown");
  const disclosure = group.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
  expect(disclosure.getAttribute("aria-expanded")).toBe("false");
  expect(group.querySelector("article")).toBeNull();
  await act(async () => disclosure.click());
  expect(disclosure.getAttribute("aria-expanded")).toBe("true");
  await openAll(group);
  const ask = card(group, first.entry.state.card.title);
  const task = card(group, second.entry.state.card.title);
  // Each member keeps its own controls: the question its answers, the task its steps.
  expect(answers(ask) !== null).toBe(true);
  expect(answers(task)).toBeNull();
  expect(task.querySelector('input[type="checkbox"]') !== null).toBe(true);
  expect(ask.querySelector('input[type="checkbox"]')).toBeNull();
  expect(first.saved).toEqual([]);
});

test("a tapped typed option counts down in its own row, Undo there writes nothing, and a written answer goes after 5 s", async () => {
  const fixture = typedFixture(syntheticRecord("ask"));
  const view = await mount(fixture.source);
  const article = card(view.host, String(fixture.entry.state.card.title));
  const timer = installFakeClock(); clock = timer;
  await act(async () => option(article, "Quick option").click());
  expect(answers(article)?.textContent).toContain("Sends in 5s");
  expect(undoPill(article)).toBeNull();
  await act(async () => button(answers(article)!, "Undo").click());
  await timer.advance(10_000);
  expect(fixture.saved).toEqual([]);
  await act(async () => option(article, "Your own answer").click());
  await enter(article, "Your own answer", "Only after the synthetic check.");
  await act(async () => button(answers(article)!, "Send").click());
  await timer.advance(4000);
  expect(fixture.saved).toEqual([]);
  await timer.advance(1000);
  expect(fixture.saved).toHaveLength(1);
  expect(fixture.saved[0]?.payload).toMatchObject({ type: "sitrep.answer", data: { askId: "ask-synthetic", action: "answer", text: "Only after the synthetic check." } });
  expect(fixture.saved[0]?.response).not.toHaveProperty("choiceId");
});

test("a proceeding question accepts its actual default instead of silently substituting its recommendation", async () => {
  const fixture = typedFixture({ ...syntheticRecord("ask"), mode: "proceeding", default: "quick", recommend: "careful", decideBy: "2099-01-01T00:00:00.000Z" });
  const view = await mount(fixture.source);
  const timer = installFakeClock(); clock = timer;
  await act(async () => button(view.host, "Fine, go ahead").click());
  expect(fixture.saved).toEqual([]);
  await timer.advance(5000);
  expect(fixture.saved[0]?.payload).toMatchObject({ type: "sitrep.answer", data: { action: "accept-default", choice: "quick" } });
});

test("an explicit owner note discloses only to resolved recipients and retains each unrouted intent privately", async () => {
  const fixture = typedFixture({ ...syntheticRecord("task"), owner: "SyntheticOwner / MissingOfficer" });
  fixture.entry.recipientRoute = { recipients: [{ recipientKey: "known-owner", legacyName: "SyntheticOwner", runtimeTarget: { agentId: "00000000-0000-4000-8000-000000000001" } }], unresolved: ["MissingOfficer"] };
  const view = await mount(fixture.source);
  const article = card(view.host, String(fixture.entry.state.card.title));
  await details(article);
  expect(article.textContent).toContain("Messages on this card go to: SyntheticOwner · 00000000-0000-4000-8000-000000000001");
  await act(async () => button(article, "Leave a comment for SyntheticOwner").click());
  await enter(article, "Leave a comment for SyntheticOwner", "An explicit bounded owner note.");
  const timer = installFakeClock(); clock = timer;
  await act(async () => button(article, "Send").click());
  await timer.advance(5000);
  expect(fixture.saved[0]?.payload).toMatchObject({ type: "sitrep.thread", data: { text: "An explicit bounded owner note.", delivery: { targets: [{ recipientKey: "known-owner", agentId: "00000000-0000-4000-8000-000000000001" }] } } });
  expect(fixture.owner.heldNotes).toContainEqual(expect.objectContaining({ intendedRecipient: "MissingOfficer", text: "An explicit bounded owner note." }));
  expect(fixture.saved[0]?.response.kind).toBe("message");
});

test("an engaged folded approval keeps its exact code draft and old identity when a newer issuance arrives", async () => {
  const parent = typedFixture(syntheticRecord("ask"));
  const grant: Record<string, unknown> = { ...syntheticRecord("approval"), approvalType: "openkey", codeExpected: true, names: ["SYNTHETIC_KEY"], url: "https://openkey.so/delegate?fixture=synthetic", forAsk: { id: "ask-synthetic" } };
  delete grant.approvalKind;
  const child = typedFixture(grant);
  parent.snapshot.entries.push(child.entry);
  const publishedOldChild = structuredClone(child.entry);
  const load = parent.source.load;
  parent.source.load = async (focused) => {
    const snapshot = await load();
    if (focused) {
      if (homeFeedKey(focused) === homeFeedKey(publishedOldChild)) snapshot.focusedEntry = { ...structuredClone(publishedOldChild), currentIssuance: false };
      else if (homeFeedKey(focused) === homeFeedKey(parent.entry)) snapshot.focusedEntry = structuredClone(parent.entry);
      else throw new Error("Synthetic canonical identity is not stored");
    }
    return snapshot;
  };
  const view = await mount(parent.source);
  const parentCard = card(view.host, parent.entry.state.card.title);
  const step = parentCard.querySelector<HTMLElement>('[aria-label="Folded approval step"]');
  if (!step) throw new Error("Folded approval step is missing");
  // The owner engages the folded step: focus and tap in the always-visible code field, then type.
  const originalInput = step.querySelector<HTMLInputElement>('[aria-label="Approval code"]');
  if (!originalInput) throw new Error("Folded approval input is missing");
  await act(async () => { originalInput.focus(); originalInput.click(); });
  await enter(step, "Approval code", "SYNTHETIC-ORIGINAL-DRAFT");
  const replacement = structuredClone(child.entry);
  replacement.state.card = { ...replacement.state.card, revision: 2, issuanceId: "replacement-consent", payload: { sitrep: { version: 1, record: { ...grant, url: "https://openkey.so/delegate?fixture=reissued", issuedAt: SITREP_NOW } } } };
  parent.snapshot.entries = [parent.entry, replacement];
  await act(async () => parent.notify());
  expect(card(view.host, parent.entry.state.card.title).querySelector('[aria-label="Folded approval step"] [aria-label="Approval code"]') === originalInput).toBe(true);
  expect(originalInput.value).toBe("SYNTHETIC-ORIGINAL-DRAFT");
  expect(originalInput.disabled).toBe(true);
  // The successor is reached only by explicit navigation from the old request.
  expect(button(step, "Open the new request").disabled).toBe(false);
  expect(parent.saved).toEqual([]);
});

test("an officer reply cannot inherit an owner's receipt merely by reusing its message id", async () => {
  const fixture = typedFixture(syntheticRecord("ask"));
  const messageId = "20261029T110000000Z-00000000000000000000000000000001";
  fixture.owner.threads.push(
    { side: "sam", kind: "ask", id: "ask-synthetic", messageId, at: "2026-10-29T11:00:00.000Z", text: "Original owner message" },
    { side: "officer", kind: "ask", id: "ask-synthetic", messageId, at: "2026-10-29T11:00:00.000Z", from: "SyntheticOfficer", text: "Separate incoming officer message" },
  );
  const posted = fixture.entry.state.card;
  const identity = { cardId: posted.cardId, revision: posted.revision, issuanceId: posted.issuanceId };
  fixture.entry.responses = [{ ...identity, responseId: "owner-message-response", sequence: 1, kind: "message", createdAt: SITREP_NOW, text: "Card message saved" }];
  fixture.entry.responseHandling = { "owner-message-response": { acknowledgement: { ...identity, responseId: "owner-message-response", handlingId: "owner-message-ack", phase: "acknowledged", createdAt: SITREP_NOW }, outcome: null } };
  Object.assign(fixture.owner, { threadResponses: { [JSON.stringify(["ask", "ask-synthetic", messageId])]: "owner-message-response" } });
  const view = await mount(fixture.source);
  const items = [...card(view.host, posted.title).querySelectorAll('[aria-label="Comments"] li')];
  expect(items.find((item) => item.textContent?.includes("Original owner message"))?.textContent).toContain("Seen by SyntheticOfficer");
  expect(items.find((item) => item.textContent?.includes("Separate incoming officer message"))?.textContent).not.toContain("Seen by SyntheticOfficer");
});

test("an unresolved original thread destination is held instead of silently resending to the publisher", async () => {
  const fixture = typedFixture(syntheticRecord("ask"));
  const messageId = "20261029T110100000Z-00000000000000000000000000000003";
  fixture.owner.threads.push({ side: "sam", kind: "ask", id: "ask-synthetic", messageId, at: "2026-10-29T11:01:00.000Z", text: "Keep this original recipient intent." });
  fixture.owner.deliveries.push({ sourceKey: "watch.threads.json", eventSourceKey: `xyz.tinycloud.rocinante/sam/thread/ask/ask-synthetic/${messageId}.json`, publisherId: "legacy", identity: { cardId: fixture.entry.state.card.cardId, revision: 1, issuanceId: "synthetic-issuance" }, responseId: "held-thread-response", recipientKey: "unmapped-owner", state: "unconfirmed", routedTo: "owner", dispatch: "never", evidence: "explicit", originalReceipt: { state: "unconfirmed" } });
  fixture.entry.threadRoutes = { [JSON.stringify(["ask", "ask-synthetic", messageId])]: { kind: "held", unresolved: ["UnmappedOwner"] } };
  const view = await mount(fixture.source);
  const article = card(view.host, String(fixture.entry.state.card.title));
  const thread = article.querySelector<HTMLElement>('section[aria-label="Comments"]');
  expect(thread?.textContent).toContain("Keep this original recipient intent.");
  expect(thread?.textContent).toContain("UnmappedOwner");
  // No "Send again": the original destination isn't connected, so nothing may go to the publisher instead.
  expect(hasButton(thread!, "Send again")).toBe(false);
  expect(fixture.saved).toEqual([]);
});

test("a card its agent closed leaves the live feed and shows in History, marked Closed", async () => {
  const record = { ...syntheticRecord("ask"), status: "superseded", closedAt: SITREP_NOW };
  const fixture = typedFixture(record);
  const view = await mount(fixture.source);
  const titled = () => [...view.host.querySelectorAll('section[aria-label="Needs you"] article, section[aria-label="Updates"] article')].filter((node) => [...node.children].some((child) => child.tagName === "H2" && child.textContent === record.title));
  // Neither in All nor in Needs action.
  expect(titled().length).toBe(0);
  await show(view.host, "Needs action");
  expect(titled().length).toBe(0);
  await show(view.host, "History");
  const closed = card(view.host, String(record.title));
  expect(closed.querySelector("[data-status]")?.textContent).toBe("Closed");
  expect(fixture.saved).toEqual([]);
});

/**
 * Rocinante closes the ask with `status`, which publishes a new revision of the card. As in the store, Sam's answers stay
 * with the revision he answered and the closing revision carries none (ownerCardKey). Then History's statuses for it.
 */
async function closeInNewRevision(fixture: ReturnType<typeof typedFixture>, host: HTMLElement, status: string) {
  const answered: HomeFeedEntry = { ...structuredClone(fixture.entry), owner: { ...emptySitrepOwnerData(), answers: structuredClone(fixture.owner.answers) as never } };
  const closing = structuredClone(fixture.entry);
  closing.state = { ...closing.state, response: null, card: { ...closing.state.card, revision: 2, issuanceId: "closing-issuance", payload: { sitrep: { version: 1, record: { ...syntheticRecord("ask"), status, closedAt: SITREP_NOW } } } } };
  closing.view = { ...closing.view, revision: 2, issuanceId: "closing-issuance" };
  closing.owner = emptySitrepOwnerData();
  fixture.snapshot.entries = [closing];
  fixture.snapshot.historicalEntries = [answered];
  fixture.notify();
  await act(async () => { await Promise.resolve(); });
  await show(host, "History");
  const title = String(fixture.entry.state.card.title);
  return [...host.querySelectorAll("article")].filter((node) => [...node.children].some((child) => child.tagName === "H2" && child.textContent === title)).map((node) => node.querySelector("[data-status]")?.textContent);
}

test("an ask Sam answered that its agent then closes in a new revision is one card in History, reading Answered", async () => {
  const fixture = typedFixture(syntheticRecord("ask"));
  restore ??= installDom();
  window.localStorage.setItem("tinychat:feed-view-mode:v1", "compact");
  const view = await mount(fixture.source);
  const timer = installFakeClock(); clock = timer;
  await act(async () => option(card(view.host, String(fixture.entry.state.card.title)), "Careful option").click());
  await timer.advance(5000);
  expect(fixture.saved).toHaveLength(1);
  expect(await closeInNewRevision(fixture, view.host, "answered")).toEqual(["Answered"]);
  window.localStorage.removeItem("tinychat:feed-view-mode:v1");
});

test("current status reads Answered: the History card of an ask its agent closed in a new revision, with every card open", async () => {
  const fixture = typedFixture(syntheticRecord("ask"));
  const view = await mount(fixture.source);
  const timer = installFakeClock(); clock = timer;
  await act(async () => option(card(view.host, String(fixture.entry.state.card.title)), "Careful option").click());
  await timer.advance(5000);
  expect(fixture.saved).toHaveLength(1);
  const statuses = await closeInNewRevision(fixture, view.host, "answered");
  // The card the owner was answering may still sit in Updates on its own issuance (reading Waiting); the one in History is current.
  expect(statuses.at(-1)).toBe("Answered");
  expect(statuses.filter((status) => status === "Answered")).toHaveLength(1);
});

test("a typed ask's timing line says Due and Expires in the feed's words; one that never expires says nothing of it", async () => {
  const due = typedFixture({ ...syntheticRecord("ask"), deadline: SITREP_NOW });
  const dueView = await mount(due.source);
  const dueLine = [...card(dueView.host, String(due.entry.state.card.title)).querySelectorAll("p")].find((node) => node.textContent?.startsWith("Due "));
  expect(dueLine?.textContent).toContain(" · Expires ");
  await dueView.unmount();
  const never = typedFixture({ ...syntheticRecord("ask"), expiresAt: "never" });
  const neverView = await mount(never.source);
  const text = card(neverView.host, String(never.entry.state.card.title)).textContent ?? "";
  expect(text).not.toContain("Expires");
  expect(text).not.toContain("expiry");
});

test("Drop this card on a typed ask sends one drop answer for its agent, and there is no separate Skip", async () => {
  const fixture = typedFixture(syntheticRecord("ask"));
  const view = await mount(fixture.source);
  const article = card(view.host, String(fixture.entry.state.card.title));
  expect(hasButton(article, "Skip this question")).toBe(false);
  const timer = installFakeClock(); clock = timer;
  await act(async () => button(article, "Drop this card").click());
  await timer.advance(5000);
  // One answer, the same one the board reads as "drop it"; no owner-action message beside it.
  expect(fixture.saved).toHaveLength(1);
  expect(fixture.saved[0]?.response.kind).toBe("answer");
  expect(fixture.saved[0]?.payload).toMatchObject({ type: "sitrep.answer", data: { askId: "ask-synthetic", action: "drop" } });
  // The card goes, as Drop says: out of the live feed, in History marked Dropped.
  fixture.notify();
  await act(async () => { await Promise.resolve(); });
  const titled = () => [...view.host.querySelectorAll('section[aria-label="Needs you"] article, section[aria-label="Updates"] article')].filter((node) => [...node.children].some((child) => child.tagName === "H2" && child.textContent === fixture.entry.state.card.title));
  expect(titled().length).toBe(0);
  await show(view.host, "History");
  expect(card(view.host, String(fixture.entry.state.card.title)).querySelector("[data-status]")?.textContent).toBe("Dropped");
});

test("an ask Sam dropped that its agent then closes in a new revision is one card in History, still Dropped", async () => {
  const fixture = typedFixture(syntheticRecord("ask"));
  const view = await mount(fixture.source);
  const timer = installFakeClock(); clock = timer;
  await act(async () => button(card(view.host, String(fixture.entry.state.card.title)), "Drop this card").click());
  await timer.advance(5000);
  expect(fixture.saved).toHaveLength(1);
  expect(await closeInNewRevision(fixture, view.host, "dropped")).toEqual(["Dropped"]);
});

const LONG_HOST_URL = `https://reports-for-the-quarterly-release-review.${"deeply-nested-subdomain.".repeat(5)}synthetic-example.ts.net/final-review.md?ref=${"x".repeat(60)}`;

test("an open card's links are separate chips, each reading its label then its host, keeping the full address", async () => {
  const links = [{ label: "Private report", url: "https://reports.synthetic-example.ts.net/rehearsal.md" }, { label: "Release review", url: LONG_HOST_URL }, { label: "TC-1149", url: "https://linear.app/tinycloud-labs/issue/TC-1149" }];
  const fixture = typedFixture({ ...syntheticRecord("ask"), links });
  const view = await mount(fixture.source);
  const article = card(view.host, String(fixture.entry.state.card.title));
  const chips = [...article.querySelectorAll<HTMLAnchorElement>('nav[aria-label="Card reports and sources"] a')];
  expect(chips.map((chip) => chip.getAttribute("href"))).toEqual(links.map((link) => link.url));
  // One line each: the label, a separator, the host (no path, no scheme), in that order.
  expect([...chips[0]!.querySelectorAll("span")].map((node) => node.textContent)).toEqual(["Private report", "·", "reports.synthetic-example.ts.net"]);
  expect([...chips[1]!.querySelectorAll("span")].map((node) => node.textContent)[0]).toBe("Release review");
  expect([...chips[1]!.querySelectorAll("span")].map((node) => node.textContent)[2]).toBe(new URL(LONG_HOST_URL).hostname);
  // A host cut off to fit is still readable in full as the chip's tooltip, and the link opens a new tab safely.
  expect(chips[1]!.getAttribute("title")).toBe(LONG_HOST_URL);
  expect(chips[1]!.getAttribute("target")).toBe("_blank");
  expect(chips[1]!.getAttribute("rel")).toContain("noopener");
});

test("a Linear ticket in card text is a link to its issue; text that only looks like one, and a ticket inside a link, are not", async () => {
  const base = syntheticRecord("ask") as { context: Record<string, unknown> };
  const record = { ...base, context: { ...base.context, whyNow: "Waits on TC-1149, hash SHA-256, and https://linear.app/tinycloud-labs/issue/TC-77 for the rest.", known: ["Also gates TC-1162."] } };
  const fixture = typedFixture(record);
  const view = await mount(fixture.source);
  const article = card(view.host, String(fixture.entry.state.card.title));
  const anchors = [...article.querySelectorAll<HTMLAnchorElement>("a")];
  const ticket = anchors.find((node) => node.textContent === "TC-1149");
  expect(ticket?.getAttribute("href")).toBe("https://linear.app/tinycloud-labs/issue/TC-1149");
  expect(ticket?.getAttribute("target")).toBe("_blank");
  expect(anchors.some((node) => node.textContent === "SHA-256")).toBe(false);
  // The URL that already contains TC-77 stays one link, and nothing is a link inside a link.
  expect(anchors.filter((node) => node.getAttribute("href")?.endsWith("/TC-77"))).toHaveLength(1);
  expect(article.querySelectorAll("a a")).toHaveLength(0);
  // The fact behind the fold links too.
  expect(anchors.find((node) => node.textContent === "TC-1162")?.getAttribute("href")).toBe("https://linear.app/tinycloud-labs/issue/TC-1162");
});

test("a card open in its row is one article inside the list's own item, not a card inside another card", async () => {
  const fixture = typedFixture(syntheticRecord("ask"));
  const view = await mount(fixture.source);
  const article = card(view.host, String(fixture.entry.state.card.title));
  expect(article.parentElement!.closest("article")).toBeNull();
  expect(article.querySelector("article")).toBeNull();
  expect(article.closest("li")!.parentElement!.tagName).toBe("UL");
});

// Late answers (TC-4645). An expired ask or task can still be answered; the card says its agent may no longer be waiting.
const PAST = "2026-10-29T11:00:00.000Z";
const STILL = "You can still answer. SyntheticOfficer may no longer be waiting for it.";
const LATE = "You answered after it expired. SyntheticOfficer may not act on it.";
const LATE_DONE = "You marked it done after it expired. SyntheticOfficer may not act on it.";
function sectionIds(host: ParentNode, label: string) {
  return [...host.querySelectorAll<HTMLElement>(`section[aria-label="${label}"] li[data-card-key]`)].map((node) => (JSON.parse(node.dataset.cardKey!) as [string, string])[1]);
}
function rowOf(host: ParentNode, cardId: string) {
  return [...host.querySelectorAll<HTMLElement>("li[data-card-key]")].find((node) => (JSON.parse(node.dataset.cardKey!) as [string, string])[1] === cardId)!;
}
/** The agent's receipt for the card's latest answer, as Home reads it back from the agent's output. */
function takeUp(fixture: ReturnType<typeof typedFixture>, how: "acknowledgement" | "outcome") {
  const response = fixture.entry.state.response!;
  const at = { cardId: response.cardId, revision: response.revision, issuanceId: response.issuanceId, responseId: response.responseId, createdAt: SITREP_NOW };
  const sourceKey = `owner-response/${response.responseId}`;
  Object.assign(fixture.owner, { responseOrigins: { [response.responseId]: { sourceKey, eventKey: sourceKey } } });
  fixture.entry.responses = [response as never];
  if (how === "acknowledgement") fixture.entry.state.acknowledgement = at as never;
  else fixture.entry.state.outcome = { ...at, phase: "succeeded" } as never;
}

for (const how of ["acknowledgement", "outcome"] as const) {
  test(`a late answer to an expired ask is sent, stays in History waiting on its agent, and says it may not act until its ${how}`, async () => {
    const record = { ...syntheticRecord("ask"), expiresAt: PAST };
    const fixture = typedFixture(record);
    const view = await mount(fixture.source);
    const cardId = fixture.entry.state.card.cardId;
    expect(sectionIds(view.host, "History")).toEqual([cardId]);
    expect(rowOf(view.host, cardId).textContent).toContain("Expired");
    let article = card(view.host, String(record.title));
    expect(article.textContent).toContain(STILL);
    expect(article.textContent).not.toContain(LATE);

    const timer = installFakeClock(); clock = timer;
    await act(async () => option(article, "Quick option").click());
    await timer.advance(5000);
    expect(fixture.saved.map((write) => write.payload?.type)).toEqual(["sitrep.answer"]);
    expect(fixture.saved[0]?.payload?.data).toMatchObject({ askId: record.id, action: "answer", choice: "quick" });

    await act(async () => fixture.notify());
    await openAll(view.host);
    // No new pill: it reads Waiting on its agent, not Expired, and stays in History.
    expect(sectionIds(view.host, "History")).toEqual([cardId]);
    expect(sectionIds(view.host, "Needs you")).toEqual([]);
    // The row's pill is the short form of cardStatus's "Waiting on SyntheticOfficer" (cardStatus.test.ts).
    expect(rowOf(view.host, cardId).textContent).toContain("Waiting");
    expect(rowOf(view.host, cardId).textContent).not.toContain("Expired");
    article = card(view.host, String(record.title));
    expect(article.textContent).toContain(LATE);
    expect(article.textContent).not.toContain(STILL);
    expect(article.textContent).toContain("This card is now expired · ");

    takeUp(fixture, how);
    await act(async () => fixture.notify());
    await openAll(view.host);
    article = card(view.host, String(record.title));
    expect(article.textContent).not.toContain(LATE);
    expect(sectionIds(view.host, "History")).toEqual([cardId]);
    expect(rowOf(view.host, cardId).textContent).not.toContain("Expired");
  });
}

test("a comment on an expired ask is sent to its agent", async () => {
  const record = { ...syntheticRecord("ask"), status: "expired", expiredAt: PAST };
  const fixture = typedFixture(record);
  const view = await mount(fixture.source);
  const article = card(view.host, String(record.title));
  await act(async () => button(article, "Leave a comment for SyntheticOfficer").click());
  await enter(article, "Leave a comment for SyntheticOfficer", "Is this still useful?");
  const timer = installFakeClock(); clock = timer;
  await act(async () => button(article, "Send").click());
  await timer.advance(5000);
  expect(fixture.saved.map((write) => [write.response.kind, write.payload?.type])).toEqual([["message", "sitrep.thread"]]);
  expect(fixture.saved[0]?.payload?.data).toMatchObject({ side: "sam", kind: "ask", id: record.id, text: "Is this still useful?" });
});

test("an expired ask that already went ahead says only that, once, and still takes an answer", async () => {
  const record = { ...syntheticRecord("ask"), mode: "proceeding", default: "quick", decideBy: "2026-10-29T10:00:00.000Z", proceededAt: "2026-10-29T10:01:00.000Z", status: "expired", expiredAt: PAST };
  const fixture = typedFixture(record);
  const view = await mount(fixture.source);
  const article = card(view.host, String(record.title));
  expect(article.textContent).toContain("This card is now expired · ");
  await details(article);
  expect(article.textContent?.split("A new answer can't undo that.").length).toBe(2);
  expect(article.textContent).toMatch(/Went ahead .+\. A new answer can't undo that\./);
  expect(article.textContent).not.toContain(STILL);
  expect(answers(article) !== null).toBe(true);
  expect(option(article, "Careful option").disabled).toBe(false);
  for (const label of ["Fine, go ahead", "Ask me later", "Drop this card", "Pin to top"]) expect(hasButton(article, label)).toBe(false);
});

test("an expired task can still be marked done, and then says its agent may not act on it until it takes it up", async () => {
  const record = { ...syntheticRecord("task"), expiresAt: PAST };
  const fixture = typedFixture(record);
  const view = await mount(fixture.source);
  let article = card(view.host, String(record.title));
  expect(article.textContent).toContain("You can still mark it done. SyntheticOfficer may no longer be waiting for it.");
  expect(article.textContent).not.toContain("Goes to SyntheticOfficer.");
  for (const label of ["Ask me later", "Drop this card", "Pin to top"]) expect(hasButton(article, label)).toBe(false);
  const timer = installFakeClock(); clock = timer;
  await act(async () => button(article, "Mark done").click());
  await timer.advance(5000);
  expect(fixture.ownerWrites[0]?.state).toMatchObject({ kind: "task", doneAt: expect.any(String) });
  await act(async () => fixture.notify());
  await openAll(view.host);
  article = card(view.host, String(record.title));
  expect(article.textContent).toContain(LATE_DONE);
  expect(article.textContent).not.toContain(LATE);
  expect(sectionIds(view.host, "History")).toEqual([fixture.entry.state.card.cardId]);
  fixture.entry.state.acknowledgement = { cardId: fixture.entry.state.card.cardId, revision: 1, issuanceId: "synthetic-issuance", responseId: "task-done", createdAt: SITREP_NOW } as never;
  await act(async () => fixture.notify());
  await openAll(view.host);
  expect(card(view.host, String(record.title)).textContent).not.toContain(LATE_DONE);
});
