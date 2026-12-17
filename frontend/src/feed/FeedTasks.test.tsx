import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { type FeedTaskCommand, type FeedTasksView } from "@tinyboilerplate/core";
import { botsNavStore } from "@/bots/botsNav";
import { AskBox } from "@/bots/AskBox";
import { installDom } from "@/test/dom";
import { getAppSessionStore } from "@/lib/androidSessionStore";
import { FeedTasks, nextFeedTaskRefresh } from "./FeedTasks";
import { requestFeedTasks, type FeedTasksRequest } from "./feedTasksApi";

const owner = "did:pkh:eip155:1:0xabc";
const other = "did:pkh:eip155:1:0xdef";
const task: FeedTasksView["tasks"][number] = {
  id: "c".repeat(32), prompt: "What needs a decision?", time: "07:00", cadence: "weekdays", zone: "America/New_York",
  state: "scheduled", nextAt: Date.now() + 3600000, result: { at: Date.now(), text: "Review <img src='unsafe'> before Friday." },
};
let root: Root | undefined;
let host: HTMLDivElement;
let restore: (() => void) | undefined;
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  botsNavStore.set(null);
  restore?.();
  restore = undefined;
});

async function render(request: FeedTasksRequest, account = owner, target = "bot:main") {
  if (!restore) {
    restore = installDom();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  }
  await act(async () => root!.render(
    <FeedTasks owner={account} request={request}>
      <AskBox working={false} selectedAgentId={target} draft="Prepare a private overview" onOpenMain={() => {}} onSend={() => { throw new Error("scheduled draft sent"); }} />
    </FeedTasks>,
  ));
}

function button(label: string) {
  const match = Array.from(host.querySelectorAll("button")).find(item => (item.getAttribute("aria-label") ?? item.textContent) === label);
  if (!match) throw new Error(`Missing button ${label}`);
  return match;
}
const click = (label: string) => act(async () => button(label).click());

test("briefs use this owner's private Main portrait and drop it when the roster changes accounts", async () => {
  const roster = {
    ownerDid: owner, selected: "main", chats: null, chatShown: false,
    newBot: { enabled: false, counter: null, reason: null, open: () => {} },
    bots: [{ key: "main", name: "Nova", environment: "private", face: { name: "Nova", colour: "green", shape: "clover" } }],
  } as const;
  botsNavStore.set(roster);
  await render(async () => ({ tasks: [task] }));
  expect(host.querySelector("article")?.textContent).toContain("Nova");
  expect(host.querySelector("article .tc-feed-cloud [data-cloud-tint=emerald]")).not.toBeNull();
  await act(async () => botsNavStore.set({ ...roster, ownerDid: other }));
  expect(host.querySelector("article")?.textContent).not.toContain("Nova");
  expect(host.querySelector("article [data-cloud-tint=emerald]")).toBeNull();
});

test("a missing endpoint keeps the ordinary composer, makes no polling request and offers no scheduling", async () => {
  let calls = 0;
  await render(async () => { calls++; return null; });
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(calls).toBe(1);
  expect(host.querySelector("textarea")).not.toBeNull();
  expect(host.querySelector("section, button[title='Schedule a brief']")).toBeNull();
});

test("unconfirmed pilot discovery is quiet offline and recovers when the browser reconnects", async () => {
  let online = false;
  await render(async () => {
    if (!online) throw new Error("offline");
    return { tasks: [task] };
  });
  expect(host.querySelector("section, [role=alert]")).toBeNull();
  online = true;
  await act(async () => { window.dispatchEvent(new Event("online")); });
  expect(host.textContent).toContain(task.prompt);
});

test("a Main draft is copied for review only, creates one schedule after confirmation and preserves the unsent draft", async () => {
  const changes: FeedTaskCommand[] = [];
  const request: FeedTasksRequest = async (_owner, _signal, change) => {
    if (change) changes.push(change);
    return { tasks: change ? [task] : [] };
  };
  await render(request, owner, "feed:peer");
  expect(host.querySelector("button[title='Schedule a brief']")).toBeNull();
  await render(request);
  await click("Copy this draft to a scheduled brief");
  expect(host.querySelector<HTMLTextAreaElement>("section textarea")?.value).toBe("Prepare a private overview");
  expect(changes).toHaveLength(0);
  await click("Cancel");
  await click("Schedule a brief");
  await click("Decisions");
  await click("Schedule brief");
  expect(changes).toHaveLength(1);
  expect(changes[0]).toMatchObject({
    action: "create", cadence: "weekdays", time: "08:00", zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    prompt: "Which three decisions in my Feed need me first? Tell me why.",
  });
  expect(changes[0]!.id).toMatch(/^[a-f0-9]{32}$/);
  expect(host.querySelector("textarea")?.value).toBe("Prepare a private overview");
  expect(host.textContent).toContain(task.result!.text);
  expect(host.querySelector("article")?.textContent).toContain("TinyCloud One · Private brief");
  expect(host.querySelector("article img[src='unsafe']")).toBeNull();
});

test("private results stay tied to their schedule, show why they stopped, and require confirmation to delete", async () => {
  const changes: FeedTaskCommand[] = [];
  await render(async (_, _signal, change) => {
    if (change) changes.push(change);
    return { tasks: change?.action === "remove" ? [] : [change?.action === "resume" ? task : { ...task, state: change ? "paused" : "access", nextAt: null }] };
  });
  expect(host.textContent).toContain("Feed and chats");
  expect(host.textContent).toContain("Weekdays");
  expect(host.textContent).toContain(task.prompt);
  await click("Resume");
  await click("Pause");
  await click("Remove");
  await click("Keep");
  expect(changes).toHaveLength(2);
  await click("Remove");
  await click("Remove brief");
  expect(changes).toEqual(["resume", "pause", "remove"].map(action => ({ action, id: task.id })));
  expect(host.querySelector("article")).toBeNull();
});

test("switching owners clears briefs and a late mutation cannot repopulate them", async () => {
  let resolve!: (value: FeedTasksView) => void;
  const request: FeedTasksRequest = async (account, _, change) => {
    if (change) return new Promise(r => { resolve = r; });
    return { tasks: account === owner ? [task] : [] };
  };
  await render(request);
  await click("Pause");
  await render(request, other);
  expect(host.querySelector("article")).toBeNull();
  await act(async () => resolve({ tasks: [task] }));
  expect(host.querySelector("article")).toBeNull();
});

test("the display schedules no reads for idle schedules and wakes close to the earliest run", () => {
  const now = Date.now();
  expect(nextFeedTaskRefresh([], now)).toBeUndefined();
  expect(nextFeedTaskRefresh([{ ...task, nextAt: null, state: "paused" }], now)).toBeUndefined();
  expect(nextFeedTaskRefresh([task, { ...task, nextAt: now + 60_000 }], now)).toBe(65_000);
  expect(nextFeedTaskRefresh([{ ...task, state: "running" }], now)).toBe(15_000);
});

test("only the correct live session can send a task, with no owner or grant in the body", async () => {
  restore = installDom({ localStorage: undefined });
  getAppSessionStore().setSession("test-token", 600, "0xABC");
  const fetchBefore = globalThis.fetch;
  const requests: RequestInit[] = [];
  try {
    globalThis.fetch = (async (_url, init) => {
      requests.push(init!);
      return Response.json({ tasks: [task] });
    }) as typeof fetch;
    const signal = new AbortController().signal;
    expect(await requestFeedTasks(other, signal, { id: task.id, action: "pause" })).toBeNull();
    expect(requests).toHaveLength(0);
    expect(await requestFeedTasks(owner, signal, { id: task.id, action: "pause" })).toEqual({ tasks: [task] });
    expect(requests[0]?.method).toBe("PUT");
    expect(new Headers(requests[0]?.headers).get("Authorization")).toBe("Bearer test-token");
    expect(JSON.parse(String(requests[0]?.body))).toEqual({ id: task.id, action: "pause" });
  } finally { globalThis.fetch = fetchBefore; }
});

test("an uncertain write keeps the draft until a fresh read confirms the same id", async () => {
  let committed: FeedTasksView["tasks"][number] | undefined;
  await render(async (_owner, _signal, change) => {
    if (change?.action === "create") {
      committed = { ...task, id: change.id, prompt: change.prompt };
      throw new Error("transport lost after saving");
    }
    return { tasks: committed ? [committed] : [] };
  });
  await click("Schedule a brief");
  await click("Follow-ups");
  await click("Schedule brief");
  expect(host.querySelector("section textarea")).not.toBeNull();
  expect(button("Schedule brief").disabled).toBe(true);
  expect(host.querySelector("article")).toBeNull();
  await click("Refresh");
  expect(host.querySelector("section textarea")).toBeNull();
  expect(host.querySelector("article")?.textContent).toContain(committed!.prompt);
});

test("lost access hides private briefs and restores an unsaved draft only for its owner without replaying the write", async () => {
  const calls: string[] = [];
  const request: FeedTasksRequest = async (account, _, change) => {
    calls.push(change?.action ?? "read");
    if (account !== owner) return { tasks: [] };
    if (change || calls.length === 3) return null;
    return { tasks: [task] };
  };
  await render(request);
  await click("Schedule a brief");
  await click("Follow-ups");
  const draft = host.querySelector("section textarea") as HTMLTextAreaElement;
  const prompt = draft.value;
  await click("Schedule brief");
  expect(host.querySelector("[role=alert]")?.textContent).toContain("Couldn’t confirm");
  expect(host.querySelector("article, section textarea, button[title='Schedule a brief']")).toBeNull();
  expect(host.textContent).not.toContain(task.prompt);
  await click("Refresh");
  expect(host.querySelector("[role=alert]")?.textContent).toContain("signed in");
  await click("Refresh");
  expect(calls).toEqual(["read", "create", "read", "read"]);
  expect(host.querySelector<HTMLTextAreaElement>("section textarea")?.value).toBe(prompt);
  expect(host.querySelector("[role=alert]")).toBeNull();
  await click("Schedule brief");
  await render(request, other);
  expect(host.querySelector("article, section textarea, [role=alert]")).toBeNull();
});

test("only the newest result starts open and a failed run can be scheduled again", async () => {
  const prior = { ...task, id: "e".repeat(32), result: { at: 1, text: "Older digest" }, state: "failed" as const, nextAt: null };
  let resumed = false;
  await render(async (_, _signal, change) => {
    if (change?.action === "resume" && change.id === prior.id) resumed = true;
    return { tasks: [resumed ? { ...prior, state: "scheduled", nextAt: task.nextAt } : prior, task] };
  });
  expect(host.querySelectorAll("article")).toHaveLength(1);
  expect(host.textContent).not.toContain("Older digest");
  await click("All 2 briefs");
  expect(host.textContent).toContain("Older digest");
  expect(host.textContent).toContain("Paused after several attempts");
  await click("Resume");
  expect(resumed).toBe(true);
  expect(host.textContent).not.toContain("Paused after several attempts");
});
