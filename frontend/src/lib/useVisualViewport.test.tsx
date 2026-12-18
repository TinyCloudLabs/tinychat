import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installDom } from "../test/dom";
import { useVisualViewportFit } from "./useVisualViewport";
import { useKeyboardOpen } from "../shell/useKeyboardOpen";

let restore: (() => void) | undefined;
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  restore?.();
  restore = undefined;
});

function Chat() {
  useVisualViewportFit();
  useKeyboardOpen("compact");
  return <div className="tc-app-viewport"><textarea data-chat-composer="" /></div>;
}

function mount() {
  restore = installDom();
  let scrollY = 0;
  let height = 750;
  const viewport = Object.assign(new window.EventTarget(), { height, offsetTop: 0, scale: 1 });
  Object.defineProperties(window, {
    innerHeight: { get: () => height },
    scrollY: { get: () => scrollY },
    visualViewport: { value: viewport },
    matchMedia: { value: () => ({ matches: true }) },
  });
  const html = document.documentElement;
  const app = document.createElement("div");
  document.body.append(app);
  root = createRoot(app);
  act(() => root!.render(<Chat />));
  const input = app.querySelector("textarea")!;
  input.focus();
  return {
    html, input, viewport,
    resize(next: number, layout = height) {
      height = layout;
      viewport.height = next;
      viewport.dispatchEvent(new Event("resize"));
    },
    pan(offset: number) {
      viewport.offsetTop = offset;
      viewport.dispatchEvent(new Event("scroll"));
    },
    scroll(y: number) {
      scrollY = y;
      window.dispatchEvent(new Event("scroll"));
    },
    top: () => html.style.getPropertyValue("--tc-app-top"),
    height: () => html.style.getPropertyValue("--tc-app-height"),
  };
}

const paint = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

test("on keyboard open, add the visual pan and the window scroll exactly once, in either order", async () => {
  const ui = mount();
  ui.resize(370);
  await paint();
  expect(ui.html.dataset.keyboard).toBe("open");
  expect(ui.height()).toBe("370px");
  expect(ui.top()).toBe("");
  ui.pan(300);
  await paint();
  expect(ui.top()).toBe("300px");
  ui.scroll(42);
  await paint();
  expect(ui.top()).toBe("342px");
  ui.input.blur();
  ui.resize(750);
  await paint();
  expect(ui.html.dataset.keyboard).toBeUndefined();
  expect(ui.top()).toBe("");
  ui.input.focus();
  ui.scroll(0);
  ui.pan(367);
  await paint();
  expect(ui.top()).toBe("");
  ui.resize(370);
  await paint();
  expect(ui.top()).toBe("367px");
});

test("clamp elastic overscroll, ignore zoom and avoid a second shift when the window itself shrinks", async () => {
  const ui = mount();
  ui.resize(370);
  ui.pan(400);
  await paint();
  expect(ui.top()).toBe("380px");
  ui.viewport.scale = 1.5;
  ui.pan(120);
  await paint();
  expect(ui.top()).toBe("");
  ui.viewport.scale = 1;
  ui.resize(370, 370);
  await paint();
  expect(ui.height()).toBe("370px");
  expect(ui.top()).toBe("");
  ui.resize(370, 750);
  ui.pan(-18);
  await paint();
  expect(ui.top()).toBe("");
  ui.pan(250);
  act(() => root!.unmount());
  root = undefined;
  ui.pan(100);
  ui.scroll(45);
  await paint();
  expect(ui.top()).toBe("");
  expect(ui.height()).toBe("");
});
