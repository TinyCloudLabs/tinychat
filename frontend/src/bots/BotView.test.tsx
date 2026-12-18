import { expect, mock, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";

import { installDom } from "@/test/dom";
import { MAIN_BOT } from "./BotAvatar";
import { BotView } from "./BotView";
import type { MainEvent } from "./botsApi";
import { createBotChats } from "./useBotChat";

test("keyboard and reply changes follow the transcript end without panning the page or displacing a reader", async () => {
  const restore = installDom();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
  const observed = new Map<Element, () => void>();
  class TestResizeObserver {
    constructor(private callback: () => void) {}
    observe(target: Element) { observed.set(target, this.callback); }
    disconnect() {
      for (const [target, callback] of observed) if (callback === this.callback) observed.delete(target);
    }
  }
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: TestResizeObserver });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const response = Promise.withResolvers<void>();
  let emit!: (event: MainEvent) => void;
  const chats = createBotChats(() => ({
    list: async () => [{ id: "history", role: "bot", text: "Earlier message", at: "2026-11-18T23:00:00.000Z" }],
    send: (_text, onEvent) => { emit = onEvent; return response.promise; },
  }));
  const render = (active: boolean) => act(async () => root.render(
    <BotView active={active} bot={{ key: "main", name: "Felix", private: true, face: MAIN_BOT }}
      chats={chats} acknowledgeNotice={async (notice) => notice} />,
  ));
  try {
    await render(true);
    const end = host.querySelector<HTMLElement>("[data-bots-chat-end]")!;
    const transcript = end.parentElement!.parentElement!;
    end.scrollIntoView = mock(() => {});
    let height = 600;
    let content = 1200;
    Object.defineProperties(transcript, {
      clientHeight: { get: () => height },
      scrollHeight: { get: () => content },
    });
    const resize = (next: number) => {
      height = next;
      observed.get(transcript)!();
    };
    const scroll = (top: number) => {
      transcript.scrollTop = top;
      transcript.dispatchEvent(new Event("scroll"));
    };
    scroll(584); // Last message visible, 16px of bottom padding below the fold.
    resize(260);
    expect(transcript.scrollTop).toBe(940);
    await act(async () => { void chats.send("main", "Continue"); });
    content = 1320;
    act(() => emit({ type: "delta", text: "First" }));
    expect(transcript.scrollTop).toBe(1060);

    scroll(215);
    resize(600);
    resize(260);
    content = 1440;
    act(() => emit({ type: "delta", text: " and second" }));
    expect(transcript.scrollTop).toBe(215);
    scroll(1180);
    resize(600);
    expect(transcript.scrollTop).toBe(840);
    expect(end.scrollIntoView).not.toHaveBeenCalled();
    await render(false);
    expect(observed.has(transcript)).toBe(false);
  } finally {
    act(() => root.unmount());
    chats.dispose();
    response.resolve();
    if (previous) Object.defineProperty(globalThis, "ResizeObserver", previous);
    else Reflect.deleteProperty(globalThis, "ResizeObserver");
    restore();
  }
});
