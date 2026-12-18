import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { installDom } from "@/test/dom";
import { MAIN_BOT } from "./BotAvatar";
import { historyAccessFor } from "./botHistoryAccess";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import type { BotChatApi } from "./botChatApi";
import { BotsChat, type BotHistoryAccess, type BotsController, type ControllerBot } from "./BotsChat";

let restore: (() => void) | undefined;
let mounted: Root | undefined;
afterEach(() => {
  if (mounted) act(() => mounted!.unmount());
  mounted = undefined;
  restore?.();
  restore = undefined;
});

const RESEARCH = "0123456789abcdef0123456789abcdef";
const bot = (key: string, name: string): ControllerBot => ({ key, name, environment: "private", state: "active" });
const roster: BotsController = { status: "ready", roster: { bots: [bot("main", "Main"), bot(RESEARCH, "Research")] } };
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

/** Every call the history layer and the chat API receive, by name and bot. */
function recorders() {
  const calls: string[] = [];
  const api: BotChatApi = {
    listMessages: async () => [],
    send: async () => {},
    readNotice: async (key) => { calls.push(`notice:${key}`); return null; },
    acknowledgeNotice: async (_key, notice) => notice,
  };
  const history: BotHistoryAccess = {
    enabled: async () => true,
    authorize: async () => { calls.push("authorize"); },
    grant: async (key) => { calls.push(`grant:${key}`); },
    saves: (key) => key === "main",
    read: async (key) => { calls.push(`read:${key}`); return []; },
  };
  return { api, history, calls };
}

async function show(selected: string, api: BotChatApi, history: BotHistoryAccess, controller: BotsController = roster) {
  restore = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  mounted = createRoot(host);
  await act(async () => mounted!.render(
    <BotsChat controller={controller} selected={selected} faceOf={(b) => ({ ...MAIN_BOT, name: b.name })} history={history} active chatApi={api} />,
  ));
  await flush();
}

test("a bot that saves no history is never authorised, granted, read or asked for a notice", async () => {
  const { api, history, calls } = recorders();
  await show(RESEARCH, api, history);
  expect(calls).toEqual([]);
});

test("Main still gets its approval, grant, history and notice", async () => {
  const { api, history, calls } = recorders();
  await show("main", api, history);
  expect(calls).toContain("authorize");
  expect(calls).toContain("grant:main");
  expect(calls).toContain("read:main");
  expect(calls).toContain("notice:main");
  expect(calls.filter((call) => call.endsWith(RESEARCH))).toEqual([]);
});

const optedIn: ControllerBot = { ...bot(RESEARCH, "Research"), archiveHistory: true };
const enrolled: BotsController = { status: "ready", roster: { bots: [bot("main", "Main"), optedIn] } };

test("only the chosen, active private bot gets its own archive", async () => {
  const access = historyAccessFor({} as TinyCloudWeb);
  expect(access.saves!("main")).toBe(true);
  expect(access.saves!(RESEARCH, optedIn)).toBe(true);
  for (const other of [
    undefined, bot(RESEARCH, "Unchanged"), { ...optedIn, key: "f".repeat(32) },
    { ...optedIn, state: "deleting" }, { ...optedIn, state: "suspended" }, { ...optedIn, environment: "regular" },
  ] as const) {
    expect(access.saves!(RESEARCH, other)).toBe(false);
    await expect(access.grant(RESEARCH, other)).rejects.toThrow("history_not_enabled");
    await expect(access.read(RESEARCH, undefined, undefined, other)).rejects.toThrow("history_not_enabled");
  }
  expect(access.saves!("../invalid", { ...optedIn, key: "../invalid" })).toBe(false);
});

test("notice polling never sends an additional bot's grant ahead of foreground approval", async () => {
  const { api, history, calls } = recorders();
  const approval = Promise.withResolvers<void>();
  history.saves = historyAccessFor({} as TinyCloudWeb).saves;
  history.authorize = async () => { calls.push("authorize"); await approval.promise; };
  await show(RESEARCH, api, history, enrolled);
  expect(calls).toContain("authorize");
  expect(calls).not.toContain(`grant:${RESEARCH}`);
  await act(async () => approval.resolve());
  await flush();
  expect(calls.filter(call => call.startsWith("grant:"))).toEqual([`grant:${RESEARCH}`]);
  expect(calls).toContain(`read:${RESEARCH}`);
  expect(calls).not.toContain("grant:main");
});

test("an enrolled bot cannot silently fall back to a local-only first conversation", async () => {
  const { api, history, calls } = recorders();
  history.saves = historyAccessFor({} as TinyCloudWeb).saves;
  history.enabled = async () => false;
  api.listMessages = async () => { calls.push("local"); return []; };
  await show(RESEARCH, api, history, enrolled);
  expect(calls).not.toContain("local");
  expect(calls).not.toContain("authorize");
  expect(document.body.textContent).toContain("Couldn't load");
});
