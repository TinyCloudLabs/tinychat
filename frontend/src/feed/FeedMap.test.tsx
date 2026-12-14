import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installDom } from "@/test/dom";
import { FeedMap } from "./FeedMap";
import type { StreamSection } from "./feedStream";

/**
 * The Feed map on a narrow phone: no column shrinks below its own label and count, so "Needs you 12" never runs into
 * "Updates 24", and the highlight sits on the selected button's real box rather than on fixed percentages.
 */
let restore: (() => void) | undefined;
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  restore?.();
  restore = undefined;
});

/** happy-dom has no layout, so the test lays the buttons out: wider than their weights, as a 320 px phone does. */
const boxes: Record<StreamSection, { left: number; width: number }> = {
  needs: { left: 3, width: 81 }, updates: { left: 84, width: 68 }, history: { left: 152, width: 43 },
};
function layOut(host: HTMLElement) {
  for (const button of host.querySelectorAll<HTMLElement>("button[data-feed-map-section]")) {
    const box = boxes[button.dataset.feedMapSection as StreamSection];
    Object.defineProperty(button, "offsetLeft", { configurable: true, get: () => box.left });
    Object.defineProperty(button, "offsetWidth", { configurable: true, get: () => box.width });
  }
}

function render(host: HTMLElement, value: StreamSection) {
  const present = { needs: true, updates: true, history: true };
  act(() => root!.render(<FeedMap value={value} needs={12} updates={24} present={present} onSelect={() => {}} />));
}

const indicator = (host: HTMLElement) => host.querySelector<HTMLElement>("nav span[aria-hidden]")!;

test("each column keeps room for its label and count, and leans 42 / 34 / 24 with the room left over", () => {
  restore = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  render(host, "needs");
  const buttons = [...host.querySelectorAll<HTMLButtonElement>("nav button")];
  expect(buttons.map((node) => node.textContent)).toEqual(["Needs you12", "Updates24", "History"]);
  expect(buttons.map((node) => node.style.flex)).toEqual(["42 1 0px", "34 1 0px", "24 1 0px"]);
  for (const node of buttons) {
    expect(node.className).toContain("whitespace-nowrap");
    expect(node.className).not.toContain("min-w-0");
  }
});

test("the highlight follows the selected button's measured box", () => {
  restore = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  render(host, "needs");
  layOut(host);
  render(host, "updates");
  expect(indicator(host).style.left).toBe("84px");
  expect(indicator(host).style.width).toBe("68px");
  render(host, "history");
  expect(indicator(host).style.left).toBe("152px");
  expect(indicator(host).style.width).toBe("43px");
});
