// Regression tests for TrustBot working ring scoping: while a bot turn is running,
// the animated working mark ([data-bot-working]) appears only inside the active
// working message row ([data-bot-working-row]) and never on nav, pill, sheet title,
// panel, or AskBox avatars.
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

import { initSizeClass } from "@/lib/sizeClass";
import { installDom } from "@/test/dom";
import { AskBox } from "./AskBox";
import { MAIN_BOT } from "./BotAvatar";
import { PhoneBotStrip, RailBotAvatars, SidebarBotRows } from "./BotNav";
import { botsNavStore } from "./botsNav";
import type { MainEvent } from "./botsApi";
import { createBotChats } from "./useBotChat";
import type { MainChatState } from "./useMainChat";

const actualSheet = { ...(await import("../components/ui/responsive-sheet")) };
afterAll(() => {
  mock.module("../components/ui/responsive-sheet", () => actualSheet);
});
mock.module("../components/ui/responsive-sheet", () => ({
  ...actualSheet,
  ResponsiveSheet: (props: { open: boolean; title: ReactNode; children?: ReactNode; footer?: ReactNode; contentProps?: Record<string, string> }) =>
    props.open ? <div role="dialog" {...props.contentProps}><h2>{props.title}</h2>{props.children}<div>{props.footer}</div></div> : null,
  ResponsiveSheetBody: (props: { children?: ReactNode }) => <div>{props.children}</div>,
}));

const { BotView } = await import("./BotView");
const { MainChat } = await import("./MainChat");

let restore: (() => void) | undefined;
let stopSize: (() => void) | undefined;
let mounted: Root | undefined;

afterEach(() => {
  if (mounted) act(() => mounted!.unmount());
  mounted = undefined;
  botsNavStore.set(null);
  stopSize?.();
  stopSize = undefined;
  restore?.();
  restore = undefined;
});

const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

async function render(node: ReactNode, options: { width?: number } = {}) {
  restore = installDom();
  if (options.width) {
    window.innerWidth = options.width;
    window.innerHeight = 900;
    stopSize = initSizeClass(window);
  }
  const host = document.createElement("div");
  document.body.append(host);
  mounted = createRoot(host);
  await act(async () => mounted!.render(node));
  await flush();
  return host;
}

async function typeInto(field: HTMLTextAreaElement, value: string) {
  await act(async () => {
    field.focus();
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new KeyboardEvent("keyup", { key: "a", bubbles: true }));
  });
}

test("while TrustBot is working, [data-bot-working] renders only inside [data-bot-working-row] and not in nav, pill, or panel", async () => {
  const turns: { key: string; emit: (event: MainEvent) => void; finish: () => void }[] = [];
  const chats = createBotChats((key) => ({
    list: async () => [],
    send: (_text, onEvent) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      turns.push({ key, emit: onEvent, finish: resolve });
      return promise;
    },
  }));
  const researchKey = "0123456789abcdef0123456789abcdef";
  const mainFace = { key: "main", name: "TrustBot", shape: "comet", colour: "purple" } as const;
  const researchFace = { key: researchKey, name: "Research", shape: "sprout", colour: "green" } as const;

  botsNavStore.set({
    bots: [
      { key: "main", name: "TrustBot", face: mainFace },
      { key: researchKey, name: "Research", face: researchFace },
    ],
    selected: "main",
    chatShown: true,
    chats,
    newBot: { enabled: true, counter: "2 of 3 bots", reason: null, open: () => {} },
  });

  const host = await render(
    <MemoryRouter>
      <SidebarBotRows />
      <RailBotAvatars />
      <PhoneBotStrip />
      <BotView
        bot={{ key: "main", name: "TrustBot", private: true, face: mainFace }}
        chats={chats}
        acknowledgeNotice={async (notice) => notice}
      />
    </MemoryRouter>,
    { width: 1280 },
  );

  // Open the side panel before starting the turn.
  await act(async () => host.querySelector<HTMLButtonElement>("h1 button")!.click());
  await flush();
  expect(host.querySelector("[data-bot-panel]")).not.toBeNull();
  expect(host.querySelector("[data-bot-environment]")!.textContent).toBe("TinyCloud TEE · asleep");

  // Start a turn on main and emit a working command step.
  await act(async () => { void chats.send("main", "Run diagnostics"); });
  await flush();
  await act(async () => {
    turns[0]!.emit({ type: "status", state: "working" });
    turns[0]!.emit({ type: "step", step: "commands" });
  });
  await flush();

  // Only the active working message row carries [data-bot-working].
  const workingRow = host.querySelector("[data-bot-working-row]");
  expect(workingRow).not.toBeNull();
  expect(workingRow!.querySelector('[role="status"]')?.textContent).toBe("Running a command…");

  const allWorkingMarks = host.querySelectorAll("[data-bot-working]");
  expect(allWorkingMarks).toHaveLength(1);
  expect(workingRow!.contains(allWorkingMarks[0]!)).toBe(true);

  // Sidebar, rail, phone strip, top pill, and panel avatars have no working ring.
  expect(host.querySelector('[data-bot-rows="sidebar"] [data-bot-working]')).toBeNull();
  expect(host.querySelector('[data-bot-rows="rail"] [data-bot-working]')).toBeNull();
  expect(host.querySelector('[data-bot-rows="phone"] [data-bot-working]')).toBeNull();
  expect(host.querySelector("h1 [data-bot-working]")).toBeNull();
  expect(host.querySelector("[data-bot-panel] [data-bot-working]")).toBeNull();

  // Panel text status still reflects awake state.
  expect(host.querySelector("[data-bot-environment]")!.textContent).toBe("TinyCloud TEE · awake");

  // Background bot finishing a reply still marks the nav avatar with the unseen dot, without any working ring.
  await act(async () => { void chats.send(researchKey, "Check notes"); });
  await flush();
  expect(host.querySelectorAll("[data-bot-working]")).toHaveLength(1);
  await act(async () => {
    turns[1]!.emit({ type: "delta", text: "Done." });
    turns[1]!.emit({ type: "done", messageId: "r-1" });
    turns[1]!.finish();
  });
  await flush();
  expect(host.querySelectorAll('[data-bot-rows="sidebar"] [data-bot-unseen="true"]')).toHaveLength(1);
  expect(host.querySelectorAll('[data-bot-rows="rail"] [data-bot-unseen="true"]')).toHaveLength(1);
  expect(host.querySelectorAll('[data-bot-rows="phone"] [data-bot-unseen="true"]')).toHaveLength(1);

  await act(async () => {
    turns[0]!.emit({ type: "done", messageId: "m-1" });
    turns[0]!.finish();
  });
  chats.dispose();
});

test("MainChat sheet keeps [data-bot-working] inside [data-bot-working-row] and off the sheet title avatar", async () => {
  const workingState: MainChatState = {
    lines: [],
    history: "loaded",
    turn: { text: "Run checks", reply: "", state: "working", step: { step: "commands" } },
  };
  const host = await render(
    <MainChat
      open
      onOpenChange={() => {}}
      state={workingState}
      onSend={() => {}}
      onRetry={() => {}}
      onRetryHistory={() => {}}
      face={{ key: "main", name: MAIN_BOT.name, shape: "comet", colour: "purple" }}
    />,
  );

  const workingRow = host.querySelector("[data-bot-working-row]");
  expect(workingRow).not.toBeNull();
  const allWorkingMarks = host.querySelectorAll("[data-bot-working]");
  expect(allWorkingMarks).toHaveLength(1);
  expect(workingRow!.contains(allWorkingMarks[0]!)).toBe(true);
  expect(host.querySelector("h2 [data-bot-working]")).toBeNull();
});

test("AskBox shows no working ring on TrustBot's chip while keeping send disabled during a working turn", async () => {
  const sent: string[] = [];
  const host = await render(<AskBox working onSend={(text) => sent.push(text)} onOpenMain={() => {}} />);

  expect(host.querySelector("[data-bots-ask] [data-bot-working]")).toBeNull();
  const field = host.querySelector("textarea")!;
  await typeInto(field, "Hello TrustBot");
  const submit = host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  expect(submit.disabled).toBe(true);
  await act(async () => submit.click());
  expect(sent).toEqual([]);

  // Once working finishes, the same draft can be sent and still has no working ring.
  await act(async () => mounted!.render(<AskBox working={false} onSend={(text) => sent.push(text)} onOpenMain={() => {}} />));
  expect(host.querySelector("[data-bots-ask] [data-bot-working]")).toBeNull();
  expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(false);
  await act(async () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
  expect(sent).toEqual(["Hello TrustBot"]);
});
