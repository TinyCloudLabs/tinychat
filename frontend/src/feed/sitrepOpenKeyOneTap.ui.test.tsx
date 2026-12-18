import { afterEach, beforeEach, expect, mock, setSystemTime, test } from "bun:test";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { NewFeedResponse } from "@tinycloud/sdk-services/feed";
import { installDom } from "@/test/dom";
import { installFakeClock } from "@/test/fakeClock.fixture";
import { COURIER_OUTPUT_DATABASE, COURIER_SOURCE_ID, courierMessage } from "./feedData";
import type { HomeFeedEntry, HomeFeedMessageDraft, HomeFeedSnapshot, HomeFeedSource } from "./feedStoreTypes";
import { redactedCard } from "./redactedCard";
import { OPENKEY_ONE_TAP_ALT_URL, OPENKEY_ONE_TAP_VALID_RECORD, OPENKEY_ONE_TAP_VALID_URL } from "./sitrep.conformance";
import { SITREP_CONTEXT, SITREP_NOW } from "./sitrep.fixtures";

beforeEach(() => {
  setSystemTime(new Date(SITREP_NOW));
});

mock.module("../components/ui/responsive-sheet", () => ({
  ResponsiveSheet: (props: {
    open: boolean;
    title: ReactNode;
    description?: ReactNode;
    children?: ReactNode;
    footer?: ReactNode;
    contentProps?: Record<string, string>;
  }) =>
    props.open ? (
      <div role="dialog" aria-label="sheet" {...props.contentProps}>
        <h2>{props.title}</h2>
        <p>{props.description}</p>
        {props.children}
        <div>{props.footer}</div>
      </div>
    ) : null,
  ResponsiveSheetBody: (props: { children?: ReactNode }) => <div>{props.children}</div>,
}));

const { FeedViewEntries } = await import("./FeedView");

type PrivatePayload = { type: string; version: number; data: unknown };

function makeOneTapRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...structuredClone(OPENKEY_ONE_TAP_VALID_RECORD),
    createdAt: "2026-10-29T11:30:00.000Z",
    updatedAt: "2026-10-29T11:30:00.000Z",
    issuedAt: "2026-10-29T11:30:00.000Z",
    expiresAt: "2026-10-29T14:00:00.000Z",
    from: "SyntheticAgent",
    body: "SyntheticAgent needs release signing access in vault scope.",
    context: structuredClone(SITREP_CONTEXT),
    ...overrides,
  };
}

function makeFixture(
  record: Record<string, unknown>,
  options: {
    sourceLabel?: string;
    sourceId?: string;
    database?: string;
    currentIssuance?: boolean;
    extraPayload?: Record<string, unknown>;
    extraEntries?: HomeFeedEntry[];
  } = {},
) {
  const owner = {
    answers: [] as unknown[],
    states: [] as unknown[],
    claimDecisions: [] as unknown[],
    threads: [] as unknown[],
    deliveries: [] as unknown[],
    heldNotes: [] as unknown[],
  };
  const sourceId = options.sourceId ?? "synthetic-crew-relay";
  const sourceLabel = options.sourceLabel ?? "CrewRelay";
  const database = options.database ?? "xyz.tinycloud.tinychat/feed/feed_output_synthetic";
  const rawCard = {
    cardId: `synthetic-${String(record.kind)}-${String(record.id)}`,
    revision: 1,
    issuanceId: "issuance-1",
    kind: String(record.kind),
    needsResponse: true,
    title: String(record.title),
    body: String(record.body),
    urgency: 2,
    createdAt: String(record.createdAt),
    payload: { sitrep: { version: 1, record }, ...(options.extraPayload ?? {}) },
  };
  const sourceMeta = {
    sourceId,
    agentDid: "did:key:synthetic-publisher",
    label: sourceLabel,
    output: { spaceId: "isolated-owner", database },
    responses: { spaceId: "isolated-owner", database: "xyz.tinycloud.tinychat/feed/feed_responses_synthetic" },
  };
  const entry: HomeFeedEntry = {
    ...(options.currentIssuance !== undefined ? { currentIssuance: options.currentIssuance } : {}),
    source: sourceMeta,
    state: {
      card: redactedCard(rawCard, Boolean(courierMessage(sourceMeta, rawCard.payload))),
      response: null,
      acknowledgement: null,
      outcome: null,
    },
    view: { sourceId, cardId: `synthetic-${String(record.kind)}-${String(record.id)}`, revision: 1, issuanceId: "issuance-1" },
  };
  const saved: { response: NewFeedResponse | HomeFeedMessageDraft; payload?: PrivatePayload }[] = [];
  const entries = [entry, ...(options.extraEntries ?? [])];
  const snapshot: HomeFeedSnapshot = { entries, settings: { defaultSelector: "both" } };
  const listeners = new Set<() => void>();
  const source: HomeFeedSource = {
    async load(focused) {
      const loaded = structuredClone(snapshot);
      Object.assign(loaded, {
        sitrep: structuredClone(owner),
        ...(focused ? { focusedEntry: structuredClone(entry) } : {}),
      });
      return loaded;
    },
    async saveResponse(targetEntry, response, payload?: PrivatePayload) {
      saved.push(structuredClone({ response, ...(payload ? { payload } : {}) }));
      const value = { ...response, sequence: saved.length };
      targetEntry.state.response = value;
      if (payload?.type === "sitrep.answer") {
        owner.answers.push({ sourceKey: `owner-response/${response.responseId}`, card: { kind: record.kind, id: record.id }, value: payload.data });
      }
      return value;
    },
    async sendMessage(_entry, message) {
      return { ...message, sequence: saved.length + 1 };
    },
    async saveOwnerState() {},
    async saveHeldNote() {},
    async markSeen() {
      entry.view.seenAt = SITREP_NOW;
    },
    async snooze(targetEntry, until) {
      targetEntry.view.snoozedUntil = until;
      (targetEntry.viewEvents ??= []).push({ sequence: targetEntry.viewEvents.length + 1, kind: "snoozed", createdAt: SITREP_NOW, snoozedUntil: until });
    },
    async setDefaultSelector(selector) {
      snapshot.settings.defaultSelector = selector;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return { entry, owner, saved, source, notify: () => listeners.forEach((fn) => fn()) };
}

let restore: (() => void) | undefined;
let clock: { restore(): void } | undefined;
const roots = new Set<Root>();

afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
  clock?.restore();
  clock = undefined;
  restore?.();
  restore = undefined;
  setSystemTime();
});

async function mount(source: HomeFeedSource) {
  restore ??= installDom();
  if (window.localStorage.getItem("tinychat:feed-view-mode:v1") === null) {
    window.localStorage.setItem("tinychat:feed-view-mode:v1", "expanded");
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.add(root);
  await act(async () => root.render(<FeedViewEntries realEntries={[]} source={source} />));
  const pending = host.querySelector<HTMLButtonElement>('section[aria-label="Pending"] > button[aria-expanded="false"]');
  if (pending) await act(async () => pending.click());
  const historyToggle = host.querySelector<HTMLButtonElement>('section[aria-label="History"] button[data-history-toggle][aria-expanded="false"]');
  if (historyToggle) await act(async () => historyToggle.click());
  for (;;) {
    const next = [...host.querySelectorAll<HTMLElement>("li[data-card-key]")]
      .filter((item) => !item.querySelector("article") && !item.closest("[inert]"))
      .map((item) => item.querySelector<HTMLButtonElement>('button[aria-expanded="false"]:not([aria-haspopup])'))
      .find(Boolean);
    if (!next) break;
    await act(async () => next.click());
  }
  return host;
}

function button(scope: ParentNode, label: string) {
  const found = [...scope.querySelectorAll("button")].find((node) => node.textContent?.trim() === label);
  expect(found !== undefined, `Expected button ${label}`).toBe(true);
  return found!;
}

function hasButton(scope: ParentNode, label: string) {
  return [...scope.querySelectorAll("button")].some((node) => node.textContent?.trim() === label);
}

test("valid pinned one-tap card renders <FeedLink sheet={false}>, plain-English grants, verified differing source, Details metadata, and I approved in OpenKey", async () => {
  const record = makeOneTapRecord();
  const fixture = makeFixture(record, { sourceLabel: "CrewRelay" });
  const host = await mount(fixture.source);

  const link = host.querySelector<HTMLAnchorElement>(`a[href="${OPENKEY_ONE_TAP_VALID_URL}"]`);
  expect(link !== null).toBe(true);
  expect(link?.textContent).toContain("Open in OpenKey");
  expect(link?.getAttribute("target")).toBe("_blank");
  expect(link?.getAttribute("rel")).toContain("noopener");
  expect(link?.getAttribute("href")).not.toContain("/s/");

  expect(host.textContent).toContain("Requested by SyntheticAgent");
  expect(host.textContent).toContain("Verified source: CrewRelay");
  expect(host.textContent).toContain("Read release signing config in vault scope");
  expect(host.textContent).toContain("RELEASE_SIGNING_CONFIG");
  expect(host.textContent).toContain("Access lasts 1 hour");

  // Profile, Scope, and Owner live under Details rather than crowding the main face
  expect(host.textContent).not.toContain("synthetic-profile");
  expect(host.textContent).not.toContain("software-factory");
  const detailsToggle = [...host.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")].find((node) => node.textContent?.trim().startsWith("Details"));
  expect(detailsToggle !== undefined).toBe(true);
  await act(async () => detailsToggle!.click());
  const detailsPanel = host.querySelector('[aria-label="Details"]');
  expect(detailsPanel?.textContent).toContain("Profile");
  expect(detailsPanel?.textContent).toContain("synthetic-profile");
  expect(detailsPanel?.textContent).toContain("Scope");
  expect(detailsPanel?.textContent).toContain("software-factory");
  expect(detailsPanel?.textContent).toContain("Owner");
  expect(detailsPanel?.textContent).toContain("did:pkh:eip155:1:0x1111");

  const timer = installFakeClock();
  clock = timer;
  await act(async () => button(host, "I approved in OpenKey").click());
  await timer.advance(5000);
  expect(fixture.saved).toHaveLength(1);
  expect(fixture.saved[0]?.payload).toMatchObject({
    type: "sitrep.answer",
    version: 1,
    data: { action: "done", issuedAt: record.issuedAt },
  });
});

test("snooze menu clamps strictly before expiresAt and hides Ask me later when no preset qualifies", async () => {
  const shortFixture = makeFixture(makeOneTapRecord({ expiresAt: "2026-10-29T12:15:00.000Z" }));
  const shortHost = await mount(shortFixture.source);
  expect(hasButton(shortHost, "Ask me later")).toBe(false);

  await act(async () => {
    for (const root of roots) root.unmount();
    roots.clear();
    shortHost.remove();
  });

  const twoHourFixture = makeFixture(makeOneTapRecord({ expiresAt: "2026-10-29T14:00:00.000Z" }));
  const twoHourHost = await mount(twoHourFixture.source);
  expect(hasButton(twoHourHost, "Ask me later")).toBe(true);
  await act(async () => button(twoHourHost, "Ask me later").click());
  expect(twoHourHost.textContent).toContain("1 hour");
  expect(twoHourHost.textContent).not.toContain("3 hours");
  expect(twoHourHost.textContent).not.toContain("Tomorrow morning");
});

test("expired one-tap card hides OpenKey link completely, allows Request fresh link and Decline", async () => {
  const expiredRecord = makeOneTapRecord({
    issuedAt: "2026-10-29T08:00:00.000Z",
    expiresAt: "2026-10-29T11:00:00.000Z",
    status: "expired",
  });
  const fixture = makeFixture(expiredRecord);
  const host = await mount(fixture.source);

  expect(host.querySelector('a[href*="openkey.so"]')).toBeNull();
  expect(host.textContent).toContain("This approval link expired");
  expect(hasButton(host, "I approved in OpenKey")).toBe(false);
  expect(hasButton(host, "Request fresh link")).toBe(true);
  expect(hasButton(host, "Decline")).toBe(true);

  const timer = installFakeClock();
  clock = timer;
  await act(async () => button(host, "Request fresh link").click());
  await timer.advance(5000);
  expect(fixture.saved).toHaveLength(1);
  expect(fixture.saved[0]?.payload).toMatchObject({
    type: "sitrep.answer",
    version: 1,
    data: { action: "reissue", issuedAt: expiredRecord.issuedAt },
  });
});

test("superseded one-tap card hides old link completely", async () => {
  const oldRecord = makeOneTapRecord();
  const replacementRecord = makeOneTapRecord({
    issuedAt: "2026-10-29T11:45:00.000Z",
    expiresAt: "2026-10-29T15:00:00.000Z",
    url: OPENKEY_ONE_TAP_ALT_URL,
  });
  const replacementEntry: HomeFeedEntry = {
    currentIssuance: true,
    source: {
      sourceId: "synthetic-crew-relay",
      agentDid: "did:key:synthetic-publisher",
      label: "CrewRelay",
      output: { spaceId: "isolated-owner", database: "xyz.tinycloud.tinychat/feed/feed_output_synthetic" },
      responses: { spaceId: "isolated-owner", database: "xyz.tinycloud.tinychat/feed/feed_responses_synthetic" },
    },
    state: {
      card: {
        cardId: `synthetic-${String(replacementRecord.kind)}-${String(replacementRecord.id)}`,
        revision: 2,
        issuanceId: "issuance-2",
        kind: String(replacementRecord.kind),
        needsResponse: true,
        title: String(replacementRecord.title),
        body: String(replacementRecord.body),
        urgency: 2,
        createdAt: String(replacementRecord.createdAt),
        payload: { sitrep: { version: 1, record: replacementRecord } },
      },
      response: null,
      acknowledgement: null,
      outcome: null,
    },
    view: {
      sourceId: "synthetic-crew-relay",
      cardId: `synthetic-${String(replacementRecord.kind)}-${String(replacementRecord.id)}`,
      revision: 2,
      issuanceId: "issuance-2",
    },
  };
  const fixture = makeFixture(oldRecord, { currentIssuance: false, extraEntries: [replacementEntry] });
  const host = await mount(fixture.source);

  expect(host.querySelector(`a[href="${OPENKEY_ONE_TAP_VALID_URL}"]`)).toBeNull();
  expect(host.textContent).not.toContain(OPENKEY_ONE_TAP_VALID_URL);
});

test("Courier-relayed card drops one-tap slot and renders without an active OpenKey link", async () => {
  const record = makeOneTapRecord({
    body: `Tap ${OPENKEY_ONE_TAP_VALID_URL} to approve.`,
  });
  const fixture = makeFixture(record, {
    sourceId: COURIER_SOURCE_ID,
    sourceLabel: "Courier",
    database: COURIER_OUTPUT_DATABASE,
    extraPayload: { channel: "courier" },
  });
  const host = await mount(fixture.source);

  expect(host.querySelector('a[href*="openkey.so/a/"]')).toBeNull();
  expect(hasButton(host, "I approved in OpenKey")).toBe(false);
  expect(host.textContent).not.toContain(OPENKEY_ONE_TAP_VALID_URL);
  expect(host.textContent).not.toContain("openkey.so/a/");

  const detailsToggle = [...host.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")].find((node) => node.textContent?.trim().startsWith("Details"));
  expect(detailsToggle !== undefined).toBe(true);
  await act(async () => detailsToggle!.click());
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
  });
  expect(host.textContent).toContain("[link removed]");
  expect(host.textContent).not.toContain("openkey.so/a/");
  expect(host.textContent).not.toContain(OPENKEY_ONE_TAP_VALID_URL);
});

test("Decline on active one-tap card emits sitrep.answer action=decline", async () => {
  const record = makeOneTapRecord();
  const fixture = makeFixture(record);
  const host = await mount(fixture.source);

  const timer = installFakeClock();
  clock = timer;
  await act(async () => button(host, "Decline").click());
  await timer.advance(5000);
  expect(fixture.saved).toHaveLength(1);
  expect(fixture.saved[0]?.payload).toMatchObject({
    type: "sitrep.answer",
    version: 1,
    data: { action: "decline", issuedAt: record.issuedAt },
  });
});

test("verified Courier publisher without channel tag still refuses and strips one-tap links", async () => {
  const record = makeOneTapRecord({
    body: `Tap ${OPENKEY_ONE_TAP_VALID_URL} to approve.`,
  });
  const fixture = makeFixture(record, {
    sourceId: COURIER_SOURCE_ID,
    sourceLabel: "Courier",
    database: COURIER_OUTPUT_DATABASE,
  });
  const host = await mount(fixture.source);

  expect(host.querySelector('a[href*="openkey.so/a/"]')).toBeNull();
  expect(hasButton(host, "I approved in OpenKey")).toBe(false);
  expect(host.textContent).not.toContain(OPENKEY_ONE_TAP_VALID_URL);
  expect(host.textContent).not.toContain("openkey.so/a/");

  const detailsToggle = [...host.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")].find((node) => node.textContent?.trim().startsWith("Details"));
  expect(detailsToggle !== undefined).toBe(true);
  await act(async () => detailsToggle!.click());
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
  });
  expect(host.textContent).toContain("[link removed]");
  expect(host.textContent).not.toContain("openkey.so/a/");
  expect(host.textContent).not.toContain(OPENKEY_ONE_TAP_VALID_URL);
});

test("wrapper expiry earlier than record.expiresAt hides link and omits Request fresh link while allowing Decline", async () => {
  const record = makeOneTapRecord({
    createdAt: "2026-10-29T11:00:00.000Z",
    updatedAt: "2026-10-29T11:00:00.000Z",
    issuedAt: "2026-10-29T11:00:00.000Z",
    expiresAt: "2026-10-29T14:00:00.000Z",
    status: "open",
  });
  const fixture = makeFixture(record, {
    extraPayload: { expiresAt: "2026-10-29T11:45:00.000Z" },
  });
  const host = await mount(fixture.source);

  expect(host.querySelector('a[href*="openkey.so"]')).toBeNull();
  expect(hasButton(host, "I approved in OpenKey")).toBe(false);
  expect(hasButton(host, "Request fresh link")).toBe(false);
  expect(hasButton(host, "Decline")).toBe(true);

  const timer = installFakeClock();
  clock = timer;
  await act(async () => button(host, "Decline").click());
  await timer.advance(5000);
  expect(fixture.saved).toHaveLength(1);
  expect(fixture.saved[0]?.payload).toMatchObject({
    type: "sitrep.answer",
    version: 1,
    data: { action: "decline", issuedAt: record.issuedAt },
  });
});

test("open approval past record.expiresAt enables Request fresh link and emits reissue", async () => {
  const record = makeOneTapRecord({
    createdAt: "2026-10-29T09:00:00.000Z",
    updatedAt: "2026-10-29T09:00:00.000Z",
    issuedAt: "2026-10-29T09:00:00.000Z",
    expiresAt: "2026-10-29T11:30:00.000Z",
    status: "open",
  });
  const fixture = makeFixture(record);
  const host = await mount(fixture.source);

  expect(host.querySelector('a[href*="openkey.so"]')).toBeNull();
  expect(hasButton(host, "Request fresh link")).toBe(true);

  const timer = installFakeClock();
  clock = timer;
  await act(async () => button(host, "Request fresh link").click());
  await timer.advance(5000);
  expect(fixture.saved).toHaveLength(1);
  expect(fixture.saved[0]?.payload).toMatchObject({
    type: "sitrep.answer",
    version: 1,
    data: { action: "reissue", issuedAt: record.issuedAt },
  });
});

test("one-tap approval flips primary emphasis from Open in OpenKey to I approved in OpenKey after link click while keeping Decline outside the action box", async () => {
  const record = makeOneTapRecord();
  const fixture = makeFixture(record, { sourceLabel: "CrewRelay" });
  const host = await mount(fixture.source);

  const actionBox = host.querySelector<HTMLElement>('[data-approval-actions="confirm"]');
  expect(actionBox !== null).toBe(true);
  const link = actionBox!.querySelector<HTMLAnchorElement>(`a[href="${OPENKEY_ONE_TAP_VALID_URL}"]`);
  const confirmButton = button(actionBox!, "I approved in OpenKey");
  const declineButton = button(host, "Decline");

  expect(link?.className).toContain("bg-foreground");
  expect(confirmButton.className).toContain("border");
  expect(confirmButton.className).not.toContain("bg-foreground");
  expect(confirmButton.disabled).toBe(false);
  expect(actionBox!.contains(declineButton)).toBe(false);

  const preventNavigation = (event: Event) => {
    if (event.target === link) event.preventDefault();
  };
  document.addEventListener("click", preventNavigation);
  try {
    await act(async () => link!.click());
  } finally {
    document.removeEventListener("click", preventNavigation);
  }

  expect(link?.className).toContain("border");
  expect(link?.className).not.toContain("bg-foreground");
  expect(confirmButton.className).toContain("bg-foreground");
  expect(host.textContent).toContain("Finished in OpenKey? Confirm below so SyntheticAgent picks it up.");
});

test("durable code-generation card shows Link stays open, stepped OpenKey link and paste input, Enter submit, validation, and full snooze presets", async () => {
  const delegateUrl = "https://openkey.so/delegate?did=did%3Akey%3Az6MkSynthetic&jwk=eyJrdHkiOiJPS1AifQ&host=https%3A%2F%2Fnode.tinycloud.xyz&protocolVersion=1";
  const record: Record<string, unknown> = {
    kind: "approval",
    id: "approval-openkey-delegate-durable",
    title: "Grant scoped secret write access",
    body: "Generate a one-time code in OpenKey and paste it below when ready.",
    from: "Amos",
    links: [],
    createdAt: "2026-10-29T11:30:00.000Z",
    updatedAt: "2026-10-29T11:30:00.000Z",
    approvalType: "openkey",
    url: delegateUrl,
    issuedAt: "2026-10-29T11:30:00.000Z",
    codeExpected: true,
    ownerPinned: true,
    ownerDid: OPENKEY_ONE_TAP_VALID_RECORD.ownerDid,
    permissions: "Write TCLINK_WORKER_DNS_TOKEN in software-factory scope",
    profile: "amos-tclink-dns-mint",
    scope: "software-factory",
    names: ["TCLINK_WORKER_DNS_TOKEN"],
    grantLifetime: "1h",
    status: "open",
    context: structuredClone(SITREP_CONTEXT),
  };
  const fixture = makeFixture(record);
  const host = await mount(fixture.source);

  expect(host.textContent).toContain("Link stays open");
  const actionBox = host.querySelector<HTMLElement>('[data-approval-actions="code"]');
  expect(actionBox !== null).toBe(true);
  const link = actionBox!.querySelector<HTMLAnchorElement>(`a[href="${delegateUrl}"]`);
  expect(link?.className).toContain("bg-foreground");

  const input = actionBox!.querySelector<HTMLInputElement>('[aria-label="Approval code"]');
  expect(input !== null).toBe(true);
  expect(input?.type).toBe("text");
  const sendButton = button(actionBox!, "Send code");
  expect(sendButton.disabled).toBe(true);
  expect(sendButton.className).toContain("border");

  // Full snooze presets remain available when no expiry is set on a durable code-generation card
  expect(hasButton(host, "Ask me later")).toBe(true);
  await act(async () => button(host, "Ask me later").click());
  expect(host.textContent).toContain("1 hour");
  expect(host.textContent).toContain("Tomorrow morning");

  const setCode = async (value: string) => {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
      if (!setter) throw new Error("DOM input setter is missing");
      setter.call(input, value);
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  // Reject pasted URL or internal spaces
  await setCode(delegateUrl);
  expect(sendButton.disabled).toBe(true);
  expect(host.textContent).toContain("That looks like a link, not the code.");

  await setCode("ABCD EFGH");
  expect(sendButton.disabled).toBe(true);
  expect(host.textContent).toContain("Paste the one-time code with no spaces.");

  // Clicking the OpenKey link shifts primary emphasis toward Send code
  const preventNavigation = (event: Event) => {
    if (event.target === link) event.preventDefault();
  };
  document.addEventListener("click", preventNavigation);
  try {
    await act(async () => link!.click());
  } finally {
    document.removeEventListener("click", preventNavigation);
  }
  expect(link?.className).toContain("border");
  expect(sendButton.className).toContain("bg-foreground");

  // Short code XXXX-XXXX works and submits on Enter
  await setCode(" ABCD-2345 ");
  expect(sendButton.disabled).toBe(false);
  const timer = installFakeClock();
  clock = timer;
  await act(async () => {
    input!.focus();
    input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  await timer.advance(5000);
  expect(fixture.saved).toHaveLength(1);
  expect(fixture.saved[0]?.payload).toMatchObject({
    type: "sitrep.answer",
    version: 1,
    data: { action: "code", text: "ABCD-2345", issuedAt: record.issuedAt },
  });

  // Also verify long base64 delegation payload code on a fresh mount
  const longCode = Buffer.from(JSON.stringify({ delegationCid: "bafybeisynthetic", spaceId: "did:key:synthetic" })).toString("base64");
  const fixture2 = makeFixture({ ...record, id: "approval-openkey-delegate-long" });
  const host2 = await mount(fixture2.source);
  const input2 = host2.querySelector<HTMLInputElement>('[aria-label="Approval code"]')!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    setter!.call(input2, longCode);
    input2.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(button(host2, "Send code").disabled).toBe(false);
  await act(async () => button(host2, "Send code").click());
  await timer.advance(5000);
  expect(fixture2.saved).toHaveLength(1);
  expect(fixture2.saved[0]?.payload).toMatchObject({
    type: "sitrep.answer",
    version: 1,
    data: { action: "code", text: longCode, issuedAt: record.issuedAt },
  });
});
