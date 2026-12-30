import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

import { installDom } from "@/test/dom";
import { resetLanesForTests } from "@/lib/localFirst/requestLanes";
import { PersonalRequestsProvider, usePersonalRequestsOutlet } from "../feed/PersonalRequests";
import { ASK_STRINGS } from "./askStrings";
import { BotsNoReply, BotsRouteMissing, type AskDecision, type AskRequest, type BotsApi, type SendOptions } from "./botsApi";

// Radix portals do not attach in happy-dom: the sheet's chrome is an inline stand-in with a Close button; everything
// inside is real. bun's mock.module is process-wide, so the real module is put back when this file is done.
const actualSheet = { ...(await import("../components/ui/responsive-sheet")) };
afterAll(() => { mock.module("../components/ui/responsive-sheet", () => actualSheet); });
mock.module("../components/ui/responsive-sheet", () => ({
  ...actualSheet,
  ResponsiveSheet: (props: { open: boolean; onOpenChange: (open: boolean) => void; title: ReactNode; children?: ReactNode; footer?: ReactNode; contentProps?: Record<string, string> }) =>
    props.open ? <div role="dialog" {...props.contentProps}><h2>{props.title}</h2><button type="button" onClick={() => props.onOpenChange(false)}>Close</button>{props.children}<div>{props.footer}</div></div> : null,
  ResponsiveSheetBody: (props: { children?: ReactNode }) => <div>{props.children}</div>,
}));
const { HomeAskBox } = await import("./HomeAskBox");

let restore: (() => void) | undefined;
let mounted: Root | undefined;
afterEach(() => {
  if (mounted) act(() => mounted!.unmount());
  resetLanesForTests();
  mounted = undefined;
  restore?.();
  restore = undefined;
});

const pending = (over: Partial<AskRequest> = {}): AskRequest => ({
  id: "r1",
  kind: "ask",
  state: "pending",
  askedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  expiresAt: new Date(Date.now() + 23 * 3_600_000).toISOString(),
  question: "Which colour?",
  outside: false,
  undelivered: false,
  ...over,
});

/** A service with one request that moves from pending to what the owner decided, as the real one does. */
function service(options: { enabled?: boolean; missing?: boolean; requests?: AskRequest[]; web?: "off" | "any" } = {}) {
  const log = {
    listed: 0,
    decisions: [] as { id: string; decision: AskDecision }[],
    sends: [] as { text: string; options?: SendOptions }[],
    asks: [] as boolean[],
  };
  let enabled = options.enabled ?? true;
  let requests = options.requests ?? [pending()];
  const api: BotsApi = {
    getBotsStatus: async () => ({ enabled: true }),
    listMainMessages: async () => [],
    getMainWeb: async () => ({ mode: options.web ?? "off", hosts: [], available: true, today: { searches: 0, pages: 0, blocked: 0 } }),
    setMainWeb: async () => { throw new Error("unused"); },
    getAsks: async () => { if (options.missing) throw new BotsRouteMissing(); return { enabled }; },
    setAsks: async (settings) => { enabled = settings.enabled; log.asks.push(settings.enabled); return { enabled }; },
    listRequests: async () => { log.listed++; return requests; },
    answerRequest: async (id, decision) => {
      log.decisions.push({ id, decision });
      requests = requests.map((request) => request.id === id
        ? { ...request, state: decision.decision === "decline" ? "declined" : "answered", question: undefined, choices: undefined }
        : request);
      return requests.find((request) => request.id === id)!;
    },
    sendToMain: async (text, onEvent, _signal, sendOptions) => {
      log.sends.push({ text, options: sendOptions });
      onEvent({ type: "delta", text: "Thanks." });
      onEvent({ type: "done", messageId: `m${log.sends.length}` });
    },
  };
  return { api, log };
}

async function flush() {
  await act(async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); });
}

async function render(api: BotsApi) {
  restore = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted = root;
  await act(async () => root.render(<HomeAskBox api={api} />));
  await flush();
  return host;
}

const cards = () => [...document.querySelectorAll("[data-ask-card]")];
const inHome = (host: Element) => [...host.querySelectorAll("[data-home-asks] [data-ask-card]")];
const inChat = () => [...document.querySelectorAll("[data-bots-main-chat] [data-ask-card]")];
const press = async (label: string, scope: ParentNode = document) => {
  await act(async () => { [...scope.querySelectorAll("button")].find((node) => node.textContent === label)!.click(); });
  await flush();
};
const openChat = async () => {
  await act(async () => { document.querySelector<HTMLButtonElement>('button[aria-label="Open TrustBot\'s chat"]')!.click(); });
  await flush();
};
const typeAnswer = async (value: string) => {
  const area = document.querySelector<HTMLTextAreaElement>("[data-ask-card] textarea")!;
  await act(async () => {
    area.focus();
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(area, value);
    area.dispatchEvent(new KeyboardEvent("keyup", { key: "a", bubbles: true }));
  });
};

test("the personal Feed shows each Main decision once and moving its section keeps the typed answer", async () => {
  const { api, log } = service();
  restore = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted = root;
  function Layout({ location }: { location: string }) {
    const { visible, count, outlet } = usePersonalRequestsOutlet();
    return <>
      <div data-composer=""><HomeAskBox api={api} /></div>
      {visible && <section key={location} aria-label="Needs you"><h2>Needs you · {count}</h2>{outlet}</section>}
    </>;
  }
  async function show(location: string) {
    await act(async () => root.render(<PersonalRequestsProvider><Layout location={location} /></PersonalRequestsProvider>));
    await flush();
  }
  await show("loading");
  expect(host.querySelector("[data-composer] [data-ask-card]")).toBeNull();
  expect(host.querySelector("h2")?.textContent).toBe("Needs you · 1");
  expect(host.querySelector("[data-personal-requests] bdi")?.textContent).toBe("TrustBot");
  expect(cards()).toHaveLength(1);
  const original = inHome(host)[0]!;
  await typeAnswer("green");
  await show("connected");
  expect(inHome(host)[0]).toBe(original);
  expect(original.querySelector("textarea")?.value).toBe("green");
  expect(log.decisions).toEqual([]);
  await press("Answer", original);
  expect(log.decisions).toEqual([{ id: "r1", decision: { decision: "answer", answer: "green" } }]);
  expect(cards()).toHaveLength(0);
  expect(host.querySelector("h2")?.textContent).toBe("Needs you · 0");
  expect(host.querySelector("[data-personal-requests] [data-home-receipt]")?.textContent).toBe("Answer saved.");
  expect(host.textContent).not.toContain("green");
});

test("Home separates a real approval from a recap with identical wording, even before connected data arrives", async () => {
  const { FeedViewEntries } = await import("../feed/FeedView");
  const { api, log } = service();
  const text = "Send the client update to Scout";
  api.listRequests = async () => [{
    id: "proposal", kind: "action", action: "message_bots", state: "pending",
    askedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
    outside: false, undelivered: false, targets: [{ key: "a".repeat(32), name: "Scout" }],
    binding: "b".repeat(64), text,
  }];
  const network = Promise.withResolvers<import("../feed/feedStoreTypes").HomeFeedSnapshot>();
  let connectedWrites = 0;
  const unexpected = async (): Promise<never> => { connectedWrites++; throw new Error("Unexpected connected write"); };
  restore = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted = root;
  await act(async () => root.render(<FeedViewEntries realEntries={[]} source={{
    load: () => network.promise,
    saveResponse: unexpected, markSeen: unexpected, snooze: unexpected,
    setDefaultSelector: unexpected, subscribe: () => () => {},
  }} ask={<HomeAskBox api={api} />} privatePosts={{
    controls: null, published: [{ id: "proposal", publishedAt: Date.now(), node: <article>{text}</article> }],
  }} />));
  await flush();
  const approval = host.querySelector('[data-stream="needs"] [data-action-card]');
  expect(approval?.querySelector("[data-action-text]")?.textContent).toBe(text);
  expect(host.querySelector('[data-stream="updates"] [data-personal-update]')?.textContent).toBe(text);
  await act(async () => network.resolve({ entries: [], settings: { defaultSelector: "both" } }));
  await flush();
  expect(host.querySelectorAll("[data-action-card]")).toHaveLength(1);
  expect(host.querySelector('[data-stream="needs"] [data-action-card]')).toBe(approval);
  expect(host.querySelector('[data-stream="updates"] [data-action-card]')).toBeNull();
  expect(log.decisions).toEqual([]);
  expect(log.sends).toEqual([]);
  expect(connectedWrites).toBe(0);
});

test("one request is one card: on Home while the chat is closed, in the chat while it is open, never both", async () => {
  const { api } = service();
  const host = await render(api);
  expect(inHome(host)).toHaveLength(1);
  expect(cards()).toHaveLength(1);
  await openChat();
  expect(inChat()).toHaveLength(1);
  expect(cards()).toHaveLength(1);
  expect(inHome(host)).toHaveLength(0);
});

test("answering in the chat resolves it for Home too; Main gets an app-originated reply with the request id and no free text", async () => {
  const { api, log } = service();
  const host = await render(api);
  await openChat();
  await typeAnswer("green");
  await press("Answer", document.querySelector("[data-ask-card]")!);
  expect(log.decisions).toEqual([{ id: "r1", decision: { decision: "answer", answer: "green" } }]);
  expect(log.sends).toHaveLength(1);
  expect(log.sends[0]!.options).toEqual({ appReply: { requestId: "r1" } });
  expect(log.sends[0]!.text).toBe("");
  expect(document.querySelector("[data-bots-main-chat]")!.textContent).not.toContain("green");
  expect(cards()).toHaveLength(0);
  expect(document.querySelector("[data-app-line]")!.textContent).toBe(ASK_STRINGS.lineAnswered);
  expect(document.querySelector("[data-bots-main-chat]")!.textContent).toContain("Thanks.");
  // Closing the chat afterwards brings nothing back to Home.
  await press("Close");
  expect(inHome(host)).toHaveLength(0);
});

test("saying not now on Home resolves the chat's card too: the chat shows the collapsed outcome, and Main is told once", async () => {
  const { api, log } = service();
  const host = await render(api);
  await press("Not now", inHome(host)[0]);
  expect(log.decisions).toEqual([{ id: "r1", decision: { decision: "decline" } }]);
  expect(log.sends.map((send) => send.options)).toEqual([{ appReply: { requestId: "r1" } }]);
  expect(inHome(host)).toHaveLength(0);
  expect(host.querySelector("[data-home-receipt]")?.textContent).toBe(ASK_STRINGS.declined);
  await openChat();
  expect(host.querySelector("[data-home-receipt]")).toBeNull();
  expect(cards()).toHaveLength(0);
  expect(document.querySelector("[data-ask-outcome]")!.textContent).toBe("You said not now.");
  expect(document.querySelector("[data-app-line]")).toBeNull();
});

test("Home confirms only the saved answer, without repeating the response or replaying it on return", async () => {
  const { api, log } = service();
  const answer = api.answerRequest;
  const pendingWrite = Promise.withResolvers<void>();
  api.answerRequest = async (...args) => { await pendingWrite.promise; return answer(...args); };
  const host = await render(api);
  await typeAnswer("green");
  await press("Answer", inHome(host)[0]);
  expect(host.querySelector("[data-home-receipt]")).toBeNull();
  await act(async () => pendingWrite.resolve());
  await flush();
  expect(host.querySelector("[data-home-receipt]")?.textContent).toBe("Answer saved.");
  expect(log.decisions).toEqual([{ id: "r1", decision: { decision: "answer", answer: "green" } }]);
  expect(log.sends.map(send => send.options)).toEqual([{ appReply: { requestId: "r1" } }]);
  await openChat();
  await press("Close");
  expect(host.querySelector("[data-home-receipt]")).toBeNull();
});

test("a failed decision or a server-reported expiry never confirms a saved answer", async () => {
  const { api, log } = service();
  api.answerRequest = async () => { throw new Error("offline"); };
  const host = await render(api);
  await typeAnswer("green");
  await press("Answer", inHome(host)[0]);
  expect(host.querySelector("[data-home-receipt]")).toBeNull();
  expect(inHome(host)[0]?.textContent).toContain(ASK_STRINGS.sendFailed);
  api.answerRequest = async () => pending({ state: "expired" });
  await press("Answer", inHome(host)[0]);
  expect(host.querySelector("[data-home-receipt]")?.textContent).toBe(ASK_STRINGS.expired);
  expect(log.sends).toEqual([]);
});

test("the decision is held for Main while a turn is still running, then sent once", async () => {
  const { api, log } = service();
  let finish!: () => void;
  const base = api.sendToMain;
  api.sendToMain = async (text, onEvent, signal, options) => {
    if (!options) { await new Promise<void>((resolve) => { finish = resolve; }); }
    return base(text, onEvent, signal, options);
  };
  await render(api);
  const box = document.querySelector<HTMLTextAreaElement>("[data-bots-ask] textarea")!;
  await act(async () => {
    box.focus();
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(box, "hello");
    box.dispatchEvent(new KeyboardEvent("keyup", { key: "a", bubbles: true }));
  });
  await act(async () => { document.querySelector<HTMLButtonElement>('[data-bots-ask] button[type="submit"]')!.click(); });
  await flush();
  await openChat();
  await press("Not now", document.querySelector("[data-ask-card]")!);
  expect(log.decisions).toHaveLength(1);
  expect(log.sends.filter((send) => send.options)).toHaveLength(0);
  await act(async () => { finish(); });
  await flush();
  expect(log.sends.filter((send) => send.options).map((send) => send.options)).toEqual([{ appReply: { requestId: "r1" } }]);
});

test("a decision recorded but never delivered (the page was closed) is delivered once on the next load, answer or not now", async () => {
  const { api, log } = service({ requests: [
    pending({ id: "r1", state: "answered", undelivered: true, question: undefined }),
    pending({ id: "r2", state: "declined", undelivered: true, question: undefined }),
    pending({ id: "r3", state: "answered", undelivered: false, question: undefined }),
  ] });
  await render(api);
  await flush();
  expect(log.sends.map((send) => send.options)).toEqual([{ appReply: { requestId: "r1" } }, { appReply: { requestId: "r2" } }]);
});

test("a question that expires while the chat is open collapses to the expired line and Main is not told", async () => {
  const { api, log } = service();
  await render(api);
  await openChat();
  expect(cards()).toHaveLength(1);
  const expired = { ...pending(), state: "expired" as const, question: undefined };
  api.listRequests = async () => [expired];
  // The chat polls every few seconds while open; a turn ending is the other trigger, so send one.
  const box = document.querySelector<HTMLTextAreaElement>('[data-bots-main-chat] textarea[placeholder="Message TrustBot"]');
  expect(box).not.toBeNull();
  await act(async () => {
    box!.focus();
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(box, "hi");
    box!.dispatchEvent(new KeyboardEvent("keyup", { key: "a", bubbles: true }));
  });
  await act(async () => { document.querySelector<HTMLButtonElement>('[data-bots-main-chat] button[aria-label="Send to TrustBot"]')!.click(); });
  await flush();
  expect(cards()).toHaveLength(0);
  expect(document.querySelector("[data-ask-outcome]")!.textContent).toBe("This question expired.");
  expect(log.sends.filter((send) => send.options)).toHaveLength(0);
});

test("Stop Main from asking turns the setting off, collapses the card and says so; the toggle shows it off", async () => {
  const { api, log } = service();
  await render(api);
  await openChat();
  await press("Stop TrustBot from asking", document.querySelector("[data-ask-card]")!);
  expect(log.asks).toEqual([false]);
  expect(cards()).toHaveLength(0);
  expect(document.querySelector("[data-ask-stopped]")!.textContent).toBe(ASK_STRINGS.stopped);
  expect(document.querySelector<HTMLInputElement>("[data-bots-asks] input")!.checked).toBe(false);
});

test("with the setting off (the default) no ask cards show and the toggle shows off", async () => {
  const { api, log } = service({ enabled: false });
  const host = await render(api);
  await openChat();
  expect(cards()).toHaveLength(0);
  expect(inHome(host)).toHaveLength(0);
  expect(document.querySelector<HTMLInputElement>("[data-bots-asks] input")!.checked).toBe(false);
  await act(async () => { document.querySelector<HTMLInputElement>("[data-bots-asks] input")!.click(); });
  await flush();
  expect(log.asks).toEqual([true]);
});

test("a service without the route (404) shows no toggle, no card and no polling", async () => {
  const { api, log } = service({ missing: true });
  const host = await render(api);
  await openChat();
  expect(document.querySelector("[data-bots-asks]")).toBeNull();
  expect(cards()).toHaveLength(0);
  expect(inHome(host)).toHaveLength(0);
  expect(log.listed).toBe(0);
});

test("the Web access line shows on the card when Web access is on", async () => {
  const { api } = service({ web: "any" });
  const host = await render(api);
  expect(inHome(host)[0]!.querySelector("[data-ask-web]")).not.toBeNull();
});

test("earlier app-originated messages show as muted lines, never as words the owner typed, and never with the answer text", async () => {
  const { api } = service({ requests: [] });
  api.listMainMessages = async () => [
    { id: "a", role: "user", text: "The person answered your question: hunter2", at: "", origin: "app", decision: "answered" },
    { id: "b", role: "bot", text: "Noted.", at: "" },
    { id: "c", role: "user", text: "Any words at all", at: "", origin: "app", decision: "declined" },
    { id: "d", role: "user", text: "typed by me", at: "" },
    { id: "e", role: "user", text: "The person chose not to answer now. Carry on without it.", at: "", origin: "app" },
  ];
  await render(api);
  await openChat();
  await act(async () => { [...document.querySelectorAll("button")].find(node => node.textContent === "Show older messages")!.click(); });
  const chat = document.querySelector("[data-bots-main-chat]")!;
  expect([...chat.querySelectorAll("[data-app-line]")].map((node) => node.textContent)).toEqual([ASK_STRINGS.lineAnswered, ASK_STRINGS.lineDeclined, ASK_STRINGS.lineDeclined]);
  expect(chat.textContent).not.toContain("hunter2");
  expect(chat.textContent).not.toContain("Any words at all");
  expect(chat.textContent).toContain("typed by me");
});

test("a refused app reply (409 no_reply) is quiet: no error, no retry, and the requests are read again", async () => {
  const { api, log } = service();
  api.sendToMain = async (_text, _onEvent, _signal, options) => { if (options) throw new BotsNoReply(); };
  const host = await render(api);
  const before = log.listed;
  await press("Not now", inHome(host)[0]);
  expect(log.decisions).toHaveLength(1);
  expect(log.listed).toBe(before + 1);
  await openChat();
  const chat = document.querySelector("[data-bots-main-chat]")!;
  expect(chat.querySelector('[role="alert"]')).toBeNull();
  expect(chat.textContent).not.toContain("Try again");
});

test("pauses ask polling while hidden and catches up only when visible after the poll interval", async () => {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const realNow = Date.now;
  let nowMs = 1_000_000;
  let nextId = 10_000;
  const pendingTimers = new Map<number, { delay: number; fn: () => void }>();
  Date.now = () => nowMs;
  globalThis.setTimeout = ((fn: (...args: any[]) => void, delay = 0, ...args: any[]) => {
    if (delay < 500) return realSet(fn, delay, ...args);
    const id = nextId++;
    pendingTimers.set(id, { delay, fn: () => fn(...args) });
    return id as unknown as ReturnType<typeof globalThis.setTimeout>;
  }) as typeof globalThis.setTimeout;
  globalThis.clearTimeout = ((id?: ReturnType<typeof globalThis.setTimeout>) => {
    if (typeof id === "number" && pendingTimers.delete(id)) return;
    realClear(id);
  }) as typeof globalThis.clearTimeout;

  const { api, log } = service();
  try {
    await render(api);
    expect(log.listed).toBe(1);
    expect([...pendingTimers.values()].map((t) => t.delay)).toContain(30_000);

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(pendingTimers.size).toBe(0);

    // Returning within 10s (< 30s closed interval) schedules the remaining wait without an immediate fetch.
    nowMs += 10_000;
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await flush();
    expect(log.listed).toBe(1);
    expect([...pendingTimers.values()].map((t) => t.delay)).toEqual([20_000]);

    // Hiding again for >= 30s triggers immediate catch-up upon return.
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    nowMs += 30_000;
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await flush();
    expect(log.listed).toBe(2);
  } finally {
    delete (document as unknown as Record<string, unknown>).visibilityState;
    Date.now = realNow;
    globalThis.setTimeout = realSet;
    globalThis.clearTimeout = realClear;
  }
});

test("snoozing the only pending ask on Home keeps LaterTodayDrawer mounted and lets the owner wake it", async () => {
  const item = pending({ question: "Ship the Monday build?" });
  let current: AskRequest = item;
  const snoozeCalls: Array<{ id: string; until: string | null }> = [];
  const { api } = service({ requests: [item] });
  api.listRequests = async () => [current];
  api.snoozeRequest = async (id, until) => {
    snoozeCalls.push({ id, until });
    current = until ? { ...current, snoozedUntil: until } : { ...current, snoozedUntil: undefined };
    return current;
  };

  restore = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted = root;
  function Layout() {
    const { visible, count, outlet } = usePersonalRequestsOutlet();
    return (
      <>
        <div data-composer=""><HomeAskBox api={api} /></div>
        {visible && <section aria-label="Needs you"><h2>Needs you · {count}</h2>{outlet}</section>}
      </>
    );
  }
  await act(async () => root.render(<PersonalRequestsProvider><Layout /></PersonalRequestsProvider>));
  await flush();

  expect(inHome(host)).toHaveLength(1);
  const card = inHome(host)[0]!;
  await act(async () => { card.querySelector<HTMLButtonElement>("[data-ask-later-toggle]")!.click(); });
  await flush();
  await press("In 1 hour", card);

  expect(snoozeCalls).toHaveLength(1);
  expect(snoozeCalls[0]!.id).toBe(item.id);
  expect(typeof snoozeCalls[0]!.until).toBe("string");
  expect(inHome(host)).toHaveLength(0);
  expect(host.querySelector("h2")?.textContent).toBe("Needs you · 0");

  const drawer = host.querySelector("[data-home-asks] [data-later-today-drawer]");
  expect(drawer).not.toBeNull();
  await act(async () => { drawer!.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click(); });
  await flush();
  expect(drawer!.textContent).toContain("Ship the Monday build?");

  await act(async () => { drawer!.querySelector<HTMLButtonElement>("ul button")!.click(); });
  await flush();
  expect(snoozeCalls).toHaveLength(2);
  expect(snoozeCalls[1]).toEqual({ id: item.id, until: null });
  expect(inHome(host)).toHaveLength(1);
  expect(host.querySelector("h2")?.textContent).toBe("Needs you · 1");
});
