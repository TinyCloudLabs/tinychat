import { expect, mock, test } from "bun:test";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import { BotsError } from "./botsApi";
import { reconnectChat, restoreChatDrafts } from "./chatReconnect";
import { createBotChats, type BotChatSource } from "./useBotChat";

const client = (did = "owner", spaceId = "space") => ({ did, spaceId }) as TinyCloudWeb;
const source: BotChatSource = { list: async () => [], send: async () => {} };

test("reconnect only returns text to the verified client for the same owner, space and bot", () => {
  const before = createBotChats(() => source);
  before.setDraft("other", "private draft");
  const original = client();
  for (const next of [client("someone else"), client("owner", "different"), client("owner", "")]) {
    reconnectChat(resume => resume?.(next), original, before, "other");
    const after = createBotChats(() => source);
    restoreChatDrafts(next, after);
    expect(after.draft("other")).toBe("");
  }
  const verified = client();
  const switched = client();
  reconnectChat(resume => resume?.(switched), original, before, "other");
  Object.assign(switched, { spaceId: "changed before Chat mounted" });
  reconnectChat(resume => resume?.(verified), original, before, "other");
  before.dispose();
  const after = createBotChats(() => source);
  restoreChatDrafts(switched, after);
  expect(after.draft("other")).toBe("");
  restoreChatDrafts(client(), after);
  expect(after.draft("other")).toBe("");
  restoreChatDrafts(verified, after);
  expect(after.draft("main")).toBe("");
  expect(after.draft("other")).toBe("private draft");
  after.dispose();
});

test("restored follow-ups wait for the owner, even after an app decision finishes", async () => {
  const before = createBotChats(() => ({ ...source, prepare: async () => { throw new BotsError("signed_out"); } }));
  const first = before.send("main", "First");
  await before.send("main", "Second");
  await first;
  before.setDraft("main", "Editing this");
  const next = client();
  reconnectChat(resume => resume?.(next), client(), before, "main");
  before.dispose();
  const send = mock<BotChatSource["send"]>(async (_text, emit) => {
    emit({ type: "done", messageId: "reply" });
  });
  const after = createBotChats(() => ({ ...source, send }));
  restoreChatDrafts(next, after);
  await after.ensureHistory("main");
  expect(after.draft("main")).toBe("Editing this");
  expect(send).not.toHaveBeenCalled();
  after.sendAppReply("main", { requestId: "decision", decision: "declined" });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(send.mock.calls.map(args => args[0])).toEqual([""]);
  const queue = after.get("main").followUps;
  expect(queue.map(item => item.text)).toEqual(["First", "Second"]);
  after.cancelFollowUp("main", queue[1]!.id);
  after.sendNext("main");
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(send.mock.calls.map(args => args[0])).toEqual(["", "First"]);
  expect(after.draft("main")).toBe("Editing this");
  after.dispose();
});
