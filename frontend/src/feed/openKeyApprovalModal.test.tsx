import { afterEach, beforeEach, describe, expect, spyOn, setSystemTime, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Capacitor } from "@capacitor/core";
import type { NewFeedMessage, NewFeedResponse } from "@tinycloud/sdk-services/feed";
import { installDom } from "@/test/dom";
import { nativeBrowser } from "./inAppLink";
import {
  buildOpenKeyApprovalEmbedUrl,
  isEmbeddableOpenKeyApprovalUrl,
  isValidApprovalCode,
  OPENKEY_ORIGIN,
  parseOpenKeyApprovalMessage,
} from "./openKeyApprovalEmbed";
import type { HomeFeedEntry, HomeFeedSnapshot, HomeFeedSource } from "./feedStoreTypes";
import { redactedCard } from "./redactedCard";
import { OPENKEY_ONE_TAP_VALID_RECORD, OPENKEY_ONE_TAP_VALID_URL } from "./sitrep.conformance";
import { SITREP_CONTEXT, SITREP_NOW } from "./sitrep.fixtures";

const { FeedViewEntries } = await import("./FeedView");

const DELEGATE_URL = "https://openkey.so/delegate?did=did%3Akey%3Az6MkTest&host=https%3A%2F%2Fnode.tinycloud.xyz";

let cleanupDom: (() => void) | undefined;
let root: Root | undefined;
let host: HTMLDivElement | undefined;
let spies: Array<{ mockRestore: () => void }> = [];
let savedTauri: unknown;
let hadTauri = false;

beforeEach(() => {
  setSystemTime(new Date(SITREP_NOW));
  cleanupDom = installDom();
  hadTauri = "__TAURI_INTERNALS__" in window;
  savedTauri = (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  spies = [];
});

afterEach(async () => {
  if (root) {
    await act(async () => root!.unmount());
    root = undefined;
  }
  host?.remove();
  host = undefined;
  for (const spy of spies.splice(0)) spy.mockRestore();
  if (hadTauri) {
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = savedTauri;
  } else {
    delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  }
  cleanupDom?.();
  cleanupDom = undefined;
  setSystemTime();
});

type PrivatePayload = { type: string; version: number; data: unknown };

function makeRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...structuredClone(OPENKEY_ONE_TAP_VALID_RECORD),
    createdAt: "2026-10-29T11:30:00.000Z",
    updatedAt: "2026-10-29T11:30:00.000Z",
    issuedAt: "2026-10-29T11:30:00.000Z",
    expiresAt: "2026-10-29T14:00:00.000Z",
    from: "SyntheticAgent",
    body: "SyntheticAgent needs release signing access.",
    context: structuredClone(SITREP_CONTEXT),
    ...overrides,
  };
}

function makeCodeRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base = makeRecord({
    url: DELEGATE_URL,
    codeExpected: true,
    ...overrides,
  });
  delete base.expiresAt;
  return base;
}

function makeFixture(
  record: Record<string, unknown>,
  options: { saveError?: Error; messageError?: Error } = {},
) {
  const owner = {
    answers: [] as unknown[],
    states: [] as unknown[],
    claimDecisions: [] as unknown[],
    threads: [] as unknown[],
    threadResponses: {} as Record<string, string>,
    deliveries: [] as unknown[],
    heldNotes: [] as unknown[],
  };
  const sourceMeta = {
    sourceId: "synthetic-crew-relay",
    agentDid: "did:key:synthetic-publisher",
    label: "CrewRelay",
    output: { spaceId: "isolated-owner", database: "xyz.tinycloud.tinychat/feed/feed_output_synthetic" },
    responses: { spaceId: "isolated-owner", database: "xyz.tinycloud.tinychat/feed/feed_responses_synthetic" },
  };
  const makeEntry = (nextRecord: Record<string, unknown>, revision = 1, issuanceId = "issuance-1"): HomeFeedEntry => {
    const rawCard = {
      cardId: `synthetic-${String(nextRecord.kind)}-${String(nextRecord.id)}`,
      revision,
      issuanceId,
      kind: String(nextRecord.kind),
      needsResponse: true,
      title: String(nextRecord.title),
      body: String(nextRecord.body),
      urgency: 2,
      createdAt: String(nextRecord.createdAt),
      payload: { sitrep: { version: 1, record: nextRecord } },
    };
    return {
      source: sourceMeta,
      state: {
        card: redactedCard(rawCard, false),
        response: null,
        acknowledgement: null,
        outcome: null,
      },
      view: {
        sourceId: sourceMeta.sourceId,
        cardId: rawCard.cardId,
        revision,
        issuanceId,
      },
    };
  };

  let entries: HomeFeedEntry[] = [makeEntry(record)];
  const saved: Array<{ response: NewFeedResponse; payload?: PrivatePayload }> = [];
  const attempts: string[] = [];
  const told: Array<{ message: NewFeedMessage; payload?: PrivatePayload & { data: { text: string; messageId: string } } }> = [];
  const listeners = new Set<() => void>();

  const source: HomeFeedSource = {
    async load(focused) {
      const snapshot: HomeFeedSnapshot = { entries: structuredClone(entries), settings: { defaultSelector: "both" } };
      const focusedEntry = focused
        ? entries.find((candidate) => candidate.state.card.issuanceId === focused.state.card.issuanceId) ?? entries[0]
        : undefined;
      Object.assign(snapshot, {
        sitrep: structuredClone(owner),
        ...(focusedEntry ? { focusedEntry: structuredClone(focusedEntry) } : {}),
      });
      return snapshot;
    },
    async saveResponse(targetEntry, response, payload?: PrivatePayload) {
      if (options.saveError) throw options.saveError;
      saved.push(structuredClone({ response, ...(payload ? { payload } : {}) }));
      const value = { ...response, sequence: saved.length };
      targetEntry.state.response = value;
      const match = entries.find((candidate) => candidate.state.card.issuanceId === targetEntry.state.card.issuanceId);
      if (match) match.state.response = value;
      if (payload?.type === "sitrep.answer") {
        owner.answers.push({
          sourceKey: `owner-response/${response.responseId}`,
          card: { kind: record.kind, id: record.id },
          value: payload.data,
        });
      }
      return value;
    },
    async sendMessage(_target, message, payload) {
      attempts.push(message.responseId);
      if (options.messageError) throw options.messageError;
      const data = (payload as (typeof told)[number]["payload"])!.data;
      told.push(structuredClone({ message, payload: payload as (typeof told)[number]["payload"] }));
      owner.threads.push(data);
      owner.threadResponses[JSON.stringify([record.kind, record.id, data.messageId])] = message.responseId;
      return { ...message, sequence: saved.length + told.length };
    },
    async saveOwnerState() {},
    async saveHeldNote() {},
    async markSeen() {},
    async snooze() {},
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  return {
    source,
    saved,
    told,
    attempts,
    options,
    /** The agent's receipt for the last comment, as its runner writes it. */
    acknowledge() {
      const responseId = told.at(-1)!.message.responseId;
      for (const entry of entries) entry.responseHandling = { [responseId]: { acknowledgement: { responseId, createdAt: new Date().toISOString() } } } as unknown as HomeFeedEntry["responseHandling"];
      for (const listener of listeners) listener();
    },
    replaceWith(nextRecord: Record<string, unknown>, revision = 2, issuanceId = "issuance-2", keepPrior = true) {
      const prior = keepPrior ? entries.map((candidate) => ({ ...candidate, currentIssuance: false })) : [];
      entries = [...prior, { ...makeEntry(nextRecord, revision, issuanceId), currentIssuance: true }];
      for (const listener of listeners) listener();
    },
  };
}

async function mount(source: HomeFeedSource) {
  window.localStorage.setItem("tinychat:feed-view-mode:v1", "expanded");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<FeedViewEntries realEntries={[]} source={source} />);
  });
  const clicked = new Set<Element>();
  for (let i = 0; i < 10; i++) {
    const next = [...host.querySelectorAll<HTMLElement>("li[data-card-key]")]
      .filter((item) => !item.querySelector("article") && !item.closest("[inert]"))
      .map((item) => item.querySelector<HTMLButtonElement>('button[aria-expanded="false"]:not([aria-haspopup])'))
      .find((btn): btn is HTMLButtonElement => Boolean(btn && !clicked.has(btn)));
    if (!next) break;
    clicked.add(next);
    await act(async () => next.click());
  }
  await act(async () => {
    await Promise.resolve();
  });
  return host;
}

function getModal() {
  return document.body.querySelector<HTMLElement>("[data-openkey-approval-modal]");
}

function getIframe() {
  return getModal()?.querySelector<HTMLIFrameElement>("iframe") ?? null;
}

async function dispatchEmbedMessage(
  iframe: HTMLIFrameElement,
  data: unknown,
  options: { origin?: string; source?: MessageEventSource | null } = {},
) {
  const origin = options.origin ?? OPENKEY_ORIGIN;
  const source = "source" in options ? options.source : iframe.contentWindow;
  await act(async () => {
    const event = new window.MessageEvent("message", { origin, data });
    Object.defineProperty(event, "source", { value: source });
    window.dispatchEvent(event);
  });
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** Opens the card's OpenKey link in the modal and reports `result` from the frame. */
async function report(container: HTMLElement, url: string, result: { outcome: "approved" | "declined"; code?: string }) {
  const link = container.querySelector<HTMLAnchorElement>(`a[href="${url}"]`)!;
  await act(async () => { link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
  const iframe = getIframe()!;
  const requestId = new URL(iframe.src).searchParams.get("requestId")!;
  await dispatchEmbedMessage(iframe, { type: "openkey:approval:result", protocolVersion: 1, requestId, ...result });
  await flushMicrotasks();
}
const resultSection = (container: HTMLElement) => container.querySelector<HTMLElement>('[aria-label="OpenKey result"]');
const buttonNamed = (container: HTMLElement, name: string) => [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === name);
async function remount(source: HomeFeedSource) {
  await act(async () => root!.unmount());
  host!.remove();
  return mount(source);
}
/** Presses OK, then ends the undo window at once with its "send now" (a hidden page). */
async function pressOk(container: HTMLElement) {
  await act(async () => buttonNamed(resultSection(container)!, "OK")!.click());
  expect(container.ownerDocument.querySelector('[aria-label^="Undo,"]')).not.toBeNull();
  await act(async () => { window.dispatchEvent(new Event("pagehide")); });
  await flushMicrotasks();
}

describe("openKeyApprovalEmbed helpers", () => {
  test("checks URL eligibility strictly", () => {
    expect(isEmbeddableOpenKeyApprovalUrl(DELEGATE_URL)).toBe(true);
    expect(isEmbeddableOpenKeyApprovalUrl(OPENKEY_ONE_TAP_VALID_URL)).toBe(true);
    expect(isEmbeddableOpenKeyApprovalUrl(`https://openkey.so/a/bcl_${"a".repeat(22)}`)).toBe(false);
    expect(isEmbeddableOpenKeyApprovalUrl(`https://openkey.so/s/${"a".repeat(26)}`)).toBe(false);
    expect(isEmbeddableOpenKeyApprovalUrl("https://openkey.so/delegate?transportVersion=2")).toBe(false);
    expect(isEmbeddableOpenKeyApprovalUrl("https://openkey.so/delegate#tv2=abc")).toBe(false);
    expect(isEmbeddableOpenKeyApprovalUrl("https://evil.example/delegate")).toBe(false);
    expect(isEmbeddableOpenKeyApprovalUrl("http://openkey.so/delegate")).toBe(false);
    expect(isEmbeddableOpenKeyApprovalUrl("not a url")).toBe(false);
  });

  test("preserves existing query params and hash when building embed URL", () => {
    const built = new URL(buildOpenKeyApprovalEmbedUrl(OPENKEY_ONE_TAP_VALID_URL, "https://tinycloud.one", "req-12345678"));
    expect(built.origin).toBe("https://openkey.so");
    expect(built.pathname).toBe(new URL(OPENKEY_ONE_TAP_VALID_URL).pathname);
    expect(built.hash).toBe(new URL(OPENKEY_ONE_TAP_VALID_URL).hash);
    expect(built.searchParams.get("embed")).toBe("1");
    expect(built.searchParams.get("origin")).toBe("https://tinycloud.one");
    expect(built.searchParams.get("requestId")).toBe("req-12345678");
  });

  test("validates message envelope strictly", () => {
    expect(parseOpenKeyApprovalMessage({ type: "openkey:approval:ready", protocolVersion: 1, requestId: "req-1" }, "req-1")).toEqual({
      type: "openkey:approval:ready",
      protocolVersion: 1,
      requestId: "req-1",
    });
    expect(parseOpenKeyApprovalMessage({ type: "openkey:approval:resize", protocolVersion: 1, requestId: "req-1", height: 520 }, "req-1")).toEqual({
      type: "openkey:approval:resize",
      protocolVersion: 1,
      requestId: "req-1",
      height: 520,
    });
    expect(parseOpenKeyApprovalMessage({ type: "openkey:approval:resize", protocolVersion: 1, requestId: "req-1", height: 0 }, "req-1")).toBeNull();
    expect(parseOpenKeyApprovalMessage({ type: "openkey:approval:ready", protocolVersion: 2, requestId: "req-1" }, "req-1")).toBeNull();
    expect(parseOpenKeyApprovalMessage({ type: "openkey:approval:ready", protocolVersion: 1, requestId: "other" }, "req-1")).toBeNull();
    expect(parseOpenKeyApprovalMessage({ type: "openkey:approval:result", protocolVersion: 1, requestId: "req-1", outcome: "maybe" }, "req-1")).toBeNull();
    expect(parseOpenKeyApprovalMessage({ type: "openkey:approval:result", protocolVersion: 1, requestId: "req-1", outcome: "approved", code: "SF23-22CS" }, "req-1")).toEqual({
      type: "openkey:approval:result",
      protocolVersion: 1,
      requestId: "req-1",
      outcome: "approved",
      code: "SF23-22CS",
    });
    expect(isValidApprovalCode("SF23-22CS")).toBe(true);
    expect(isValidApprovalCode("https://openkey.so/delegate")).toBe(false);
    expect(isValidApprovalCode("AB CD")).toBe(false);
    expect(isValidApprovalCode("ab")).toBe(false);
  });
});

describe("OpenKeyApprovalModal inside SitrepCard", () => {
  test("1 & 2. plain click on durable code card opens modal, validates messages, and tells the agent the code without answering", async () => {
    const fixture = makeFixture(makeCodeRecord());
    const container = await mount(fixture.source);
    const link = container.querySelector<HTMLAnchorElement>(`a[href="${DELEGATE_URL}"]`)!;
    expect(link).not.toBeNull();

    let defaultPrevented = false;
    await act(async () => {
      const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
      link.dispatchEvent(event);
      defaultPrevented = event.defaultPrevented;
    });
    expect(defaultPrevented).toBe(true);

    const iframe = getIframe()!;
    expect(iframe).not.toBeNull();
    expect(iframe.getAttribute("allow")).toContain("publickey-credentials-get *");
    expect(iframe.getAttribute("allow")).toContain("publickey-credentials-create *");
    const embedUrl = new URL(iframe.src);
    expect(embedUrl.searchParams.get("embed")).toBe("1");
    expect(embedUrl.searchParams.get("origin")).toBe(window.location.origin);
    const requestId = embedUrl.searchParams.get("requestId")!;
    expect(requestId.length).toBeGreaterThan(8);

    // Spoofed origin, wrong source, and wrong requestId are ignored.
    await dispatchEmbedMessage(iframe, { type: "openkey:approval:result", protocolVersion: 1, requestId, outcome: "approved", code: "BAD1-CODE" }, { origin: "https://evil.example" });
    await dispatchEmbedMessage(iframe, { type: "openkey:approval:result", protocolVersion: 1, requestId, outcome: "approved", code: "BAD2-CODE" }, { source: window });
    await dispatchEmbedMessage(iframe, { type: "openkey:approval:result", protocolVersion: 1, requestId: "wrong-id", outcome: "approved", code: "BAD3-CODE" });
    await flushMicrotasks();
    expect(fixture.saved).toHaveLength(0);
    expect(getModal()).not.toBeNull();

    // A valid result closes the modal and goes to the agent as a comment, at once. The card is not answered.
    await dispatchEmbedMessage(iframe, { type: "openkey:approval:result", protocolVersion: 1, requestId, outcome: "approved", code: "SF23-22CS" });
    // Duplicate post-settlement result is ignored.
    await dispatchEmbedMessage(iframe, { type: "openkey:approval:result", protocolVersion: 1, requestId, outcome: "approved", code: "DUPE-CODE" });
    await flushMicrotasks();

    expect(getModal()).toBeNull();
    expect(fixture.saved).toHaveLength(0);
    expect(fixture.told).toHaveLength(1);
    expect(fixture.told[0]?.payload).toMatchObject({
      type: "sitrep.thread",
      version: 1,
      data: { side: "sam", kind: "approval", text: "Approved in OpenKey. Approval code: SF23-22CS" },
    });
    expect(fixture.told[0]!.payload!.data).not.toHaveProperty("delivery");
    // The feed's own header line carries no code.
    expect(fixture.told[0]!.message.text).toBe("Card message saved");

    // The card stays open with the code filled in, its own section, and the comment box; the result is not repeated as a comment.
    const section = resultSection(container)!;
    expect(section.textContent).toContain("Approved in OpenKey");
    expect(section.textContent).toContain("Sent to SyntheticAgent");
    expect(section.querySelector<HTMLInputElement>('[aria-label="Approval code"]')!.value).toBe("SF23-22CS");
    expect(buttonNamed(container, "Decline")).toBeUndefined();
    expect(container.textContent).toContain("Leave a comment for SyntheticAgent");
    expect(container.querySelector("[data-mine]")).toBeNull();

    // OK is what answers it, after the usual undo window.
    await pressOk(container);
    expect(fixture.told).toHaveLength(1);
    expect(fixture.saved).toHaveLength(1);
    expect(fixture.saved[0]?.payload).toMatchObject({
      type: "sitrep.answer",
      version: 1,
      data: { action: "code", text: "SF23-22CS" },
    });
  });

  test("3. keeps the returned code and OK when telling the agent fails, and tries the same comment again", async () => {
    const fixture = makeFixture(makeCodeRecord(), { messageError: new Error("offline") });
    const container = await mount(fixture.source);
    const link = container.querySelector<HTMLAnchorElement>(`a[href="${DELEGATE_URL}"]`)!;

    await act(async () => {
      link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    const iframe = getIframe()!;
    const requestId = new URL(iframe.src).searchParams.get("requestId")!;

    await dispatchEmbedMessage(iframe, { type: "openkey:approval:result", protocolVersion: 1, requestId, outcome: "approved", code: "SF23-22CS" });
    await flushMicrotasks();

    expect(getModal()).toBeNull();
    const input = container.querySelector<HTMLInputElement>('[aria-label="Approval code"]')!;
    expect(input.value).toBe("SF23-22CS");
    expect(resultSection(container)!.querySelector('[role="alert"]')!.textContent).toBe("Couldn't tell SyntheticAgent");
    expect(buttonNamed(container, "OK")!.disabled).toBe(false);

    delete fixture.options.messageError;
    await act(async () => buttonNamed(container, "Try again")!.click());
    await flushMicrotasks();
    expect(fixture.attempts).toHaveLength(2);
    expect(new Set(fixture.attempts).size).toBe(1);
    expect(fixture.told).toHaveLength(1);
    expect(resultSection(container)!.textContent).toContain("Sent to SyntheticAgent");
    expect(fixture.saved).toHaveLength(0);
  });

  test("3b. keeps the result and OK when saving the answer fails", async () => {
    const fixture = makeFixture(makeCodeRecord(), { saveError: new Error("offline") });
    const container = await mount(fixture.source);
    await report(container, DELEGATE_URL, { outcome: "approved", code: "SF23-22CS" });
    await pressOk(container);
    expect(fixture.saved).toHaveLength(0);
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(container.querySelector<HTMLInputElement>('[aria-label="Approval code"]')!.value).toBe("SF23-22CS");
    expect(buttonNamed(container, "OK")!.disabled).toBe(false);
  });

  test("4. one-tap card tells the agent, and OK confirms it", async () => {
    const fixture = makeFixture(makeRecord());
    const container = await mount(fixture.source);
    const link = container.querySelector<HTMLAnchorElement>(`a[href="${OPENKEY_ONE_TAP_VALID_URL}"]`)!;

    await act(async () => {
      link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    const iframe = getIframe()!;
    const requestId = new URL(iframe.src).searchParams.get("requestId")!;

    await dispatchEmbedMessage(iframe, { type: "openkey:approval:result", protocolVersion: 1, requestId, outcome: "approved" });
    await flushMicrotasks();

    expect(getModal()).toBeNull();
    expect(fixture.saved).toHaveLength(0);
    expect(fixture.told.map((sent) => sent.payload?.data.text)).toEqual(["Approved in OpenKey."]);
    expect(buttonNamed(container, "I approved in OpenKey")).toBeUndefined();

    await pressOk(container);
    expect(fixture.saved).toHaveLength(1);
    expect(fixture.saved[0]?.payload).toMatchObject({
      type: "sitrep.answer",
      version: 1,
      data: { action: "done" },
    });
  });

  test("5. declining tells the agent, and OK declines the card", async () => {
    const fixture = makeFixture(makeRecord());
    const container = await mount(fixture.source);
    const link = container.querySelector<HTMLAnchorElement>(`a[href="${OPENKEY_ONE_TAP_VALID_URL}"]`)!;

    await act(async () => {
      link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    const iframe = getIframe()!;
    const requestId = new URL(iframe.src).searchParams.get("requestId")!;

    await dispatchEmbedMessage(iframe, { type: "openkey:approval:result", protocolVersion: 1, requestId, outcome: "declined" });
    await flushMicrotasks();

    expect(getModal()).toBeNull();
    expect(fixture.saved).toHaveLength(0);
    expect(fixture.told.map((sent) => sent.payload?.data.text)).toEqual(["Declined in OpenKey."]);
    expect(resultSection(container)!.textContent).toContain("Declined in OpenKey");

    await pressOk(container);
    expect(fixture.saved).toHaveLength(1);
    expect(fixture.saved[0]?.payload).toMatchObject({
      type: "sitrep.answer",
      version: 1,
      data: { action: "decline" },
    });
  });

  test("5b. approving after a decline replaces the result, and the earlier one stays as a comment", async () => {
    const fixture = makeFixture(makeRecord());
    const container = await mount(fixture.source);
    await report(container, OPENKEY_ONE_TAP_VALID_URL, { outcome: "declined" });
    setSystemTime(new Date(Date.parse(SITREP_NOW) + 60_000));
    await report(container, OPENKEY_ONE_TAP_VALID_URL, { outcome: "approved" });
    expect(resultSection(container)!.textContent).toContain("Approved in OpenKey");
    expect([...container.querySelectorAll("[data-mine] p")].map((line) => line.textContent)).toContain("Declined in OpenKey.");
    await pressOk(container);
    expect(fixture.saved.map((sent) => (sent.payload!.data as { action: string }).action)).toEqual(["done"]);
  });

  test("5c. the result, its code and OK come back after a reload, and show when the agent has it", async () => {
    const fixture = makeFixture(makeCodeRecord());
    let container = await mount(fixture.source);
    await report(container, DELEGATE_URL, { outcome: "approved", code: "SF23-22CS" });
    container = await remount(fixture.source);
    expect(container.querySelector<HTMLInputElement>('[aria-label="Approval code"]')!.value).toBe("SF23-22CS");
    await act(async () => fixture.acknowledge());
    for (let i = 0; i < 20 && !resultSection(container)!.textContent!.includes("got it"); i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    expect(resultSection(container)!.textContent).toContain("SyntheticAgent got it");
    await pressOk(container);
    expect(fixture.told).toHaveLength(1);
    expect(fixture.saved[0]?.payload).toMatchObject({ data: { action: "code", text: "SF23-22CS" } });
  });

  test("5d. a comment can still be written before OK", async () => {
    const fixture = makeFixture(makeCodeRecord());
    const container = await mount(fixture.source);
    await report(container, DELEGATE_URL, { outcome: "approved", code: "SF23-22CS" });
    await act(async () => [...container.querySelectorAll("button")].find((candidate) => candidate.textContent?.startsWith("Leave a comment for"))!.click());
    const box = container.querySelector<HTMLTextAreaElement>('textarea[aria-label^="Leave a comment for"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Use it for staging only.");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => box.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    await act(async () => { window.dispatchEvent(new Event("pagehide")); });
    await flushMicrotasks();
    expect(fixture.told.map((sent) => sent.payload?.data.text)).toEqual(["Approved in OpenKey. Approval code: SF23-22CS", "Use it for staging only."]);
    expect(fixture.saved).toHaveLength(0);
    expect(buttonNamed(resultSection(container)!, "OK")!.disabled).toBe(false);
  });

  test("5e. approved without a code: nothing is sent, and the card asks for the code", async () => {
    const fixture = makeFixture(makeCodeRecord());
    const container = await mount(fixture.source);
    await report(container, DELEGATE_URL, { outcome: "approved" });
    expect(fixture.told).toHaveLength(0);
    expect(resultSection(container)).toBeNull();
    expect(container.textContent).toContain("no code was returned");
  });

  test("5f. the agent revises the card before OK: the result and OK are on the new version, and only there", async () => {
    const record = makeCodeRecord();
    const fixture = makeFixture(record);
    const container = await mount(fixture.source);
    const cards = () => [...container.querySelectorAll<HTMLElement>("li[data-card-key]")];
    const withOk = () => cards().filter((card) => [...card.querySelectorAll("button")].some((candidate) => candidate.textContent === "OK"));
    await report(container, DELEGATE_URL, { outcome: "approved", code: "SF23-22CS" });
    await act(async () => { fixture.replaceWith({ ...record, body: "SyntheticAgent is redeeming the code." }, 2, "issuance-2", false); });
    for (let i = 0; i < 20 && !container.textContent!.includes("A newer version of this card arrived"); i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    // The open card stays put, with its result but no OK that would answer the old version.
    expect(container.textContent).toContain("A newer version of this card arrived");
    expect(withOk()).toHaveLength(0);
    await act(async () => buttonNamed(container, "Show the newer version")!.click());
    await flushMicrotasks();
    expect(withOk()).toHaveLength(1);
    expect(withOk()[0]!.textContent).toContain("Sent to SyntheticAgent");
    await pressOk(withOk()[0]!);
    expect(fixture.told).toHaveLength(1);
    expect(fixture.saved[0]?.response).toMatchObject({ revision: 2, issuanceId: "issuance-2" });
  });

  test("5g. the link expires before OK: the result stays, with nothing left to press or ask for again", async () => {
    const fixture = makeFixture(makeRecord({ expiresAt: "2026-10-29T12:30:00.000Z" }));
    const container = await mount(fixture.source);
    await report(container, OPENKEY_ONE_TAP_VALID_URL, { outcome: "approved" });
    await act(async () => buttonNamed(resultSection(container)!, "OK")!.click());
    setSystemTime(new Date("2026-10-29T12:31:00.000Z"));
    await act(async () => { window.dispatchEvent(new Event("pagehide")); });
    await flushMicrotasks();
    expect(fixture.saved).toHaveLength(0);
    expect(container.textContent).toContain("This approval expired before it was sent. SyntheticAgent already has your OpenKey result.");
    expect(container.textContent).not.toContain("Nothing was sent");
  });

  test("6. closing modal via button, Escape, backdrop, or close message saves nothing", async () => {
    const fixture = makeFixture(makeRecord());
    const container = await mount(fixture.source);
    const link = container.querySelector<HTMLAnchorElement>(`a[href="${OPENKEY_ONE_TAP_VALID_URL}"]`)!;

    // Close button
    await act(async () => { link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
    expect(getModal()).not.toBeNull();
    await act(async () => { getModal()!.querySelector<HTMLButtonElement>('[aria-label="Close OpenKey approval"]')!.click(); });
    expect(getModal()).toBeNull();

    // Escape
    await act(async () => { link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
    expect(getModal()).not.toBeNull();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(getModal()).toBeNull();

    // Backdrop click
    await act(async () => { link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
    const backdrop = document.body.querySelector<HTMLElement>("[data-openkey-approval-backdrop]")!;
    await act(async () => { backdrop.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 })); });
    expect(getModal()).toBeNull();

    // Iframe close message
    await act(async () => { link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
    const iframe = getIframe()!;
    const requestId = new URL(iframe.src).searchParams.get("requestId")!;
    await dispatchEmbedMessage(iframe, { type: "openkey:approval:close", protocolVersion: 1, requestId });
    expect(getModal()).toBeNull();

    expect(fixture.saved).toHaveLength(0);
  });

  test("7. Cmd+click and Ctrl+click bypass modal", async () => {
    const fixture = makeFixture(makeCodeRecord());
    const container = await mount(fixture.source);
    const link = container.querySelector<HTMLAnchorElement>(`a[href="${DELEGATE_URL}"]`)!;

    for (const init of [{ metaKey: true }, { ctrlKey: true }]) {
      let prevented = false;
      await act(async () => {
        const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init });
        link.dispatchEvent(event);
        prevented = event.defaultPrevented;
      });
      expect(prevented).toBe(false);
      expect(getModal()).toBeNull();
    }
  });

  test("8. Capacitor native mobile bypasses modal and keeps nativeBrowser.open", async () => {
    spies.push(spyOn(Capacitor, "isNativePlatform").mockReturnValue(true));
    const openSpy = spyOn(nativeBrowser, "open").mockResolvedValue();
    spies.push(openSpy);

    const fixture = makeFixture(makeCodeRecord());
    const container = await mount(fixture.source);
    const link = container.querySelector<HTMLAnchorElement>(`a[href="${DELEGATE_URL}"]`)!;

    await act(async () => {
      link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(getModal()).toBeNull();
    expect(openSpy).toHaveBeenCalledWith(DELEGATE_URL);
  });

  test("9. Tauri desktop opens modal on plain click and invokes opener only from Open in new tab", async () => {
    const calls: Array<[string, Record<string, unknown> | undefined]> = [];
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {
      invoke(cmd: string, args?: Record<string, unknown>) {
        calls.push([cmd, args]);
        return Promise.resolve();
      },
    };

    const fixture = makeFixture(makeCodeRecord());
    const container = await mount(fixture.source);
    const link = container.querySelector<HTMLAnchorElement>(`a[href="${DELEGATE_URL}"]`)!;

    await act(async () => {
      link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(getModal()).not.toBeNull();
    expect(calls).toEqual([]);

    const externalLink = [...getModal()!.querySelectorAll<HTMLAnchorElement>("a")].find((a) => a.textContent?.includes("Open in new tab"))!;
    await act(async () => {
      externalLink.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(calls).toEqual([["plugin:opener|open_url", { url: DELEGATE_URL }]]);
  });

  test("10. superseding card while modal is open auto-closes modal and refuses stale result", async () => {
    const fixture = makeFixture(makeCodeRecord());
    const container = await mount(fixture.source);
    const link = container.querySelector<HTMLAnchorElement>(`a[href="${DELEGATE_URL}"]`)!;

    await act(async () => {
      link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    const iframe = getIframe()!;
    const requestId = new URL(iframe.src).searchParams.get("requestId")!;
    expect(getModal()).not.toBeNull();

    await act(async () => {
      fixture.replaceWith(makeCodeRecord({ url: `${DELEGATE_URL}&v=2` }), 2, "issuance-2");
    });
    for (let i = 0; i < 6 && getModal() !== null; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }

    expect(getModal() === null).toBe(true);
    await dispatchEmbedMessage(iframe, { type: "openkey:approval:result", protocolVersion: 1, requestId, outcome: "approved", code: "STALE-123" });
    await flushMicrotasks();
    expect(fixture.saved).toHaveLength(0);
    expect(fixture.told).toHaveLength(0);
  });
});
