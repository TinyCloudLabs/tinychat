import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SessionStore } from "@tinyboilerplate/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import { installDom } from "@/test/dom";
import { ACTION_STRINGS } from "./actionStrings";
import { AskCards, AppLine } from "./AskCards";
import {
  BOT_GRANT_MAX_LIFETIME_MS,
  PRIMARY_READ_GRANT_MAX_MS,
  primaryReadGrantLifetime,
} from "./botGrantLifetime";
import type { AccessOffer, ActionRequest, AskDecision, BotsApi, MainEvent, MainRequest, WebSettings } from "./botsApi";
import { ACCESS_OFFER_STRINGS } from "./botsStrings";
import { InlineAccessOffer } from "./InlineAccessOffer";
import type { MeetingsAccessApi } from "./MeetingsAccess";
import StandingReadsCard from "./StandingReadsCard";
import type { ReadArea } from "./trustbotReadAreas";
import {
  ensureDefaultTrustBotReads,
  type ReadGrant,
  type ReadSettings,
} from "./trustbotReadGrant";
import { useAsks, type AsksApi } from "./useAsks";
import { listedHost, MAX_WEB_HOSTS, parseAccessOffers } from "./webHost";

const actualSheet = { ...(await import("../components/ui/responsive-sheet")) };
afterAll(() => { mock.module("../components/ui/responsive-sheet", () => actualSheet); });
mock.module("../components/ui/responsive-sheet", () => ({
  ...actualSheet,
  ResponsiveSheet: (props: { open: boolean; title: ReactNode; headerActions?: ReactNode; children?: ReactNode; footer?: ReactNode; contentProps?: Record<string, string> }) =>
    props.open ? <div role="dialog" {...props.contentProps}><h2>{props.title}</h2>{props.headerActions}{props.children}<div data-footer="">{props.footer}</div></div> : null,
}));
const { MainChat } = await import("./MainChat");
const { useMainChat } = await import("./useMainChat");

const DID = "did:pkh:eip155:1:0x" + "11".repeat(20);
const SESSION_DID = "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK";
const DAY_MS = 86_400_000;
const GRANT: ReadGrant = { serialized: "s", siwe: "w", signature: "g" };

let restore: (() => void) | undefined;
let mounted: Root | undefined;
afterEach(() => {
  if (mounted) act(() => mounted!.unmount());
  mounted = undefined;
  restore?.();
  restore = undefined;
});

const flush = () => act(async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); });

function fakeJwt(payload: Record<string, unknown>): string {
  const encode = (obj: unknown) => btoa(JSON.stringify(obj)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode(payload)}.sig`;
}

function makeTcw(options: {
  now: number;
  siweDays?: number;
  hasPermissions?: boolean;
  prompted?: boolean;
  onDelegate?: (areas: unknown, expiry: number) => void;
}) {
  const expiryIso = new Date(options.now + (options.siweDays ?? 14) * DAY_MS).toISOString();
  const siwe = `example.com wants you to sign in\nURI: ${SESSION_DID}\nExpiration Time: ${expiryIso}`;
  return {
    session: () => ({ siwe, signature: "sig" }),
    hosts: [],
    hasPermissions: () => options.hasPermissions ?? true,
    delegateTo: async (_did: string, areas: unknown, { expiry }: { expiry: number }) => {
      options.onDelegate?.(areas, expiry);
      if (options.prompted) return { prompted: true };
      return {
        prompted: false,
        delegation: { cid: "cid-new", expiry: new Date(options.now + expiry), authHeader: "Bearer fixture" },
      };
    },
    revokeDelegation: async () => ({ ok: true }),
  } as unknown as TinyCloudWeb;
}

test("primaryReadGrantLifetime uses 90-day cap and verified bearer renewal while BOT_GRANT_MAX_LIFETIME_MS stays 30 days", () => {
  expect(BOT_GRANT_MAX_LIFETIME_MS).toBe(30 * DAY_MS);
  expect(PRIMARY_READ_GRANT_MAX_MS).toBe(90 * DAY_MS);

  const now = Date.UTC(2026, 11, 1, 0, 0, 0);
  const siwe = `example.com wants you to sign in\nURI: ${SESSION_DID}\nExpiration Time: ${new Date(now + 14 * DAY_MS).toISOString()}`;

  // Without bearer renewal, bounded by SIWE expiry (14d).
  expect(primaryReadGrantLifetime(siwe, null, now)).toBe(14 * DAY_MS);

  // With verified bearer renewal to 80d, uses 80d.
  const renewed80 = fakeJwt({ renewal: { sessionDid: SESSION_DID, end: Math.floor((now + 80 * DAY_MS) / 1000) } });
  expect(primaryReadGrantLifetime(siwe, renewed80, now)).toBe(80 * DAY_MS);

  // With verified bearer renewal beyond 90d, capped at 90d.
  const renewed120 = fakeJwt({ renewal: { sessionDid: SESSION_DID, end: Math.floor((now + 120 * DAY_MS) / 1000) } });
  expect(primaryReadGrantLifetime(siwe, renewed120, now)).toBe(90 * DAY_MS);

  // With mismatched sessionDid in bearer renewal, falls back to SIWE expiry (14d).
  const wrongDid = fakeJwt({ renewal: { sessionDid: "did:key:z6Mkother", end: Math.floor((now + 80 * DAY_MS) / 1000) } });
  expect(primaryReadGrantLifetime(siwe, wrongDid, now)).toBe(14 * DAY_MS);
});

test("ensureDefaultTrustBotReads provisions meetings and feed_chats together once, skips disabledAreas, never touches telegram, and fails closed", async () => {
  const now = Date.now();
  const bulkCalls: ReadArea[][] = [];
  const delegated: unknown[] = [];

  // 1. Fresh account: both primary areas off, no disabledAreas -> provisions both in one bulk call, never touches telegram.
  const freshSettings: ReadSettings = {
    serviceDid: DID,
    expiresAt: null,
    grantCid: null,
    areas: { meetings: "off", feed_chats: "off", telegram: "off" },
    disabledAreas: [],
  };
  const tcw = makeTcw({ now, siweDays: 90, onDelegate: (areas) => delegated.push(areas) });
  const ok = await ensureDefaultTrustBotReads(tcw, {
    readSettings: async () => freshSettings,
    signReadGrant: async (_did, areas) => {
      delegated.push(areas);
      return GRANT;
    },
    setReadAreas: async (areas) => {
      bulkCalls.push([...areas]);
      return { ...freshSettings, expiresAt: now + 90 * DAY_MS, areas: { meetings: "on", feed_chats: "on", telegram: "off" } };
    },
  });
  expect(ok).toBe(true);
  expect(bulkCalls).toEqual([["meetings", "feed_chats"]]);
  expect(delegated).toEqual([["meetings", "feed_chats"]]);

  // 2. Persistent opt-out: meetings in disabledAreas -> provisions feed_chats only.
  bulkCalls.length = 0;
  const partialOptOut: ReadSettings = {
    serviceDid: DID,
    expiresAt: null,
    grantCid: null,
    areas: { meetings: "off", feed_chats: "off", telegram: "off" },
    disabledAreas: ["meetings"],
  };
  expect(await ensureDefaultTrustBotReads(tcw, {
    readSettings: async () => partialOptOut,
    signReadGrant: async () => GRANT,
    setReadAreas: async (areas) => {
      bulkCalls.push([...areas]);
      return { ...partialOptOut, areas: { meetings: "off", feed_chats: "on", telegram: "off" } };
    },
  })).toBe(true);
  expect(bulkCalls).toEqual([["feed_chats"]]);

  // 3. Both opted out -> no calls at all.
  bulkCalls.length = 0;
  expect(await ensureDefaultTrustBotReads(tcw, {
    readSettings: async () => ({ ...freshSettings, disabledAreas: ["meetings", "feed_chats"] }),
    signReadGrant: async () => { throw new Error("should not sign"); },
    setReadAreas: async () => { throw new Error("should not put"); },
  })).toBe(false);

  // 4. Fail closed on readSettings failure.
  expect(await ensureDefaultTrustBotReads(tcw, {
    readSettings: async () => { throw new Error("network_timeout"); },
    signReadGrant: async () => { throw new Error("should not sign"); },
    setReadAreas: async () => { throw new Error("should not put"); },
  })).toBe(false);

  // 5. No silent permissions -> returns false without prompting.
  const noPermTcw = makeTcw({ now, hasPermissions: false });
  expect(await ensureDefaultTrustBotReads(noPermTcw, {
    readSettings: async () => freshSettings,
    signReadGrant: async () => { throw new Error("should not sign"); },
    setReadAreas: async () => { throw new Error("should not put"); },
  })).toBe(false);

  // 6. delegateTo returns prompted: true -> fails closed, never uploads.
  const promptedTcw = makeTcw({ now, prompted: true });
  expect(await ensureDefaultTrustBotReads(promptedTcw, {
    readSettings: async () => freshSettings,
    setReadAreas: async () => { throw new Error("should not put"); },
  })).toBe(false);
});

test("webHost canonicalization and parseAccessOffers validate hosts, drop non-primary areas, and cap at 4 unique offers", () => {
  expect(listedHost("Docs.Example.COM")).toBe("docs.example.com");
  expect(listedHost("docs.example.com.")).toBe("docs.example.com");
  expect(listedHost("github.io")).toBeUndefined();
  expect(listedHost("pages.dev")).toBeUndefined();
  expect(listedHost("app.pages.dev")).toBe("app.pages.dev");
  expect(listedHost("co.uk")).toBeUndefined();
  expect(listedHost("127.0.0.1")).toBeUndefined();
  expect(listedHost("localhost")).toBeUndefined();
  expect(listedHost("router.home.arpa")).toBeUndefined();
  expect(listedHost("portal.intranet")).toBeUndefined();
  expect(listedHost("https://docs.example.com/a")).toBeUndefined();

  const offers = parseAccessOffers([
    { kind: "read_area", area: "meetings", reason: "off", outside: false },
    { kind: "read_area", area: "telegram", reason: "off", outside: false },
    { kind: "read_area", area: "meetings", reason: "ended", outside: false },
    { kind: "web_site", host: "Docs.Example.com", outside: false },
    { kind: "web_site", host: "docs.example.com", outside: true },
    { kind: "web_site", host: "github.io", outside: false },
    { kind: "web_off", host: "news.example.org", outside: false },
    { kind: "read_area", area: "feed_chats", reason: "ended", outside: false },
    { kind: "web_site", host: "extra.example.net", outside: false },
  ]);
  expect(offers).toEqual([
    { kind: "read_area", area: "meetings", reason: "off", outside: false },
    { kind: "web_site", host: "docs.example.com", outside: true },
    { kind: "web_off", host: "news.example.org", outside: false },
    { kind: "read_area", area: "feed_chats", reason: "ended", outside: false },
  ]);
});

test("InlineAccessOffer handles web_site (append without widening to any, 50-host cap), web_off, outside note, and Not now", async () => {
  restore = installDom();
  const savedWeb: { mode: WebSettings["mode"]; hosts: string[] }[] = [];
  let dismissed = 0;
  let granted = 0;
  let currentWeb: WebSettings = { mode: "listed", hosts: ["a.example.com"], available: true, today: { searches: 0, pages: 0, blocked: 0 } };
  const webApi = {
    getMainWeb: async () => currentWeb,
    setMainWeb: async (next: { mode: WebSettings["mode"]; hosts: string[] }) => {
      savedWeb.push(next);
      currentWeb = { ...currentWeb, mode: next.mode, hosts: next.hosts };
      return currentWeb;
    },
  };

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted = root;

  const siteOffer: AccessOffer = { kind: "web_site", host: "docs.example.com", outside: true };
  await act(async () => {
    root.render(
      <InlineAccessOffer
        offer={siteOffer}
        webAccess={webApi}
        onDismiss={() => { dismissed += 1; }}
        onGranted={() => { granted += 1; }}
      />,
    );
  });
  await flush();

  expect(host.textContent).toContain(ACCESS_OFFER_STRINGS.webSiteTitle("docs.example.com"));
  expect(host.querySelector("[data-offer-outside]")?.textContent).toBe(ACCESS_OFFER_STRINGS.outside);
  expect(host.querySelector('[role="alertdialog"]')).toBeNull();

  const allowBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === ACCESS_OFFER_STRINGS.allowHost("docs.example.com"))!;
  await act(async () => { allowBtn.click(); });
  await flush();
  expect(savedWeb).toEqual([{ mode: "listed", hosts: ["a.example.com", "docs.example.com"] }]);
  expect(granted).toBe(1);

  // At MAX_WEB_HOSTS = 50, refuse adding a 51st host and display the limit error.
  savedWeb.length = 0;
  granted = 0;
  currentWeb = {
    mode: "listed",
    hosts: Array.from({ length: MAX_WEB_HOSTS }, (_, i) => `s${i}.example.com`),
    available: true,
    today: { searches: 0, pages: 0, blocked: 0 },
  };
  await act(async () => {
    root.render(
      <InlineAccessOffer
        offer={{ kind: "web_site", host: "overflow.example.com", outside: false }}
        webAccess={webApi}
        onDismiss={() => {}}
        onGranted={() => { granted += 1; }}
      />,
    );
  });
  await flush();
  const overflowBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === ACCESS_OFFER_STRINGS.allowHost("overflow.example.com"))!;
  await act(async () => { overflowBtn.click(); });
  await flush();
  expect(savedWeb).toHaveLength(0);
  expect(granted).toBe(0);
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(ACCESS_OFFER_STRINGS.hostLimit);

  // web_off with host offers Allow <host> (listed) and Allow any site (any), merges into existing listed hosts, and Not now dismisses cleanly.
  currentWeb = { mode: "listed", hosts: ["existing.example.com"], available: true, today: { searches: 0, pages: 0, blocked: 0 } };
  const webOffOffer: AccessOffer = { kind: "web_off", host: "news.example.org", outside: false };
  let webChanged = 0;
  dismissed = 0;
  savedWeb.length = 0;
  await act(async () => {
    root.render(
      <InlineAccessOffer
        offer={webOffOffer}
        webAccess={webApi}
        onWebChanged={() => { webChanged += 1; }}
        onDismiss={() => { dismissed += 1; }}
        onGranted={() => { granted += 1; }}
      />,
    );
  });
  await flush();
  expect([...host.querySelectorAll("button")].map((b) => b.textContent)).toEqual([
    ACCESS_OFFER_STRINGS.allowHost("news.example.org"),
    ACCESS_OFFER_STRINGS.allowAnySite,
    ACCESS_OFFER_STRINGS.notNow,
  ]);
  const allowOffHostBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === ACCESS_OFFER_STRINGS.allowHost("news.example.org"))!;
  await act(async () => { allowOffHostBtn.click(); });
  await flush();
  expect(savedWeb).toEqual([{ mode: "listed", hosts: ["existing.example.com", "news.example.org"] }]);
  expect(webChanged).toBe(1);

  savedWeb.length = 0;
  const notNowBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === ACCESS_OFFER_STRINGS.notNow)!;
  await act(async () => { notNowBtn.click(); });
  await flush();
  expect(dismissed).toBe(1);
  expect(savedWeb).toHaveLength(0);
});

test("MainChat renders SSE done.offers as one-tap inline cards and sends a single-shot continuation without duplicating the prompt", async () => {
  restore = installDom();
  let currentRead: ReadSettings = {
    serviceDid: DID,
    expiresAt: null,
    grantCid: null,
    areas: { meetings: "off", feed_chats: "off" },
  };
  const meetings: MeetingsAccessApi = {
    readSettings: async () => currentRead,
    signReadGrant: async () => GRANT,
    setReadArea: async (area, enabled) => {
      currentRead = { ...currentRead, expiresAt: Date.now() + 90 * DAY_MS, grantCid: "cid-1", areas: { ...currentRead.areas, [area]: enabled ? "on" : "off" } };
      return currentRead;
    },
    revokeReadGrant: async () => {},
  };
  const sends: { text: string; continuation?: true; emit: (event: MainEvent) => void; end: { resolve: () => void } }[] = [];
  const bots: BotsApi = {
    getBotsStatus: async () => ({ enabled: true }),
    listMainMessages: async () => [],
    sendToMain: (text, emit, _signal, options) => {
      const end = Promise.withResolvers<void>();
      sends.push({ text, continuation: options?.continuation, emit, end });
      return end.promise;
    },
  };

  let currentWeb: WebSettings = { mode: "off", hosts: [], available: true, today: { searches: 0, pages: 0, blocked: 0 } };
  let webLoads = 0;
  const webAccess = {
    getMainWeb: async () => { webLoads += 1; return currentWeb; },
    setMainWeb: async (next: { mode: WebSettings["mode"]; hosts: string[] }) => {
      currentWeb = { ...currentWeb, mode: next.mode, hosts: next.hosts };
      return currentWeb;
    },
  };
  let chat!: ReturnType<typeof useMainChat>;
  function Harness() {
    chat = useMainChat(bots, undefined, undefined, true);
    return (
      <MainChat
        open
        onOpenChange={() => {}}
        state={chat.state}
        onSend={(text) => void chat.send(text)}
        onRetry={chat.retry}
        onRetryHistory={() => {}}
        webAccess={webAccess}
        meetings={meetings}
        onDismissOffer={chat.dismissOffer}
        onAskAgain={chat.askAgain}
      />
    );
  }

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted = root;
  await act(async () => root.render(<Harness />));
  await flush();

  await act(async () => { void chat.send("Check Monday's meeting notes"); });
  await flush();
  await act(async () => {
    sends[0]!.emit({ type: "delta", text: "I don't have access to your meetings yet." });
    sends[0]!.emit({
      type: "done",
      messageId: "m-1",
      offers: [
        { kind: "read_area", area: "meetings", reason: "off", outside: false },
        { kind: "web_off", host: "docs.example.com", outside: false },
      ],
    });
    sends[0]!.end.resolve();
  });
  await flush();

  // Expand Web access inside settings before accepting the inline offer to verify immediate reload while open.
  const webToggleBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === "Web access")!;
  await act(async () => { webToggleBtn.click(); });
  await flush();

  const loadsBeforeWebOffer = webLoads;
  const webOfferCard = document.querySelector('[data-access-offer="web_off"]')!;
  expect(webOfferCard).not.toBeNull();
  const allowWebBtn = [...webOfferCard.querySelectorAll("button")].find((b) => b.textContent === ACCESS_OFFER_STRINGS.allowHost("docs.example.com"))!;
  await act(async () => { allowWebBtn.click(); });
  await flush();

  // Approving an inline web offer keeps WebAccessToggle expanded and reloads WebAccess immediately.
  expect(webLoads).toBeGreaterThanOrEqual(loadsBeforeWebOffer + 2);
  expect(document.querySelector<HTMLTextAreaElement>("[data-bots-main-settings] textarea")?.value).toBe("docs.example.com");
  expect(currentWeb.mode).toBe("listed");
  expect(currentWeb.hosts).toEqual(["docs.example.com"]);
  expect(document.querySelector('[data-access-offer="web_off"]')).toBeNull();
  expect(sends).toHaveLength(2);
  expect(sends[1]!.text).toBe("");
  expect(sends[1]!.continuation).toBe(true);
  expect(document.querySelector('[data-app-line="access_granted"]')?.textContent).toBe(ACCESS_OFFER_STRINGS.continuingLine);
});

test("SecretCallActionCard surfaces even when asks.enabled is false while ask cards stay hidden, sends exact binding, and renders secret-call AppLine", async () => {
  restore = installDom();
  const decisions: { id: string; decision: AskDecision }[] = [];
  const delivered: unknown[] = [];
  let requests: MainRequest[] = [
    {
      id: "ask-1",
      kind: "ask",
      state: "pending",
      askedAt: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      question: "Hidden question",
      outside: false,
      undelivered: false,
    },
    {
      id: "sc-1",
      kind: "action",
      action: "secret_call",
      state: "pending",
      askedAt: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      outside: true,
      targets: [],
      binding: "sha256-exact-binding",
      secretCall: {
        secretName: "linear_key",
        method: "POST",
        host: "api.linear.app",
        path: "/graphql",
        bodyPreview: '{"query":"mutation { issueCreate }"}',
      },
      undelivered: false,
    },
  ];

  const api: AsksApi = {
    getAsks: async () => ({ enabled: false }),
    setAsks: async (s) => s,
    getMainWeb: async () => ({ mode: "off", hosts: [], available: true, today: { searches: 0, pages: 0, blocked: 0 } }),
    listRequests: async () => requests,
    answerRequest: async (id, decision) => {
      decisions.push({ id, decision: decision as AskDecision });
      const current = requests.find((r) => r.id === id) as ActionRequest;
      const updated: ActionRequest = { ...current, state: decision.decision === "approve" ? "sending" : "declined" };
      requests = requests.map((r) => (r.id === id ? updated : r));
      return updated;
    },
  };

  function Harness() {
    const asks = useAsks(api, { open: true, onDecided: (reply) => delivered.push(reply) });
    return (
      <div>
        <AskCards asks={asks} outcomes />
        <AppLine decision="action_approved" live secretCall={{ method: "POST", host: "api.linear.app" }} />
        <AppLine decision="action_declined" live secretCall={{ method: "POST", host: "api.linear.app" }} />
      </div>
    );
  }

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted = root;
  await act(async () => root.render(<Harness />));
  await flush();

  // Only the secret_call card renders; the pending ask card stays hidden while asks.enabled is false.
  expect(host.querySelectorAll("[data-ask-card]")).toHaveLength(0);
  const card = host.querySelector("[data-secret-call-card]")!;
  expect(card).not.toBeNull();
  expect(card.textContent).toContain(ACTION_STRINGS.secretCallTitle("POST", "api.linear.app"));
  expect(card.textContent).toContain("/graphql");
  expect(card.textContent).toContain("linear_key");
  expect(card.textContent).toContain("issueCreate");
  expect(card.querySelector("[data-action-outside]")?.textContent).toBe(ACTION_STRINGS.outside);

  const allowBtn = [...card.querySelectorAll("button")].find((b) => b.textContent === ACTION_STRINGS.secretCallAllowOnce)!;
  await act(async () => { allowBtn.click(); });
  await flush();

  expect(decisions).toEqual([{ id: "sc-1", decision: { decision: "approve", binding: "sha256-exact-binding" } }]);
  expect(host.querySelector('[data-action-outcome="sending"]')?.textContent).toBe(ACTION_STRINGS.secretCallSending);
  expect(host.textContent).toContain(ACTION_STRINGS.secretCallLineAllowed("POST", "api.linear.app"));
  expect(host.textContent).toContain(ACTION_STRINGS.secretCallLineDeclined("POST", "api.linear.app"));
  expect(delivered).toHaveLength(0);
});

test("StandingReadsCard links to #apps-and-access", async () => {
  restore = installDom({});
  new SessionStore("xyz.tinycloud.tinychat:session").setSession("fixture-token", 3600, "0x" + "22".repeat(20));
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    if (String(url).includes("/reads/standing")) {
      return Response.json({
        areas: ["meetings", "feed_chats"],
        active: { originalCid: "bafystandingreadactivegrant", areas: ["meetings", "feed_chats"], validUntil: Date.now() + 90 * DAY_MS },
        pending: null,
        previousOriginalCid: null,
        outcome: null,
      });
    }
    return Response.json({ days: [] });
  });
  try {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    mounted = root;
    const settings: ReadSettings = {
      serviceDid: DID,
      expiresAt: Date.now() + 90 * DAY_MS,
      grantCid: "cid-1",
      standingAvailable: true,
      areas: { meetings: "on", feed_chats: "on" },
    };
    await act(async () => {
      root.render(<StandingReadsCard settings={settings} revoke={async () => {}} />);
    });
    await flush();
    const link = host.querySelector<HTMLAnchorElement>("a[href]");
    expect(link?.getAttribute("href")).toEndWith("/dashboard/settings#apps-and-access");
  } finally {
    fetchSpy.mockRestore();
  }
});
