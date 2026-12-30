import { afterEach, expect, setSystemTime, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { computeAskTermsOf, TCAP_CARD_UNDO_SECONDS, TCAP_SNOOZE_DEADLINE_BUFFER_MS } from "@tinyboilerplate/core/tcap";

import { COMMENT_COPY, UNDO_SECONDS } from "@/feed/cardKit";
import { SendPills } from "@/feed/SendPills";
import { useUndoBar } from "@/feed/UndoBar";
import { installDom } from "@/test/dom";
import { installFakeClock, type FakeClock } from "@/test/fakeClock.fixture";
import { AskCards } from "./AskCards";
import { ACTION_STRINGS } from "./actionStrings";
import { ASK_STRINGS } from "./askStrings";
import {
  BotsCommentLimit, BotsSecretBlocked, BotsSnoozeBlocked, BotsTermsChanged, createBotsApi,
  type ActionRequest, type AskDecision, type AskRequest, type MainRequest, type SecretRequest,
} from "./botsApi";
import { SecretCards } from "./SecretCard";
import { useAsks, type AsksApi } from "./useAsks";

const NOW = Date.parse("2026-12-30T10:00:00.000Z");
const HOUR = 3_600_000;

let restore: (() => void) | undefined;
let clock: FakeClock | undefined;
let mounted: Root | undefined;

afterEach(() => {
  if (mounted) act(() => mounted!.unmount());
  mounted = undefined;
  clock?.restore();
  clock = undefined;
  restore?.();
  restore = undefined;
  setSystemTime();
});

const askWithTerms = (over: Partial<AskRequest> = {}): AskRequest => {
  const id = over.id ?? "a".repeat(24);
  const question = over.question ?? "Ship the Monday build?";
  const choices = over.choices ?? ["Proceed", "Hold"];
  const outside = over.outside ?? false;
  const expiresAt = over.expiresAt ?? new Date(NOW + 24 * HOUR).toISOString();
  return {
    id,
    kind: "ask",
    state: "pending",
    askedAt: new Date(NOW - HOUR).toISOString(),
    expiresAt,
    question,
    choices,
    outside,
    undelivered: false,
    termsOf: computeAskTermsOf({ id, question, choices, outside, expiresAt }),
    ...over,
  };
};

const secretCallAction = (over: Partial<ActionRequest> = {}): ActionRequest => ({
  id: "c".repeat(24),
  kind: "action",
  action: "secret_call",
  state: "pending",
  askedAt: new Date(NOW - HOUR).toISOString(),
  expiresAt: new Date(NOW + 20 * HOUR).toISOString(),
  outside: true,
  undelivered: false,
  targets: [],
  binding: "d".repeat(64),
  secretCall: {
    secretName: "LINEAR_KEY",
    method: "POST",
    host: "api.linear.app",
    path: "/graphql",
    bodyPreview: '{"query":"mutation { ok }"}',
  },
  ...over,
});

const secretCard = (): SecretRequest => ({
  id: "s".repeat(24),
  kind: "secret",
  state: "pending",
  askedAt: new Date(NOW - HOUR).toISOString(),
  expiresAt: new Date(NOW + 20 * HOUR).toISOString(),
  name: "OPENAI_API_KEY",
  sites: ["api.openai.com"],
  service: "OpenAI",
  why: "Summarize notes.",
  approveUrl: "https://openkey.so/approve/abc",
  outside: false,
  undelivered: false,
});

async function flush() {
  await act(async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });
}

function setupDom(withFakeClock = true) {
  setSystemTime(NOW);
  restore = installDom();
  if (withFakeClock) clock = installFakeClock();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted = root;
  return { host, root };
}

const button = (scope: ParentNode, label: string) =>
  [...scope.querySelectorAll("button")].find((node) => node.textContent === label) as HTMLButtonElement | undefined;

const typeInput = async (input: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  await act(async () => {
    input.focus();
    const proto = input.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(input, value);
    input.dispatchEvent(new KeyboardEvent("keyup", { key: "a", bubbles: true }));
  });
};

test("botsApi parses termsOf/snoozedUntil/comments, forwards termsOf, and maps 409/400 card invariant errors", async () => {
  const ask = askWithTerms({
    snoozedUntil: new Date(NOW + HOUR).toISOString(),
    comments: [{ id: "1234abcd", author: "owner", text: "Check Q4.", at: new Date(NOW).toISOString() }],
  });
  const seen: { url: string; method?: string; body?: string }[] = [];
  const makeApi = (responder: () => Response) => createBotsApi({
    baseUrl: "https://backend.test/",
    getToken: () => "tok",
    fetch: async (input, init) => {
      seen.push({ url: String(input), method: init?.method, body: typeof init?.body === "string" ? init.body : undefined });
      return responder();
    },
  });

  const listed = await makeApi(() => Response.json({ requests: [ask] })).listRequests();
  expect(listed[0]).toMatchObject({ id: ask.id, termsOf: ask.termsOf, snoozedUntil: ask.snoozedUntil, comments: ask.comments });

  await makeApi(() => Response.json({ ...ask, state: "answered" }))
    .answerRequest(ask.id, { decision: "answer", choice: 0, termsOf: ask.termsOf });
  expect(JSON.parse(seen.at(-1)!.body!)).toEqual({ decision: "answer", choice: 0, termsOf: ask.termsOf });

  await expect(makeApi(() => Response.json({ error: "terms_changed" }, { status: 409 }))
    .answerRequest(ask.id, { decision: "decline", termsOf: "0".repeat(64) })).rejects.toBeInstanceOf(BotsTermsChanged);
  await expect(makeApi(() => Response.json({ error: "snooze_blocked" }, { status: 400 }))
    .snoozeRequest!(ask.id, new Date(NOW + HOUR).toISOString())).rejects.toBeInstanceOf(BotsSnoozeBlocked);
  await expect(makeApi(() => Response.json({ error: "secret_blocked" }, { status: 400 }))
    .commentRequest!(ask.id, "bad")).rejects.toBeInstanceOf(BotsSecretBlocked);
  await expect(makeApi(() => Response.json({ error: "limit_reached" }, { status: 409 }))
    .commentRequest!(ask.id, "over")).rejects.toBeInstanceOf(BotsCommentLimit);
});

test("useUndoBar keeps default UNDO_SECONDS = 5 for existing Feed callers while supporting 6s override", async () => {
  const { host, root } = setupDom(true);
  let committed = 0;
  function DefaultBar() {
    const bar = useUndoBar(() => {});
    return (
      <>
        <button type="button" onClick={() => bar.push({ key: "k1", text: "Dropped", announce: "Dropping", commit: async () => { committed++; } })}>
          Trigger
        </button>
        <SendPills items={bar.pills} />
      </>
    );
  }
  await act(async () => root.render(<DefaultBar />));
  expect(UNDO_SECONDS).toBe(5);
  await act(async () => button(host, "Trigger")!.click());
  expect(host.querySelector("[data-send-pills]")!.textContent).toContain("5");
  await clock!.advance(4_000);
  expect(committed).toBe(0);
  await clock!.advance(1_250);
  expect(committed).toBe(1);
});

test("AskCard 6-second Undo cancels before POST lands, restores typed draft, commits after 6s, and flushes on pagehide", async () => {
  const { host, root } = setupDom(true);
  let requests: MainRequest[] = [askWithTerms()];
  const posted: { id: string; decision: AskDecision }[] = [];
  const api: AsksApi = {
    getAsks: async () => ({ enabled: true }),
    setAsks: async (s) => s,
    getMainWeb: async () => ({ mode: "off", hosts: [], available: true, today: { searches: 0, pages: 0, blocked: 0 } }),
    listRequests: async () => requests,
    answerRequest: async (id, decision) => {
      posted.push({ id, decision: decision as AskDecision });
      const updated: AskRequest = { ...(requests[0] as AskRequest), state: "answered", question: undefined, choices: undefined };
      requests = [updated];
      return updated;
    },
  };
  function Harness() {
    const asks = useAsks(api, { open: true, onDecided: () => {} });
    return <AskCards asks={asks} />;
  }
  await act(async () => root.render(<Harness />));
  await flush();

  // Type draft -> click Answer -> card hides and 6s Undo pill appears; zero POSTs yet.
  await typeInput(host.querySelector("[data-ask-card] textarea")!, "Ship Monday");
  await act(async () => button(host, "Answer")!.click());
  expect(host.querySelector("[data-ask-card]")).toBeNull();
  const pill = host.querySelector("[data-send-pills]")!;
  expect(pill).not.toBeNull();
  expect(pill.textContent).toContain("Answer pending: Ship Monday");
  expect(pill.textContent).toContain(String(TCAP_CARD_UNDO_SECONDS));
  expect(host.querySelector('div.sr-only[role="status"]')!.textContent).toContain(
    `Undo is available for up to ${TCAP_CARD_UNDO_SECONDS} seconds`,
  );
  expect(posted).toEqual([]);

  // Click Undo after 3s -> zero POSTs, card returns with typed draft preserved!
  await clock!.advance(3_000);
  expect(posted).toEqual([]);
  await act(async () => button(pill, "Undo")!.click());
  expect(posted).toEqual([]);
  const restoredArea = host.querySelector<HTMLTextAreaElement>("[data-ask-card] textarea")!;
  expect(restoredArea).not.toBeNull();
  expect(restoredArea.value).toBe("Ship Monday");

  // Click Answer again -> wait 5s (still not sent!) -> wait past 6s -> commits with exact termsOf!
  await act(async () => button(host, "Answer")!.click());
  await clock!.advance(5_000);
  expect(posted).toEqual([]);
  await clock!.advance(1_250);
  await flush();
  expect(posted).toEqual([{
    id: "a".repeat(24),
    decision: { decision: "answer", answer: "Ship Monday", termsOf: askWithTerms().termsOf },
  }]);

  // Second card: tap Not now -> verify pending decline pill copy & Undo, then click choice "Proceed" -> fire pagehide after 1s -> flushes POST immediately!
  const second = askWithTerms({ id: "9".repeat(24), question: "Second question?" });
  requests = [second];
  await act(async () => root.render(<Harness />));
  await clock!.advance(5_000);
  await flush();
  await act(async () => button(host, ASK_STRINGS.notNow)!.click());
  expect(posted).toHaveLength(1);
  const declinePill = host.querySelector("[data-send-pills]")!;
  expect(declinePill.textContent).toContain("Not now · Pending");
  expect(host.querySelector('div.sr-only[role="status"]')!.textContent).toContain(
    `Undo is available for up to ${TCAP_CARD_UNDO_SECONDS} seconds`,
  );
  await act(async () => button(declinePill, "Undo")!.click());
  expect(posted).toHaveLength(1);
  await act(async () => button(host, "Proceed")!.click());
  expect(posted).toHaveLength(1);
  await clock!.advance(1_000);
  await act(async () => { window.dispatchEvent(new Event("pagehide")); });
  await flush();
  expect(posted).toHaveLength(2);
  expect(posted[1]).toEqual({
    id: "9".repeat(24),
    decision: { decision: "answer", choice: 0, termsOf: second.termsOf },
  });
});

test("409 terms_changed re-polls and displays neutral changed-terms notice without dropping the card", async () => {
  const { host, root } = setupDom(true);
  const v1 = askWithTerms({ question: "Approve $100 spend?" });
  const v2 = askWithTerms({ question: "Approve $250 spend?" });
  let current = v1;
  let polls = 0;
  let attempts = 0;
  const api: AsksApi = {
    getAsks: async () => ({ enabled: true }),
    setAsks: async (s) => s,
    getMainWeb: async () => ({ mode: "off", hosts: [], available: true, today: { searches: 0, pages: 0, blocked: 0 } }),
    listRequests: async () => { polls++; return [current]; },
    answerRequest: async (_id, decision) => {
      attempts++;
      if (attempts === 1) {
        current = v2;
        throw new BotsTermsChanged();
      }
      expect((decision as { termsOf?: string }).termsOf).toBe(v2.termsOf);
      current = { ...v2, state: "answered", question: undefined, choices: undefined };
      return current;
    },
  };
  function Harness() {
    const asks = useAsks(api, { open: true, onDecided: () => {} });
    return <AskCards asks={asks} />;
  }
  await act(async () => root.render(<Harness />));
  await flush();
  expect(host.querySelector("[data-ask-question]")!.textContent).toBe("“Approve $100 spend?”");

  // Tap Proceed -> click Send now to flush immediately -> hits 409 terms_changed.
  const pollsBefore = polls;
  await act(async () => button(host, "Proceed")!.click());
  await act(async () => host.querySelector<HTMLButtonElement>("[data-send-now]")!.click());
  await flush();

  // Card stays visible with refreshed terms and clear neutral notice.
  expect(polls).toBeGreaterThan(pollsBefore);
  expect(host.querySelector("[data-ask-card]")).not.toBeNull();
  expect(host.querySelector("[data-ask-question]")!.textContent).toBe("“Approve $250 spend?”");
  expect(host.querySelector("[data-ask-terms-changed]")!.textContent).toBe(
    "This card changed. Your answer wasn’t sent. Review the new version before answering.",
  );
});

test("Later snoozes ordinary AskCard into LaterTodayDrawer and is strictly hidden on SecretCard, SecretCallActionCard, and imminent deadlines", async () => {
  const { host, root } = setupDom(false);
  const eligible = askWithTerms({ id: "a".repeat(24), question: "Pick catering vendor?" });
  const imminent = askWithTerms({
    id: "b".repeat(24),
    question: "Approve wire before noon?",
    expiresAt: new Date(NOW + TCAP_SNOOZE_DEADLINE_BUFFER_MS - 60_000).toISOString(),
  });
  const sc = secretCallAction();
  const sec = secretCard();
  let requests: MainRequest[] = [eligible, imminent, sc, sec];
  const snoozeCalls: Array<{ id: string; until: string | null }> = [];
  const api: AsksApi = {
    getAsks: async () => ({ enabled: true }),
    setAsks: async (s) => s,
    getMainWeb: async () => ({ mode: "off", hosts: [], available: true, today: { searches: 0, pages: 0, blocked: 0 } }),
    listRequests: async () => requests,
    answerRequest: async () => { throw new Error("unused"); },
    snoozeRequest: async (id, until) => {
      snoozeCalls.push({ id, until });
      requests = requests.map((item) => item.id === id && item.kind === "ask"
        ? { ...item, snoozedUntil: until ?? undefined }
        : item);
      return requests.find((item) => item.id === id)!;
    },
  };
  function Harness() {
    const asks = useAsks(api, { open: true, onDecided: () => {} });
    return (
      <>
        <AskCards asks={asks} />
        <SecretCards asks={asks} chat />
      </>
    );
  }
  await act(async () => root.render(<Harness />));
  await flush();

  // Eligible card has Later; imminent deadline, secret_call, and SecretCard strictly do NOT.
  const eligibleEl = host.querySelector(`[data-ask-id="${eligible.id}"]`)!;
  const imminentEl = host.querySelector(`[data-ask-id="${imminent.id}"]`)!;
  const scEl = host.querySelector("[data-secret-call-card]")!;
  const secEl = host.querySelector("[data-secret-card]")!;
  expect(eligibleEl.querySelector("[data-ask-later-toggle]")).not.toBeNull();
  expect(imminentEl.querySelector("[data-ask-later-toggle]")).toBeNull();
  expect(scEl.querySelector("[data-ask-later-toggle]")).toBeNull();
  expect(secEl.querySelector("[data-ask-later-toggle]")).toBeNull();

  // Open Later -> verify only presets strictly before expiresAt are rendered (never "Next week" on a 24h ask).
  await act(async () => eligibleEl.querySelector<HTMLButtonElement>("[data-ask-later-toggle]")!.click());
  const renderedLabels = [...eligibleEl.querySelectorAll("[data-ask-later-choices] button")].map((node) => node.textContent);
  expect(renderedLabels).toContain("In 1 hour");
  expect(renderedLabels).not.toContain("Next week");

  // Pick "In 1 hour" -> moves out of active cards into LaterTodayDrawer.
  await act(async () => button(eligibleEl, "In 1 hour")!.click());
  await flush();
  expect(snoozeCalls).toHaveLength(1);
  expect(snoozeCalls[0]!.id).toBe(eligible.id);
  expect(host.querySelector(`[data-ask-id="${eligible.id}"]`)).toBeNull();

  const drawer = host.querySelector("[data-later-today-drawer]")!;
  expect(drawer).not.toBeNull();
  expect(drawer.textContent).toContain("Later");
  expect(drawer.textContent).not.toContain("Later today");
  // Expand LaterTodayDrawer and tap the snoozed card to wake it back up.
  await act(async () => drawer.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
  expect(drawer.textContent).toContain("Questions come back at the time you chose.");
  expect(drawer.textContent).toContain("Pick catering vendor?");
  await act(async () => drawer.querySelector<HTMLButtonElement>("ul button")!.click());
  await flush();
  expect(snoozeCalls.at(-1)).toEqual({ id: eligible.id, until: null });
  expect(host.querySelector(`[data-ask-id="${eligible.id}"]`)).not.toBeNull();
});

test("AskCard snooze presets exclude every preset at or after expiresAt (F3)", async () => {
  const { host, root } = setupDom(false);
  // Expires in 3 hours (> 2h buffer so snooze is allowed, but before Tonight/Tomorrow/Next week).
  const shortAsk = askWithTerms({
    id: "e".repeat(24),
    question: "Confirm afternoon slot?",
    expiresAt: new Date(NOW + 3 * HOUR).toISOString(),
  });
  const api: AsksApi = {
    getAsks: async () => ({ enabled: true }),
    setAsks: async (s) => s,
    getMainWeb: async () => ({ mode: "off", hosts: [], available: true, today: { searches: 0, pages: 0, blocked: 0 } }),
    listRequests: async () => [shortAsk],
    answerRequest: async () => { throw new Error("unused"); },
    snoozeRequest: async () => shortAsk,
  };
  function Harness() {
    const asks = useAsks(api, { open: true, onDecided: () => {} });
    return <AskCards asks={asks} />;
  }
  await act(async () => root.render(<Harness />));
  await flush();

  const el = host.querySelector(`[data-ask-id="${shortAsk.id}"]`)!;
  await act(async () => el.querySelector<HTMLButtonElement>("[data-ask-later-toggle]")!.click());
  const labels = [...el.querySelectorAll("[data-ask-later-choices] button")].map((node) => node.textContent);
  expect(labels).toEqual(["In 1 hour"]);
});

test("inline non-answering comments reuse COMMENT_COPY.notAnAnswer and never trigger answerRequest or approval", async () => {
  const { host, root } = setupDom(false);
  const ask = askWithTerms();
  const sc = secretCallAction();
  let requests: MainRequest[] = [ask, sc];
  let answerCalls = 0;
  let decidedCalls = 0;
  const commentCalls: Array<{ id: string; text: string }> = [];

  const api: AsksApi = {
    getAsks: async () => ({ enabled: true }),
    setAsks: async (s) => s,
    getMainWeb: async () => ({ mode: "off", hosts: [], available: true, today: { searches: 0, pages: 0, blocked: 0 } }),
    listRequests: async () => requests,
    answerRequest: async () => { answerCalls++; throw new Error("must not answer"); },
    commentRequest: async (id, text) => {
      commentCalls.push({ id, text });
      if (text.includes("BADSECRET")) throw new BotsSecretBlocked();
      const comment = { id: `${commentCalls.length}`.padStart(8, "0"), author: "owner" as const, text, at: new Date(NOW).toISOString() };
      requests = requests.map((item) => item.id === id
        ? { ...item, comments: [...(item.comments ?? []), comment] }
        : item);
      return { request: requests.find((item) => item.id === id)!, comment };
    },
  };
  function Harness() {
    const asks = useAsks(api, { open: true, onDecided: () => { decidedCalls++; } });
    return <AskCards asks={asks} />;
  }
  await act(async () => root.render(<Harness />));
  await flush();

  // Comment on AskCard
  const askEl = host.querySelector(`[data-ask-id="${ask.id}"]`)!;
  await act(async () => askEl.querySelector<HTMLButtonElement>("[data-card-comment-toggle]")!.click());
  expect(askEl.querySelector<HTMLInputElement>("[data-card-comment-input]")!.placeholder).toBe("Add a comment without answering");
  expect(askEl.querySelector("[data-card-comment-note]")!.textContent).toBe(COMMENT_COPY.notAnAnswer);
  await typeInput(askEl.querySelector<HTMLInputElement>("[data-card-comment-input]")!, "Wait for design sign-off.");
  await act(async () => button(askEl, ASK_STRINGS.commentSend)!.click());
  await flush();
  expect(askEl.querySelector("[data-card-comment]")!.textContent).toContain("Wait for design sign-off.");

  // Comment on SecretCallActionCard shows ONLY the non-approval note (no duplicate generic note) and never approves.
  const scEl = host.querySelector("[data-secret-call-card]")!;
  await act(async () => scEl.querySelector<HTMLButtonElement>("[data-card-comment-toggle]")!.click());
  expect(scEl.querySelector<HTMLInputElement>("[data-card-comment-input]")!.placeholder).toBe("Add a comment without approving");
  expect(scEl.querySelector("[data-card-comment-note]")!.textContent).toBe(ACTION_STRINGS.commentNotApproval);
  expect(scEl.querySelector("[data-card-comment-note]")!.textContent).not.toContain(COMMENT_COPY.notAnAnswer);
  await typeInput(scEl.querySelector<HTMLInputElement>("[data-card-comment-input]")!, "Confirm workspace ID first.");
  await act(async () => button(scEl, ACTION_STRINGS.commentSend)!.click());
  await flush();
  expect(scEl.querySelector("[data-card-comment]")!.textContent).toContain("Confirm workspace ID first.");

  // Secret-blocked comment shows neutral notice without crashing.
  await typeInput(askEl.querySelector<HTMLInputElement>("[data-card-comment-input]")!, "BADSECRET");
  await act(async () => button(askEl, ASK_STRINGS.commentSend)!.click());
  await flush();
  expect(askEl.querySelector("[data-card-comment-error]")!.textContent).toBe(ASK_STRINGS.commentSecretBlocked);

  // Invariant: comments NEVER called answerRequest or onDecided, and both cards remain pending.
  expect(answerCalls).toBe(0);
  expect(decidedCalls).toBe(0);
  expect(host.querySelector(`[data-ask-id="${ask.id}"]`)).not.toBeNull();
  expect(host.querySelector("[data-secret-call-card]")).not.toBeNull();
});
