import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { installDom } from "@/test/dom";
import { historyBodyState, useHistoryBodyState, type HistoryView } from "./historySkeleton";

// TC-2766 item 1.6: a saved chat with no copy on this device must not show the loading skeleton forever.

let restore: (() => void) | undefined;
let root: Root | undefined;
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = undefined;
  restore?.();
  restore = undefined;
});

test("historyBodyState: new chats never skeleton, loading always does, an empty saved chat waits until settled", () => {
  expect(historyBodyState({ status: "new", isLoading: true, isEmpty: true }, false)).toBe("messages");
  expect(historyBodyState({ status: "regular", isLoading: true, isEmpty: true }, true)).toBe("skeleton");
  expect(historyBodyState({ status: "regular", isLoading: false, isEmpty: true }, false)).toBe("skeleton");
  expect(historyBodyState({ status: "regular", isLoading: false, isEmpty: true }, true)).toBe("missing");
  expect(historyBodyState({ status: "regular", isLoading: false, isEmpty: false }, true)).toBe("messages");
});

let seen: string[] = [];
function Probe({ id, view, gap }: { id: string; view: HistoryView; gap: number }) {
  seen.push(useHistoryBodyState(id, view, gap));
  return null;
}

async function mount(id: string, view: HistoryView, gap: number) {
  await act(async () => root!.render(<Probe id={id} view={view} gap={gap} />));
}

test("a saved chat whose load never starts stops the skeleton after the gap", async () => {
  restore = installDom();
  root = createRoot(document.createElement("div"));
  seen = [];
  await mount("t1", { status: "regular", isLoading: false, isEmpty: true }, 30);
  expect(seen.at(-1)).toBe("skeleton");
  await act(async () => { await Bun.sleep(60); });
  expect(seen.at(-1)).toBe("missing");
});

test("a load that ran and came back empty says so quickly; switching chats resets to the skeleton", async () => {
  restore = installDom();
  root = createRoot(document.createElement("div"));
  seen = [];
  await mount("t1", { status: "regular", isLoading: true, isEmpty: true }, 10_000);
  expect(seen.at(-1)).toBe("skeleton");
  await mount("t1", { status: "regular", isLoading: false, isEmpty: true }, 10_000);
  await act(async () => { await Bun.sleep(400); });
  expect(seen.at(-1)).toBe("missing");
  await mount("t2", { status: "regular", isLoading: false, isEmpty: true }, 10_000);
  expect(seen.at(-1)).toBe("skeleton");
});

test("messages arriving inside the gap never show the notice", async () => {
  restore = installDom();
  root = createRoot(document.createElement("div"));
  seen = [];
  await mount("t1", { status: "regular", isLoading: false, isEmpty: true }, 30);
  await mount("t1", { status: "regular", isLoading: false, isEmpty: false }, 30);
  await act(async () => { await Bun.sleep(60); });
  expect(seen).not.toContain("missing");
  expect(seen.at(-1)).toBe("messages");
});
