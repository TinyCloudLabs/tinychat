import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { installDom } from "@/test/dom";
import { MAIN_BOT } from "./BotAvatar";
import { PhoneBotHub } from "./BotNav";
import { botsNavStore } from "./botsNav";

let restore: (() => void) | undefined;
let root: Root | undefined;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  botsNavStore.set(null);
  restore?.();
  restore = undefined;
});

test("PhoneBotHub renders hero TrustBot, filters sibling bots by search, and triggers Connect apps", async () => {
  restore = installDom();
  const selected: string[] = [];
  let appsOpened = 0;

  botsNavStore.set({
    bots: [
      { key: "main", name: "TrustBot", face: MAIN_BOT },
      { key: "feed1111111111111111111111111111", name: "Evening Feed", face: { name: "Evening Feed", shape: "sprout", colour: "orange" } },
      { key: "meet2222222222222222222222222222", name: "Meetings Scout", face: { name: "Meetings Scout", shape: "comet", colour: "teal" } },
    ],
    selected: "main",
    chatShown: true,
    chats: null,
    newBot: { enabled: true, counter: "3 of 4 bots", reason: null, open: () => {} },
  });

  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(
    <PhoneBotHub onSelect={(key) => selected.push(key)} onOpenApps={() => { appsOpened += 1; }} />,
  ));

  expect(host.querySelector('[data-hub-bot="main"]')?.textContent).toContain("TrustBot");
  expect(host.querySelector('[data-hub-bot="feed1111111111111111111111111111"]')?.textContent).toContain("Evening Feed");
  expect(host.querySelector('[data-hub-bot="meet2222222222222222222222222222"]')?.textContent).toContain("Meetings Scout");

  const search = host.querySelector<HTMLInputElement>('input[type="search"]')!;
  await act(async () => {
    search.focus();
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(search, "Meetings");
    search.dispatchEvent(new KeyboardEvent("keyup", { key: "s", bubbles: true }));
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });

  expect(host.querySelector('[data-hub-bot="feed1111111111111111111111111111"]')).toBeNull();
  expect(host.querySelector('[data-hub-bot="meet2222222222222222222222222222"]')).not.toBeNull();

  await act(async () => host.querySelector<HTMLButtonElement>('[data-hub-bot="meet2222222222222222222222222222"]')!.click());
  expect(selected).toEqual(["meet2222222222222222222222222222"]);

  const connectApps = host.querySelector<HTMLButtonElement>('button[aria-label="Connect apps"]')!;
  const dock = connectApps.parentElement!;
  expect(dock.className).toContain("[html[data-pill]_&]:pb-[var(--tc-bottom-chrome)]");
  expect(dock.className).toContain("[html[data-pill]_&]:border-t-0");

  await act(async () => connectApps.click());
  expect(appsOpened).toBe(1);
});
