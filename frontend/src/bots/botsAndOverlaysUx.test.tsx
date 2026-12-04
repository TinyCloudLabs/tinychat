import { afterAll, afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { TextMessagePartProvider } from "@assistant-ui/react";
import { SessionStore } from "@tinyboilerplate/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import { initSizeClass } from "@/lib/sizeClass";
import { installDom } from "@/test/dom";

const actualRadixDialog = { ...(await import("@radix-ui/react-dialog")) };
const actualDialog = { ...(await import("@/components/ui/dialog")) };
const actualBottomSheet = { ...(await import("@/components/ui/bottom-sheet")) };
const realBottomSheet = await import("../components/ui/bottom-sheet.tsx?unmocked");
const priorResponsiveSheet = { ...(await import("@/components/ui/responsive-sheet")) };
afterAll(() => {
  mock.module("@radix-ui/react-dialog", () => actualRadixDialog);
  mock.module("@/components/ui/dialog", () => actualDialog);
  mock.module("@/components/ui/bottom-sheet", () => actualBottomSheet);
  mock.module("@/components/ui/responsive-sheet", () => priorResponsiveSheet);
});
mock.module("@radix-ui/react-dialog", () => ({
  ...actualRadixDialog,
  Close: (props: Record<string, unknown> & { children?: ReactNode }) => <button type="button" {...props} />,
}));
mock.module("@/components/ui/dialog", () => ({
  ...actualDialog,
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <>{children}</> : null),
  DialogContent: ({
    className,
    children,
    hideCloseButton: _hide,
    onOpenAutoFocus: _openFocus,
    onCloseAutoFocus,
    onEscapeKeyDown: _esc,
    onPointerDownOutside: _ptr,
    onInteractOutside: _int,
    ...rest
  }: Record<string, unknown> & { className?: string; children?: ReactNode; onCloseAutoFocus?: (event: Event) => void }) => (
    <div role="dialog" className={className} data-has-close-autofocus={typeof onCloseAutoFocus === "function" ? "true" : undefined} {...rest}>
      {children}
    </div>
  ),
  DialogTitle: ({ className, children }: { className?: string; children?: ReactNode }) => <h2 className={className}>{children}</h2>,
  DialogDescription: ({ className, children }: { className?: string; children?: ReactNode }) => <p className={className}>{children}</p>,
}));
mock.module("@/components/ui/bottom-sheet", () => ({
  ...realBottomSheet,
  BottomSheet: ({
    open,
    title,
    bare,
    className,
    children,
    contentProps,
  }: {
    open: boolean;
    title: ReactNode;
    bare?: boolean;
    className?: string;
    children?: ReactNode;
    contentProps?: Record<string, string>;
  }) =>
    open ? (
      <div role="dialog" className={className} {...contentProps}>
        {bare ? <h2 className="sr-only">{title}</h2> : <h2>{title}</h2>}
        {children}
      </div>
    ) : null,
}));
const realResponsiveSheet = await import("../components/ui/responsive-sheet.tsx?unmocked");
mock.module("@/components/ui/responsive-sheet", () => realResponsiveSheet);

const { ImageBudgetScope } = await import("@/components/assistant-ui/image-budget");
const { MarkdownText } = await import("@/components/assistant-ui/markdown-text");
const { ResponsiveSheet } = realResponsiveSheet;
const { LinkSheetHost } = await import("@/feed/FeedLink");
const { MAIN_BOT } = await import("./BotAvatar");
import type { BotChatApi } from "./botChatApi";
import type { BotRoster, BotRosterApi, RosterBot } from "./botRosterApi";
import type { BotsApi, MainEvent } from "./botsApi";
const { botsNavStore } = await import("./botsNav");
const { BotView } = await import("./BotView.tsx?unmocked");
const { ChatSlot } = await import("./ChatSlot");
const { HomeAskBox } = await import("./HomeAskBox");
const { MainChat } = await import("./MainChat");
const { clearMainBotBridge } = await import("./mainBotBridge");
const { disposeMainChats } = await import("./mainChatStore");
const StandingReadsCard = (await import("./StandingReadsCard")).default;
import type { ReadSettings } from "./trustbotReadGrant";
const { createBotChats } = await import("./useBotChat");
import type { MainChatState } from "./useMainChat";

let restore: (() => void) | undefined;
let stopSize: (() => void) | undefined;
const roots = new Set<Root>();

afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
  disposeMainChats();
  clearMainBotBridge();
  botsNavStore.set(null);
  stopSize?.();
  stopSize = undefined;
  restore?.();
  restore = undefined;
});

const flush = async () => {
  await act(async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });
};

describe("Overlays, Bots, Markdown, and Chat UX", () => {
  test("StandingReadsCard names TinyCloud One instead of TinyChat", async () => {
    restore = installDom({});
    new SessionStore("xyz.tinycloud.tinychat:session").setSession("fixture-token", 3600, "0x" + "22".repeat(20));
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
      if (String(input).endsWith("/summary")) return Response.json({ days: [] });
      return Response.json({
        areas: ["meetings"],
        active: null,
        pending: null,
        previousOriginalCid: null,
        outcome: null,
      });
    }) as typeof fetch);
    try {
      const host = document.createElement("div");
      document.body.append(host);
      const root = createRoot(host);
      roots.add(root);
      const settings: ReadSettings = {
        serviceDid: "did:pkh:eip155:1:0x" + "11".repeat(20),
        expiresAt: null,
        grantCid: null,
        areas: { meetings: "on", feed_chats: "off" },
        standingAvailable: true,
      };
      await act(async () => root.render(<StandingReadsCard settings={settings} revoke={async () => {}} />));
      await flush();
      expect(host.textContent).toContain("even with TinyCloud One closed.");
      expect(host.textContent).not.toContain("TinyChat");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("ResponsiveSheet desktop branch forwards className, bare, and height cap; AlertDialogContent stays inset and scrollable", async () => {
    restore = installDom({});
    window.innerWidth = 1280;
    window.innerHeight = 800;
    stopSize = initSizeClass(window);
    const prevDialog = { ...(await import("@/components/ui/dialog")) };
    mock.module("@/components/ui/dialog", () => ({
      ...actualDialog,
      Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <>{children}</> : null),
      DialogContent: ({
        className,
        children,
        hideCloseButton: _hide,
        onOpenAutoFocus: _openFocus,
        onCloseAutoFocus,
        onEscapeKeyDown: _esc,
        onPointerDownOutside: _ptr,
        onInteractOutside: _int,
        ...rest
      }: Record<string, unknown> & { className?: string; children?: ReactNode; onCloseAutoFocus?: (event: Event) => void }) => (
        <div role="dialog" className={className} data-has-close-autofocus={typeof onCloseAutoFocus === "function" ? "true" : undefined} {...rest}>
          {children}
        </div>
      ),
      DialogTitle: ({ className, children }: { className?: string; children?: ReactNode }) => <h2 className={className}>{children}</h2>,
      DialogDescription: ({ className, children }: { className?: string; children?: ReactNode }) => <p className={className}>{children}</p>,
    }));
    try {
      const { ResponsiveSheet: FreshResponsiveSheet } = await import("../components/ui/responsive-sheet.tsx?fresh-sheet");
      const host = document.createElement("div");
      document.body.append(host);
      const root = createRoot(host);
      roots.add(root);
      let closeFocusCalled = false;

      await act(async () => root.render(
        <FreshResponsiveSheet
          open
          onOpenChange={() => {}}
          bare
          className="custom-sheet-width"
          onCloseAutoFocus={() => { closeFocusCalled = true; }}
          title="Custom Sheet"
          contentProps={{ "data-test-sheet": "" }}
        >
          <p>Custom body</p>
        </FreshResponsiveSheet>,
      ));

      const sheet = document.querySelector<HTMLElement>("[data-test-sheet]")!;
      expect(sheet.className).toContain("custom-sheet-width");
      expect(sheet.className).toContain("max-h-[calc(var(--tc-app-height,100dvh)-2rem)]");
      expect(sheet.getAttribute("data-has-close-autofocus")).toBe("true");
      // bare=true keeps title sr-only and omits the built-in Close button
      expect(sheet.querySelector('button[aria-label="Close"]')).toBeNull();
      expect(sheet.querySelector("h2")?.className).toContain("sr-only");
      expect(sheet.textContent).toContain("Custom Sheet");

      const alertSource = readFileSync(new URL("../components/ui/alert-dialog.tsx", import.meta.url), "utf8");
      expect(alertSource).toContain("w-[calc(100%-2rem)]");
      expect(alertSource).toContain("max-h-[calc(var(--tc-app-height,100dvh)-2rem)]");
      expect(alertSource).toContain("overflow-y-auto");
      expect(closeFocusCalled).toBe(false);
    } finally {
      mock.module("@/components/ui/dialog", () => prevDialog);
    }
  });

  test("BotView clears PillTabBar at the composer and wraps mobile BotPanel inside a scrollable sheet body", async () => {
    restore = installDom({});
    window.innerWidth = 390;
    window.innerHeight = 844;
    stopSize = initSizeClass(window);
    const prevSheet = { ...(await import("@/components/ui/responsive-sheet")) };
    mock.module("@/components/ui/responsive-sheet", () => ({
      ...realResponsiveSheet,
      ResponsiveSheetBody: realBottomSheet.BottomSheetBody,
    }));

    const chats = createBotChats(() => ({
      list: async () => [],
      send: async () => {},
    }));
    try {
      const { BotView: FreshBotView } = await import("./BotView.tsx?fresh-bot-view");
      const host = document.createElement("div");
      document.body.append(host);
      const root = createRoot(host);
      roots.add(root);

      await act(async () => root.render(
        <FreshBotView
          bot={{ key: "main", name: "TrustBot", private: true, face: MAIN_BOT }}
          chats={chats}
          acknowledgeNotice={async (n) => n}
        />,
      ));
      await flush();

      const composerWrap = host.querySelector("form")!.parentElement!;
      expect(composerWrap.className).toContain("[html[data-pill]_&]:pb-[var(--tc-bottom-chrome)]");

      await act(async () => host.querySelector<HTMLButtonElement>("h1 button")!.click());
      await flush();
      const sheetPanel = document.querySelector<HTMLElement>("[data-bot-panel-sheet] [data-bot-panel]")!;
      expect(sheetPanel).not.toBeNull();
      const scrollBody = sheetPanel.parentElement!.parentElement!;
      expect(scrollBody.className).toContain("min-h-0");
      expect(scrollBody.className).toContain("flex-1");
      expect(scrollBody.className).toContain("overflow-y-auto");
    } finally {
      chats.dispose();
      mock.module("@/components/ui/responsive-sheet", () => prevSheet);
    }
  });

  test("MainChat preserves scrollTop delta on Show older messages and skips streaming auto-scroll when scrolled up", async () => {
    restore = installDom({});
    window.innerWidth = 1280;
    window.innerHeight = 800;
    stopSize = initSizeClass(window);

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    roots.add(root);

    let scrollHeightVal = 400;
    let clientHeightVal = 300;
    let endScrollCalls = 0;

    const initialState: MainChatState = {
      lines: [{ id: "m-recent", role: "bot", text: "Recent message" }],
      history: "idle",
      turn: null,
    };

    let currentState = initialState;
    const renderChat = async (next: MainChatState, onShowHistory?: () => void) => {
      currentState = next;
      await act(async () => root.render(
        <MainChat
          open
          onOpenChange={() => {}}
          state={currentState}
          onSend={() => {}}
          onRetry={() => {}}
          onRetryHistory={() => {}}
          onShowHistory={onShowHistory}
        />,
      ));
    };

    let requestedOlder = false;
    await renderChat(initialState, () => { requestedOlder = true; });
    const endEl = document.querySelector<HTMLElement>("[data-bots-chat-end]")!;
    const scroller = endEl.parentElement!.parentElement!;
    Object.defineProperty(scroller, "scrollHeight", { get: () => scrollHeightVal, configurable: true });
    Object.defineProperty(scroller, "clientHeight", { get: () => clientHeightVal, configurable: true });
    scroller.scrollTop = 25;
    endEl.scrollIntoView = () => { endScrollCalls++; };

    // 1) Click "Show older messages": prepending older messages preserves reading position via scrollHeight delta
    const showOlderBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Show older messages")!;
    await act(async () => showOlderBtn.click());
    expect(requestedOlder).toBe(true);
    await renderChat({ ...currentState, history: "loading" });
    scrollHeightVal = 925; // +525px of older history prepended
    endScrollCalls = 0;
    await renderChat({
      lines: [
        { id: "m-old-1", role: "user", text: "Old question" },
        { id: "m-old-2", role: "bot", text: "Old answer" },
        { id: "m-recent", role: "bot", text: "Recent message" },
      ],
      history: "loaded",
      turn: null,
    });
    expect(scroller.scrollTop).toBe(550); // 25 + (925 - 400)
    expect(endScrollCalls).toBe(0);

    // 2) Start a turn -> scrolls to bottom; then user scrolls up -> streaming delta does NOT yank scroll to bottom
    await renderChat({
      ...currentState,
      turn: { text: "Hello", reply: "Part 1", state: "working" },
    });
    expect(endScrollCalls).toBeGreaterThan(0);

    // User scrolls far from bottom (scrollHeight=925, clientHeight=300, scrollTop=100 => 525px away > 80px)
    scroller.scrollTop = 100;
    await act(async () => { scroller.dispatchEvent(new Event("scroll")); });
    endScrollCalls = 0;
    await renderChat({
      ...currentState,
      turn: { text: "Hello", reply: "Part 1 and Part 2", state: "working" },
    });
    expect(endScrollCalls).toBe(0);
  });

  test("HomeAskBox keeps typed draft aligned when opening TrustBot chat", async () => {
    restore = installDom({});
    await import("./BotsSurface");
    const ACCOUNT = "did:pkh:eip155:1:0x00000000000000000000000000000000000000b2";
    const mainBot: RosterBot = {
      key: "main", name: "TrustBot", shape: "pebble", colour: "blue",
      environment: "private", state: "active", createdAt: "2026-11-18T00:00:00.000Z",
    };
    const roster: BotRoster = {
      bots: [mainBot], deleted: [], capMode: "flat3",
      limits: { private: { max: 3, used: 1 }, regular: { max: 0, used: 0 } },
      canCreate: { private: true, regular: false },
    };
    const api: BotsApi = {
      getBotsStatus: async () => ({ enabled: true }),
      listMainMessages: async () => [],
      sendToMain: async (_t, _e: (ev: MainEvent) => void) => {},
    };
    const chatApi: BotChatApi = {
      listMessages: async () => [],
      send: async () => {},
      readNotice: async () => null,
      acknowledgeNotice: async (_k, n) => n,
    };
    const rosterApi: BotRosterApi = {
      list: async () => roster,
      create: async () => { throw new Error("unused"); },
      update: async () => { throw new Error("unused"); },
      remove: async () => { throw new Error("unused"); },
    };
    const tcw = { did: ACCOUNT } as unknown as TinyCloudWeb;

    function Shell() {
      const { pathname } = useLocation();
      const onChat = pathname.startsWith("/chat/bot/");
      return (
        <div>
          <div className={onChat ? "" : "hidden"}>
            <ChatSlot account={ACCOUNT} tcw={tcw} active={onChat} api={api} chatApi={chatApi} rosterApi={rosterApi} history={null} classic={<p />} />
          </div>
          {!onChat ? <HomeAskBox api={api} tcw={tcw} /> : null}
        </div>
      );
    }

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    roots.add(root);
    await act(async () => root.render(
      <MemoryRouter initialEntries={["/chat/feed"]}>
        <Shell />
      </MemoryRouter>,
    ));
    await flush();
    await flush();

    const askTextarea = host.querySelector<HTMLTextAreaElement>("[data-bots-ask] textarea")!;
    await act(async () => {
      askTextarea.focus();
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(askTextarea, "Draft from feed");
      askTextarea.dispatchEvent(new KeyboardEvent("keyup", { key: "d", bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Open TrustBot\'s chat"]')!.click());
    await flush();

    const botTextarea = host.querySelector<HTMLTextAreaElement>('[data-bot-view="main"] textarea')!;
    expect(botTextarea.value).toBe("Draft from feed");
  });

  test("MarkdownText opens external links safely and wraps wide tables; Thread and ThreadList keep min-w-0 and focus-visible classes", async () => {
    restore = installDom({});
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    roots.add(root);

    const md = "[Read report](https://example.com/report)\n\n| Col A | Col B |\n| --- | --- |\n| 1 | 2 |";
    await act(async () => root.render(
      <ImageBudgetScope messageId="msg-table">
        <TextMessagePartProvider text={md} isRunning={false}>
          <MarkdownText />
        </TextMessagePartProvider>
        <LinkSheetHost />
      </ImageBudgetScope>,
    ));
    for (let i = 0; i < 10; i++) await act(async () => { await Bun.sleep(15); });

    const link = host.querySelector("a")!;
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toContain("noopener");
    expect(link.getAttribute("rel")).toContain("noreferrer");
    const clickEvent = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    await act(async () => { link.dispatchEvent(clickEvent); });
    expect(clickEvent.defaultPrevented).toBe(true);

    const table = host.querySelector("table")!;
    expect(table.parentElement?.className).toContain("my-2");
    expect(table.parentElement?.className).toContain("w-full");
    expect(table.parentElement?.className).toContain("overflow-x-auto");

    const threadSource = readFileSync(new URL("../chat/Thread.tsx", import.meta.url), "utf8");
    expect(threadSource).toContain("min-w-0 pl-7 text-sm leading-relaxed");
    const threadListSource = readFileSync(new URL("../chat/ThreadList.tsx", import.meta.url), "utf8");
    const deleteIdx = threadListSource.indexOf('tooltip="Delete chat"');
    expect(threadListSource.slice(deleteIdx, deleteIdx + 240)).toContain("focus-visible:opacity-100");
  });
});
