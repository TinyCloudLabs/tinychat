import { afterEach, expect, mock, test } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

import { installDom } from "@/test/dom";
import { SYNCING_CONVERSATIONS_COPY } from "@/components/SyncingConversationsIndicator";

const actualSheet = await import("../components/ui/responsive-sheet");
mock.module("../components/ui/responsive-sheet", () => ({
  ...actualSheet,
  ResponsiveSheet: (props: { open: boolean; title: ReactNode; children?: ReactNode; footer?: ReactNode }) =>
    props.open ? <div role="dialog"><h2>{props.title}</h2>{props.children}<div>{props.footer}</div></div> : null,
}));
const { MainChat } = await import("./MainChat");

let restore: (() => void) | undefined;
let mounted: Root | undefined;
afterEach(() => {
  if (mounted) act(() => mounted!.unmount());
  mounted = undefined;
  restore?.();
  restore = undefined;
});

test("MainChat shows bottom pill when refreshing with lines and top text only when empty", async () => {
  restore = installDom();
  const host = document.body.appendChild(document.createElement("div"));
  mounted = createRoot(host);
  const noop = mock(() => {});
  await act(async () => mounted!.render(
    <MainChat
      open
      onOpenChange={noop}
      state={{ lines: [], history: "loading", turn: null }}
      onSend={noop}
      onRetry={noop}
      onRetryHistory={noop}
    />,
  ));
  expect(document.body.querySelector('[data-testid="chat-syncing-indicator"]')).toBeNull();
  expect(document.body.textContent).toContain("Loading older messages…");

  await act(async () => mounted!.render(
    <MainChat
      open
      onOpenChange={noop}
      state={{ lines: [{ id: "1", role: "bot", text: "Hi" }], history: "loading", turn: null }}
      onSend={noop}
      onRetry={noop}
      onRetryHistory={noop}
    />,
  ));
  expect(document.body.querySelector('[data-testid="chat-syncing-indicator"]')?.textContent).toBe(SYNCING_CONVERSATIONS_COPY);
  expect(document.body.textContent).not.toContain("Loading older messages…");
});
