import { readFileSync } from "node:fs";
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { installDom } from "@/test/dom";
import { BotAvatar, MAIN_BOT } from "./BotAvatar";
import { BOT_COLOUR_HEX, BOT_COLOUR_IDS, BOT_SHAPES, BOT_SHAPE_WINKFOLD, BotShape } from "./botShapes";

let restore: (() => void) | undefined;
let root: Root | undefined;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  restore?.();
  restore = undefined;
});

async function render(node: React.ReactNode) {
  restore = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(node));
  return host;
}

test("MAIN_BOT renders Winkfold bright-eyed character in TrustBot blue", async () => {
  const host = await render(<BotAvatar bot={MAIN_BOT} size={48} primary />);
  const svg = host.querySelector(`[data-wf-id="${BOT_SHAPE_WINKFOLD.pebble}"]`);
  expect(svg).not.toBeNull();
  expect(host.innerHTML).toContain(BOT_COLOUR_HEX.blue);
  expect(host.querySelector("[data-bot-primary-badge]")).not.toBeNull();
});

test("all 13 BOT_SHAPES map to unique Winkfold block characters and recolor cleanly", async () => {
  const uniqueIds = new Set(Object.values(BOT_SHAPE_WINKFOLD));
  expect(uniqueIds.size).toBe(BOT_SHAPES.length);

  for (const shape of BOT_SHAPES) {
    const host = await render(<BotShape shape={shape} colour="purple" size={32} />);
    expect(host.querySelector(`[data-wf-id="${BOT_SHAPE_WINKFOLD[shape]}"]`)).not.toBeNull();
    expect(host.innerHTML).toContain(BOT_COLOUR_HEX.purple);
    await act(async () => root!.unmount());
    root = undefined;
    restore!();
    restore = undefined;
  }

  for (const colour of BOT_COLOUR_IDS) {
    expect(BOT_COLOUR_HEX[colour]).toMatch(/^#[0-9A-F]{6}$/i);
  }
});

test("BotAvatar and botShapes keep working-indicator rules out of source", () => {
  for (const file of ["./BotAvatar.tsx", "./botShapes.tsx"]) {
    const src = readFileSync(new URL(file, import.meta.url), "utf8");
    expect(src).not.toContain("tc-bot-working");
    expect(src).not.toContain("data-motion");
  }
});
