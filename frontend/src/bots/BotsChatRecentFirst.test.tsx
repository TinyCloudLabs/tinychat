import { afterEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { installDom } from "@/test/dom";
import { MAIN_BOT } from "./BotAvatar";
import type { BotChatApi } from "./botChatApi";
import type { BotHistoryAccess, BotsController, ControllerBot } from "./BotsChat";
import { BotsChat } from "./BotsChat";
import type { BotChats } from "./useBotChat";

const MAIN: ControllerBot = { key: "main", name: "Main", environment: "private", state: "active" };
const READY: BotsController = { status: "ready", roster: { bots: [MAIN] } };

let restoreDom: (() => void) | undefined;
const roots = new Set<Root>();
afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
  restoreDom?.();
  restoreDom = undefined;
});

const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const recent = { id: "recent", role: "bot" as const, text: "Recent answer", at: "2026-12-19T10:00:00.000Z" };
const older = { id: "older", role: "bot" as const, text: "Older answer", at: "2026-12-18T10:00:00.000Z" };

function setup(granted: boolean) {
  const grantDone = Promise.withResolvers<void>();
  const listConversation = mock(async (_key: string) => ({ messages: [recent], activity: [] }));
  const sent: string[] = [];
  const chatApi: BotChatApi = {
    listMessages: async () => [],
    listConversation,
    send: async (_key, text, emit) => { sent.push(text); emit({ type: "done", messageId: `reply-${text}` }); },
    readNotice: async () => null,
    acknowledgeNotice: async (_key, notice) => notice,
  };
  const grant = mock(() => grantDone.promise);
  const read = mock(async (_key: string, _signal?: AbortSignal, onListed?: () => void) => { onListed?.(); return [older]; });
  const history: BotHistoryAccess = {
    enabled: async () => true,
    authorize: async () => {},
    grant,
    granted: async () => granted,
    read,
  };
  return { chatApi, history, listConversation, grant, read, grantDone, sent };
}

async function open(chatApi: BotChatApi, history: BotHistoryAccess) {
  let chats!: BotChats;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  roots.add(root);
  await act(async () => root.render(
    <BotsChat controller={READY} selected="main" faceOf={() => MAIN_BOT} history={history} active chatApi={chatApi}
      onChats={(value) => { if (value) chats = value; }} />,
  ));
  await flush();
  return { host, chats: () => chats };
}

test("a bot granted before shows its recent conversation while the grant is still being sent", async () => {
  restoreDom = installDom();
  const { chatApi, history, listConversation, read, grantDone, sent } = setup(true);
  const { host, chats } = await open(chatApi, history);
  expect(listConversation).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("Recent answer");
  expect(chats().get("main").history).toBe("loading");
  expect(read).not.toHaveBeenCalled();

  // A send still waits until the archive's keys are fixed.
  await act(async () => { void chats().send("main", "Hello"); });
  await flush();
  expect(sent).toEqual([]);

  grantDone.resolve();
  await flush();
  await act(async () => { await chats().ensureHistory("main"); });
  await flush();
  expect(listConversation).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(1);
  expect(sent).toEqual(["Hello"]);
  expect(chats().get("main").history).toBe("loaded");
  expect(host.textContent).toContain("Older answer");
});

test("a first grant still comes before the conversation is listed", async () => {
  restoreDom = installDom();
  const { chatApi, history, listConversation, grantDone } = setup(false);
  const { host } = await open(chatApi, history);
  expect(listConversation).not.toHaveBeenCalled();
  grantDone.resolve();
  await flush();
  await flush();
  expect(listConversation).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("Older answer");
});

test("an early list that fails is asked again once the grant is in", async () => {
  restoreDom = installDom();
  const { chatApi, history, listConversation, grantDone } = setup(true);
  listConversation.mockImplementationOnce(async () => { throw new Error("The bot's cold sandbox is unavailable"); });
  const { host } = await open(chatApi, history);
  expect(listConversation).toHaveBeenCalledTimes(1);
  grantDone.resolve();
  await flush();
  await flush();
  expect(listConversation).toHaveBeenCalledTimes(2);
  expect(host.textContent).toContain("Recent answer");
  expect(host.textContent).toContain("Older answer");
  expect(host.textContent).not.toContain("Couldn't load");
});
