import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, test } from "bun:test";

import { accountCacheKey, readLocal, resetLocalCacheForTests, wipeLocalCacheForAccount } from "@/lib/localFirst/localCache";
import type { BotConversation } from "./botChatApi";
import type { BotMessage, MainEvent } from "./botsApi";
import { conversationCopy, withRecent } from "./conversationCopy";
import { createBotChats, type BotChatSource } from "./useBotChat";

const ACCOUNT = "did:pkh:eip155:1:0x00000000000000000000000000000000000000aa";
const KEY = accountCacheKey(ACCOUNT, "bot-chat", "main");
const previous = globalThis.indexedDB;
beforeEach(() => { globalThis.indexedDB = new IDBFactory(); resetLocalCacheForTests(); });
afterEach(() => { resetLocalCacheForTests(); globalThis.indexedDB = previous; });

const message = (id: string, minute: number, role: "user" | "bot" = "bot"): BotMessage =>
  ({ id, role, text: `text ${id}`, at: new Date(Date.UTC(2026, 11, 19, 10, minute)).toISOString() });
const talk = (...messages: BotMessage[]): BotConversation => ({ messages, activity: [] });
const kept = async () => (await readLocal<BotConversation>(KEY))?.value.messages.map(({ id }) => id);
async function until(check: () => unknown) {
  for (let i = 0; i < 500; i++) { if (await check()) return; await new Promise((resolve) => setTimeout(resolve, 2)); }
  throw new Error("never happened");
}

function source(load: Promise<BotConversation>, sent: string[] = [], recent?: Promise<BotConversation>): BotChatSource {
  return {
    copy: conversationCopy(ACCOUNT, "main"),
    list: async () => (await load).messages,
    listConversation: async (_signal, onSnapshot, onRecent) => {
      if (recent) onRecent?.(await recent);
      const result = await load;
      onSnapshot?.(result);
      return result;
    },
    send: async (text: string, emit: (event: MainEvent) => void) => {
      sent.push(text);
      emit({ type: "delta", text: "Reply" });
      emit({ type: "done", messageId: `reply-${text}` });
    },
  };
}

test("a bot opens on this device's copy, and a send waits for the service's own", async () => {
  const first = createBotChats(() => source(Promise.resolve(talk(message("a", 1, "user"), message("b", 2)))));
  await first.ensureHistory("main");
  await until(async () => (await kept())?.length === 2);
  first.dispose();

  const load = Promise.withResolvers<BotConversation>();
  const sent: string[] = [];
  const again = createBotChats(() => source(load.promise, sent));
  const loading = again.ensureHistory("main");
  await until(() => again.get("main").lines.length === 2);
  expect(again.get("main").history).toBe("loading");
  const sending = again.send("main", "Hello");
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(sent).toEqual([]);

  load.resolve(talk(message("a", 1, "user"), message("b", 2), message("c", 3)));
  await Promise.all([loading, sending]);
  expect(sent).toEqual(["Hello"]);
  expect(again.get("main").lines.map(({ text }) => text)).toEqual(["text a", "text b", "text c", "Hello", "Reply"]);
  await until(async () => (await kept())?.length === 5);
  again.dispose();

  // The next open shows that turn once, with the service's ids when they come.
  const fresh = talk(message("a", 1, "user"), message("b", 2), message("c", 3), message("hello", 4, "user"), message("reply-Hello", 5));
  const last = Promise.withResolvers<BotConversation>();
  const third = createBotChats(() => source(last.promise));
  const done = third.ensureHistory("main");
  await until(() => third.get("main").lines.length === 5);
  last.resolve(fresh);
  await done;
  expect(third.get("main").lines.map(({ id }) => id)).toEqual(["a", "b", "c", "hello", "reply-Hello"]);
  third.dispose();
});

test("the copy never replaces what the service already answered", async () => {
  conversationCopy(ACCOUNT, "main").write(talk(message("old", 1)));
  await until(kept);
  const chats = createBotChats(() => source(Promise.resolve(talk(message("new", 2)))));
  await chats.ensureHistory("main");
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(chats.get("main").lines.map(({ id }) => id)).toEqual(["new"]);
  chats.dispose();
});

test("recent messages go over the copy without hiding earlier ones or repeating a turn", () => {
  const merged = withRecent(
    talk(message("a", 1), message("b", 2), message("turn-reply", 5, "user"), message("reply", 6)),
    talk(message("b", 2), message("question", 4, "user"), message("reply", 6)),
  );
  expect(merged.messages.map(({ id }) => id)).toEqual(["a", "b", "question", "reply"]);
});

test("a new chat deletes the copy, also while it is still being read", async () => {
  conversationCopy(ACCOUNT, "main").write(talk(message("a", 1)));
  await until(kept);
  const chats = createBotChats(() => source(new Promise(() => {})));
  void chats.ensureHistory("main");
  chats.clear("main");
  await until(async () => (await kept()) === undefined);
  expect(chats.get("main").lines).toEqual([]);
  chats.dispose();
});

test("the copy keeps the latest messages, none that could not be opened, and goes at sign-out", async () => {
  const many = Array.from({ length: 230 }, (_, index) => message(`m${index}`, index));
  conversationCopy(ACCOUNT, "main").write(talk({ ...message("locked", 0), unreadableHistory: true }, ...many));
  await until(kept);
  expect((await kept())!.length).toBe(200);
  expect((await kept())!.at(-1)).toBe("m229");
  await wipeLocalCacheForAccount(ACCOUNT);
  expect(await conversationCopy(ACCOUNT, "main").read()).toBeNull();
});
