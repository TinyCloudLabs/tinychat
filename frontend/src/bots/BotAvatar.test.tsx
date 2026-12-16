import { readFileSync } from "node:fs";
import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { installDom } from "@/test/dom";
import { BotAvatar, MAIN_BOT } from "./BotAvatar";
import { colourToCloudTint, shapeToCloudAccessory } from "./botCloudAppearance";
import { BOT_COLOUR_IDS, BOT_SHAPES } from "./botShapes";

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

test("MAIN_BOT defaults to Classic White with the primary badge", async () => {
  const host = await render(<BotAvatar bot={MAIN_BOT} size={48} primary />);
  const cloud = host.querySelector<HTMLElement>("[data-private-cloud-character]")!;
  expect(cloud).not.toBeNull();
  expect(cloud.getAttribute("data-cloud-tint")).toBe("white");
  expect(cloud.getAttribute("data-cloud-accessory")).toBe("none");
  expect(host.querySelector("[data-bot-primary-badge]")).not.toBeNull();
});

test("a missing color uses Classic White and an existing blue TrustBot stays cobalt", async () => {
  const host = await render(<>
    <BotAvatar bot={{ name: MAIN_BOT.name, icon: MAIN_BOT.icon, hue: MAIN_BOT.hue }} />
    <BotAvatar bot={{ key: "main", name: MAIN_BOT.name, shape: "pebble", colour: "blue" }} />
  </>);
  expect([...host.querySelectorAll("[data-cloud-tint]")].map(node => node.getAttribute("data-cloud-tint"))).toEqual(["white", "cobalt"]);
});

test("all 13 BOT_SHAPES and 11 BOT_COLOUR_IDS render Cloud Companions cleanly", async () => {
  for (const shape of BOT_SHAPES) {
    const host = await render(<BotAvatar bot={{ name: shape, shape, colour: "green" }} size={32} />);
    const cloud = host.querySelector<HTMLElement>("[data-private-cloud-character]")!;
    expect(cloud).not.toBeNull();
    expect(cloud.getAttribute("data-cloud-accessory")).toBe(shapeToCloudAccessory(shape));
    expect(cloud.getAttribute("data-cloud-tint")).toBe("emerald");
    await act(async () => root!.unmount());
    root = undefined;
    restore!();
    restore = undefined;
  }

  for (const colour of BOT_COLOUR_IDS) {
    expect(["white", "cobalt", "sky", "emerald", "amber", "rose"]).toContain(colourToCloudTint(colour));
  }
});

test("BotAvatar and botShapes keep working-indicator rules out of source", () => {
  for (const file of ["./BotAvatar.tsx", "./botShapes.tsx"]) {
    const src = readFileSync(new URL(file, import.meta.url), "utf8");
    expect(src).not.toContain("tc-bot-working");
    expect(src).not.toContain("data-motion");
  }
});
