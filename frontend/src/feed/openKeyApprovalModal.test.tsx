import { afterEach, beforeEach, describe, expect, spyOn, setSystemTime, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Capacitor } from "@capacitor/core";
import type { NewFeedResponse } from "@tinycloud/sdk-services/feed";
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
  options: { saveError?: Error } = {},
) {
  const owner = {
    answers: [] as unknown[],
    states: [] as unknown[],
    claimDecisions: [] as unknown[],
    threads: [] as unknown[],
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
    async sendMessage(_target, message) {
      return { ...message, sequence: saved.length + 1 };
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
    replaceWith(nextRecord: Record<string, unknown>, revision = 2, issuanceId = "issuance-2") {
      const prior = entries.map((candidate) => ({ ...candidate, currentIssuance: false }));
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
  test("1 & 2. plain click on durable code card opens modal, validates messages, and immediately sends code", async () => {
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

    // Valid result closes modal and writes immediately without waiting 5s.
    await dispatchEmbedMessage(iframe, { type: "openkey:approval:result", protocolVersion: 1, requestId, outcome: "approved", code: "SF23-22CS" });
    // Duplicate post-settlement result is ignored.
    await dispatchEmbedMessage(iframe, { type: "openkey:approval:result", protocolVersion: 1, requestId, outcome: "approved", code: "DUPE-CODE" });
    await flushMicrotasks();

    expect(getModal()).toBeNull();
    expect(fixture.saved).toHaveLength(1);
    expect(fixture.saved[0]?.payload).toMatchObject({
      type: "sitrep.answer",
      version: 1,
      data: { action: "code", text: "SF23-22CS" },
    });
  });

  test("3. keeps returned approval code in input if saveResponse fails", async () => {
    const fixture = makeFixture(makeCodeRecord(), { saveError: new Error("offline") });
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
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
  });

  test("4. one-tap card auto-acks done when modal reports approved", async () => {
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
    expect(fixture.saved).toHaveLength(1);
    expect(fixture.saved[0]?.payload).toMatchObject({
      type: "sitrep.answer",
      version: 1,
      data: { action: "done" },
    });
  });

  test("5. declined outcome immediately saves decline", async () => {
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
    expect(fixture.saved).toHaveLength(1);
    expect(fixture.saved[0]?.payload).toMatchObject({
      type: "sitrep.answer",
      version: 1,
      data: { action: "decline" },
    });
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
  });
});
