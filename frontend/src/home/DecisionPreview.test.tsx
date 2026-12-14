import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installDom } from "@/test/dom";
import { DecisionPreview } from "./DecisionPreview";

let restore: (() => void) | undefined;
let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  restore?.();
});

async function preview() {
  restore = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(<DecisionPreview />));
  const click = async (label: string) => {
    const button = [...host.querySelectorAll("button")].find(b => b.textContent?.includes(label));
    if (!button) throw new Error(`Missing button: ${label}`);
    await act(async () => button.click());
  };
  return { host, click };
}

test("a partner call takes Friday and invalidates Scout's draft for that slot", async () => {
  const { host, click } = await preview();
  await click("Draft a Friday invite");
  await click("Plan the earlier flight");
  await click("Move to Friday");
  expect(host.querySelector("blockquote")).toBeNull();
  expect(host.textContent).toContain("Draft a deck request");
  await click("Draft a demo request");
  expect(host.querySelector("blockquote")?.textContent).toContain("Monday at 11 am");
  expect(host.textContent).toContain("All caught up");
  await click("Change plan");
  expect(host.querySelector("blockquote")).toBeNull();
  expect(host.textContent).toContain("2 decisions waiting");
});

test("keeping the flight or writing an update leaves Friday open", async () => {
  const { host, click } = await preview();
  await click("Keep this flight");
  await click("Keep my flight");
  expect(host.textContent).toContain("Draft a Friday invite");
  await click("Change plan");
  await click("Fly earlier");
  await click("Plan the earlier flight");
  await click("Send an update instead");
  await click("Draft a Friday invite");
  expect(host.querySelector("blockquote")?.textContent).toContain("Friday at 10 am");
});
