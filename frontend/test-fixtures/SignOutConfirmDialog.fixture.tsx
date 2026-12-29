import { afterEach, expect, jest, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installDom } from "@/test/dom";
import type { SignOutConfirmDialogProps } from "@/chat/SignOutConfirmDialog";

// Import after installing a DOM so Radix can mount the real portal.
const importDom = installDom();
const { SignOutConfirmDialog } = await import("@/chat/SignOutConfirmDialog");
importDom();
let root: Root | undefined;
let restore: (() => void) | undefined;
const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>("button")]
  .find((entry) => entry.textContent?.trim() === text);
const inventory = { feedAnswers: 0, postDrafts: 0, heldTranscripts: 0, voiceRecordings: 0, total: 0 };
async function render(overrides: Partial<SignOutConfirmDialogProps>) {
  restore = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const calls: string[] = [];
  await act(async () => root?.render(<SignOutConfirmDialog open online sending={false} platform="web"
    inventory={inventory} sendStatus={null} onSendFirst={() => calls.push("save")} onRetry={() => calls.push("retry")}
    onConfirmSignOut={(choice) => calls.push(choice)} onCancel={() => calls.push("cancel")} {...overrides} />));
  return calls;
}
afterEach(async () => {
  jest.useFakeTimers();
  try { await act(async () => { root?.unmount(); jest.runOnlyPendingTimers(); }); }
  finally { jest.useRealTimers(); restore?.(); root = undefined; restore = undefined; }
});

test("retaining the browser copy is the safe action; deleting it takes opening More", async () => {
  const calls = await render({ inventory: { ...inventory, voiceRecordings: 2, total: 2 } });
  expect(button("Delete recordings and sign out")).toBeUndefined();
  await act(async () => button("Keep and sign out")?.click());
  expect(calls).toEqual(["keep"]);
  await act(async () => button("More")?.click());
  expect(button("Delete recordings and sign out")?.closest("[hidden]")).toBeNull();
  await act(async () => button("Delete recordings and sign out")?.click());
  expect(calls).toEqual(["keep", "delete-recordings"]);
});

test("mixed work keeps recordings and deletes recordings only on their own choices", async () => {
  const calls = await render({ inventory: { ...inventory, heldTranscripts: 1, voiceRecordings: 2, total: 3 } });
  await act(async () => button("Keep recordings and sign out")!.click());
  await act(async () => button("More")!.click());
  await act(async () => button("Delete recordings and sign out")!.click());
  expect(calls).toEqual(["keep", "delete-recordings"]);
});

test("partial work can be saved but cannot trigger sign-out", async () => {
  const calls = await render({ inventory: { ...inventory, heldTranscripts: 1, total: 1, indeterminate: true } });
  await act(async () => button("Save first")?.click());
  expect(calls).toEqual(["save"]);
});

test("a confirmation that changes during saving has no active controls", async () => {
  const calls = await render({ sendStatus: "saved", sending: true });
  const buttons = [...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button")];
  expect(buttons.length).toBeGreaterThan(1);
  for (const control of buttons) {
    expect(control.disabled).toBe(true);
    await act(async () => control.click());
  }
  expect(calls).toEqual([]);
});

test("an incomplete final recording read offers only retry or close", async () => {
  const calls = await render({ inventory: null, error: "Couldn't check your recordings, so you're still signed in." });
  expect(button("Sign out anyway")).toBeUndefined();
  await act(async () => button("Try again")?.click());
  expect(calls).toEqual(["retry"]);
});
