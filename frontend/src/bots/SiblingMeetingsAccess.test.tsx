import { afterEach, expect, spyOn, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DEFAULT_REQUEST_HEADER_NAME, DEFAULT_REQUEST_HEADER_VALUE, SessionStore } from "@tinyboilerplate/client";
import { installDom } from "@/test/dom";
import { initSizeClass } from "@/lib/sizeClass";
import { MAIN_BOT } from "./BotAvatar";
import { BotsChat, type ControllerBot } from "./BotsChat";
import type { BotChatApi } from "./botChatApi";

const address = "0x" + "12".repeat(20);
const owner = `did:pkh:eip155:1:${address}`;
const research: ControllerBot = { key: "ab".repeat(16), name: "Research", environment: "private", state: "active" };
const notes = { ...research, key: "cd".repeat(16), name: "Notes" };
const primary = { ...research, key: "main", name: "Felix" };
const chat: BotChatApi = {
  listMessages: async () => [], send: async () => {}, readNotice: async () => null,
  acknowledgeNotice: async (_key, notice) => notice,
};
const choice = (allowed: boolean, revision: number, effective = allowed ? "on" : "off") =>
  Response.json({ allowed, effective, revision });

let restore: (() => void) | undefined;
let stopSize: (() => void) | undefined;
let root: Root | undefined;
let network: ReturnType<typeof spyOn> | undefined;
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = undefined;
  network?.mockRestore();
  stopSize?.();
  restore?.();
});

async function setup(...responses: (Response | Promise<Response>)[]) {
  restore = installDom({});
  window.innerWidth = 1280;
  stopSize = initSizeClass(window);
  const session = new SessionStore("xyz.tinycloud.tinychat:session");
  session.setSession("fixture", 3600, address);
  const calls: { path: string; init: RequestInit }[] = [];
  network = spyOn(globalThis, "fetch").mockImplementation(async (url, init = {}) => {
    calls.push({ path: new URL(String(url)).pathname, init });
    const next = responses.shift();
    if (!next) throw new Error("unexpected request");
    return next;
  });
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const draw = (bot: ControllerBot = research, active = true, account = owner) => act(async () => root!.render(
    <BotsChat controller={{ status: "ready", roster: { bots: bot.key === "main" ? [primary] : [primary, bot] } }}
      selected={bot.key} faceOf={() => MAIN_BOT} history={null} chatApi={chat} active={active} account={account} />,
  ));
  await draw();
  const panel = () => host.querySelector<HTMLElement>("[data-bot-meetings]")!;
  const access = () => host.querySelector<HTMLButtonElement>('[aria-label="Agent access"]');
  const open = () => act(async () => access()!.click());
  const click = (label: string) => act(async () => [...panel().querySelectorAll("button")].find(b => b.textContent === label)!.click());
  return { host, calls, draw, access, open, panel, click, session };
}

test("the selected private bot checks Meetings on panel open and saves only an explicit, revision-bound choice", async () => {
  const save = Promise.withResolvers<Response>();
  const { host, open, click, calls, panel } = await setup(choice(false, 2), save.promise, choice(false, 4));
  expect(calls).toHaveLength(0);
  expect(host.querySelector('[aria-label="Research settings"]')).not.toBeNull();
  await open();
  expect(host.querySelector("[data-bots-main-settings]")).toBeNull();
  expect(panel().textContent).toContain("Research");
  expect(panel().textContent).toContain("same Meetings permission as Felix");
  expect(panel().textContent).toContain("notes and transcripts");
  expect(panel().textContent).toContain("model that answers you");
  expect(panel().textContent).toContain("No background monitoring");
  expect(panel().textContent).toContain("blocks new reads");
  await click("Allow meetings");
  expect(panel().textContent).toContain("Saving…");
  expect(panel().textContent).not.toContain("Allowed for this bot");
  expect(panel().querySelector("button")).toBeNull();
  await act(async () => save.resolve(choice(true, 3)));
  expect(panel().textContent).toContain("Allowed for this bot");
  await click("Turn off meetings");
  expect(panel().textContent).toContain("Off for this bot");
  expect(calls.map(({ init }) => [init.method, init.body && JSON.parse(String(init.body))])).toEqual([
    ["GET", undefined], ["PUT", { allowed: true, expectedRevision: 2 }], ["PUT", { allowed: false, expectedRevision: 3 }],
  ]);
  for (const { path, init } of calls) {
    expect(path).toBe(`/api/bots/${research.key}/reads/meetings`);
    expect(init.cache).toBe("no-store");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer fixture");
    expect(new Headers(init.headers).get(DEFAULT_REQUEST_HEADER_NAME)).toBe(DEFAULT_REQUEST_HEADER_VALUE);
  }
});

test("a stale write refreshes the selected bot without replaying the old intent", async () => {
  const { calls, open, click, panel } = await setup(choice(false, 0), Response.json({ error: "conflict" }, { status: 409 }), choice(true, 2, "ended"));
  await open();
  await click("Allow meetings");
  expect(calls.map(call => call.init.method)).toEqual(["GET", "PUT", "GET"]);
  expect(panel().textContent).toContain("setting changed elsewhere");
  expect(panel().textContent).toContain("permission has ended");
  expect(panel().textContent).toContain("Access resumes if you renew");
  expect(panel().textContent).toContain("Turn off meetings");
});

test.each([
  ["meetings_off", "Turn on Meetings in Felix"],
  ["meetings_ended", "Renew Meetings in Felix"],
  ["meetings_unavailable", "couldn’t verify"],
])("refused opt-in stays off without enabling the primary permission (%s)", async (error, message) => {
  const { calls, open, click, panel } = await setup(choice(false, 0), Response.json({ error }, { status: 409 }));
  await open();
  await click("Allow meetings");
  expect(panel().textContent).toContain("Still off");
  expect(panel().textContent).toContain(message);
  expect(calls).toHaveLength(2);
  expect(calls.every(call => call.path.includes(research.key))).toBe(true);
});

test("paused or unconfirmed access can still be turned off and a failed save requires a fresh check", async () => {
  const { open, click, panel } = await setup(choice(true, 3, "off"), choice(true, 3, "unavailable"),
    new Response(null, { status: 503 }), choice(false, 4));
  await open();
  expect(panel().textContent).toContain("access is paused");
  await click("Check again");
  expect(panel().textContent).toContain("couldn’t confirm access");
  await click("Turn off meetings");
  expect(panel().querySelector('[role="alert"]')?.textContent).toContain("Couldn’t confirm the change");
  expect(panel().textContent).not.toContain("Off for this bot");
  await click("Check again");
  expect(panel().textContent).toContain("Off for this bot");
});

test("invalid or absent status never offers a write", async () => {
  const { open, click, panel } = await setup(choice(false, -1), new Response(null, { status: 404 }));
  await open();
  expect(panel().textContent).toContain("Couldn’t load");
  expect(panel().textContent).not.toContain("Allow meetings");
  await click("Check again");
  expect(panel().textContent).toContain("unavailable for this bot");
  expect(panel().querySelector("button")).toBeNull();
});

test("switching bots aborts a pending save, and a mismatched session cannot act as the displayed owner", async () => {
  const save = Promise.withResolvers<Response>();
  const { open, click, draw, panel, calls, session } = await setup(choice(false, 0), save.promise, choice(false, 0));
  await open();
  await click("Allow meetings");
  await draw(notes);
  expect(calls[1]!.init.signal?.aborted).toBe(true);
  expect(calls[2]!.path).toBe(`/api/bots/${notes.key}/reads/meetings`);
  await act(async () => save.resolve(choice(true, 1)));
  expect(panel().textContent).toContain("Off for this bot");
  session.setSession("other", 3600, "0x" + "34".repeat(20));
  await click("Allow meetings");
  expect(calls).toHaveLength(3);
  expect(panel().textContent).toContain("Couldn’t confirm");
});

test("Main, regular, inactive, invalid or hidden bots never get a sibling access control", async () => {
  const { draw, access, calls } = await setup();
  await draw(research, false);
  expect(access()).toBeNull();
  for (const bot of [primary, { ...research, environment: "regular" }, { ...research, state: "suspended" },
    { ...research, state: "deleting" }, { ...research, key: "../main" }] as const) {
    await draw(bot);
    expect(access()).toBeNull();
  }
  expect(calls).toHaveLength(0);
});
