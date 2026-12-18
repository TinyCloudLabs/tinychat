import { afterEach, expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { FeedPostCommand, FeedPostsView } from "@tinyboilerplate/core";
import { clearMainBotBridge, mainBotBridgeStore, type MainBotBridge } from "@/bots/mainBotBridge";
import { MAIN_BOT } from "@/bots/BotAvatar";
import { botsNavStore, type BotsNavState } from "@/bots/botsNav";
import { getAppSessionStore } from "@/lib/androidSessionStore";
import { installDom } from "@/test/dom";
import { requestFeedPosts, type FeedPostsRequest } from "./feedPostsApi";
import { PrivateFeedPosts, type PrivateFeedLayout } from "./PrivateFeedPosts";
import { PrivateFeedConflict } from "./privateFeedRequest";

const owner = "did:pkh:eip155:1:0xabc";
const other = "did:pkh:eip155:1:0xdef";
const sibling = "b".repeat(32);
const roster: BotsNavState = {
  ownerDid: owner, selected: "main", chats: null, chatShown: false,
  newBot: { enabled: false, counter: null, reason: null, open: () => {} },
  bots: [
    { key: "main", name: "Primary", face: MAIN_BOT, environment: "private" },
    { key: sibling, name: "Lumen", face: { name: "Lumen", shape: "bean", colour: "orange" }, environment: "private" },
    { key: "d".repeat(32), name: "Non-private", face: MAIN_BOT, environment: "regular" },
  ],
};
const post: FeedPostsView["posts"][number] = {
  id: "c".repeat(32), bot: sibling, topic: "conversation", title: "Keep the studio?",
  body: "Lease offer expires soon. <img src='unsafe'> https://invalid.example",
  createdAt: 1797507000000, state: "pending", intent: "suggest", publishedAt: null,
};
const published: typeof post = {
  ...post, id: "a".repeat(32), bot: "main", title: "Latest article", topic: "article",
  state: "published", publishedAt: post.createdAt + 5000,
};
const view: FeedPostsView = { posts: [post], rules: [] };
let root: Root | undefined;
let host: HTMLDivElement;
let restore: (() => void) | undefined;

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = undefined;
  botsNavStore.set(null);
  clearMainBotBridge();
  restore?.();
  restore = undefined;
});

async function render(request: FeedPostsRequest, account = owner, openMeetingDraft?: () => void, children?: (layout: PrivateFeedLayout) => ReactNode) {
  if (!restore) {
    restore = installDom();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    botsNavStore.set(roster);
  }
  await act(async () => root!.render(<PrivateFeedPosts owner={account} request={request} openMeetingDraft={openMeetingDraft}>{children}</PrivateFeedPosts>));
}

function button(label: string) {
  const match = Array.from(host.querySelectorAll("button")).find(item => (item.getAttribute("aria-label") ?? item.textContent) === label);
  if (!match) throw new Error(`Missing button ${label}`);
  return match;
}
const click = (label: string) => act(async () => button(label).click());
const select = (index: number, value: string) => act(async () => {
  const picker = host.querySelectorAll("select")[index]!;
  picker.value = value;
  picker.dispatchEvent(new Event("change", { bubbles: true }));
});

test("hidden pilot leaves no controls, polling or focus requests", async () => {
  let calls = 0;
  await render(async () => { calls++; return null; });
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(calls).toBe(1);
  expect(host.childElementCount).toBe(0);
});

function splitFeed({ controls, published, loading }: PrivateFeedLayout) {
  return <>
    <aside>{controls}</aside>
    <ul aria-label="Updates" aria-busy={!!loading}>
      {published.map(item => <li key={item.id} data-at={item.publishedAt}>{item.node}</li>)}
    </ul>
  </>;
}

test("the owner controller keeps the Feed mounted during discovery and clears slots on lost access", async () => {
  const first = Promise.withResolvers<FeedPostsView>();
  const calls: string[] = [];
  await render(async (_owner, _signal, change) => {
    calls.push(change?.action ?? "read");
    return calls.length === 1 ? first.promise : null;
  }, owner, undefined, splitFeed);
  const list = host.querySelector("ul")!;
  expect(list.getAttribute("aria-busy")).toBe("true");
  expect(host.querySelector("button,article")).toBeNull();
  await act(async () => first.resolve({ posts: [published, post], rules: [] }));
  expect(host.querySelector("ul")).toBe(list);
  expect(list.getAttribute("aria-busy")).toBe("false");
  expect(list.textContent).toContain(published.title);
  expect(host.textContent).not.toContain(post.title);
  await click("Review 1 post");
  expect(list.textContent).not.toContain(post.title);
  expect(host.querySelector("aside")?.textContent).toContain(post.title);
  await click("Add to Feed");
  expect(list.childElementCount).toBe(0);
  expect(host.querySelector("article")).toBeNull();
  expect(host.querySelector("[role=alert]")?.textContent).toContain("Couldn’t confirm");
  await click("Refresh private posts");
  expect(calls).toEqual(["read", "approve", "read"]);
});

test("all published updates expose only id, publication time and rendered views, with private removal", async () => {
  const posts = Array.from({ length: 40 }, (_, i) => ({
    ...published, title: `Update ${i}`, publishedAt: published.publishedAt! + i, id: i.toString(16).padStart(32, "0"),
  }));
  const changes: FeedPostCommand[] = [];
  let items: PrivateFeedLayout["published"] = [];
  await render(async (_owner, _signal, change) => {
    if (change) changes.push(change);
    return { posts: change?.action === "remove" ? posts.filter(item => item.id !== change.id) : posts, rules: [] };
  }, owner, undefined, layout => { items = layout.published; return splitFeed(layout); });
  expect(items).toHaveLength(40);
  expect(Object.keys(items[0]!).sort()).toEqual(["condensed", "id", "node", "publishedAt"]);
  expect(items.map(item => item.id)).toEqual(posts.map(item => item.id).reverse());
  expect(host.querySelectorAll("ul li article")).toHaveLength(40);
  expect(host.querySelector("li")?.getAttribute("data-at")).toBe(String(posts[39]!.publishedAt));
  expect(host.querySelector("aside article, [aria-label='Private posts']")).toBeNull();
  expect(host.textContent).not.toContain("Review 1 post");
  await click("Dismiss");
  expect(changes).toHaveLength(0);
  await click("Remove post");
  expect(changes).toEqual([{ action: "remove", id: posts[39]!.id }]);
  expect(host.querySelectorAll("ul li article")).toHaveLength(39);
});

test("Compact and Grid show a named disclosure that opens the complete post and keeps removal separate", async () => {
  const body = "Part of the article. ".repeat(45) + "Final detail.";
  const changes: FeedPostCommand[] = [];
  await render(async (_owner, _signal, change) => {
    if (change) changes.push(change);
    return { posts: change ? [] : [{ ...published, body, bot: sibling }], rules: [] };
  }, owner, undefined, layout => layout.published.map(item => item.condensed));
  const open = host.querySelector<HTMLButtonElement>("button[data-personal-open]")!;
  const content = document.getElementById(open.getAttribute("aria-controls")!)!;
  expect(open.type).toBe("button");
  expect(open.getAttribute("aria-expanded")).toBe("false");
  expect(content.hidden).toBe(true);
  expect(open.textContent).toContain("Lumen");
  expect(open.textContent).toContain("Article");
  expect(open.textContent).toContain(published.title);
  expect(open.querySelector(".tc-feed-cloud [data-cloud-tint=amber]")).not.toBeNull();
  expect(host.querySelectorAll("button")).toHaveLength(1);
  expect(host.textContent).not.toContain("Part of the article.");
  open.focus();
  await act(async () => open.click());
  expect(document.activeElement).toBe(open);
  expect(open.getAttribute("aria-expanded")).toBe("true");
  expect(content.hidden).toBe(false);
  expect(content.textContent).toContain(body);
  expect(content.querySelector("button")?.textContent).toBe("Dismiss");
  await click("Dismiss");
  await act(async () => open.click());
  expect(open.getAttribute("aria-expanded")).toBe("false");
  expect(host.querySelectorAll("button")).toHaveLength(1);
  await act(async () => open.click());
  expect(content.textContent).not.toContain("Remove post");
  expect(changes).toHaveLength(0);
  await click("Dismiss");
  await click("Remove post");
  expect(changes).toEqual([{ action: "remove", id: published.id }]);
  expect(host.querySelector("article")).toBeNull();
});

test("review before adding, inert content and distinct author, then confirmed removal", async () => {
  const changes: FeedPostCommand[] = [];
  await render(async (_, __, change) => {
    if (!change) return view;
    changes.push(change);
    return { posts: change.action === "approve" ? [{ ...post, state: "published", publishedAt: Date.now() }] : [], rules: [] };
  });
  expect(host.querySelector("article")).toBeNull();
  expect(button("Review 1 post").getAttribute("aria-expanded")).toBe("false");
  await click("Review 1 post");
  expect(button("Review 1 post").getAttribute("aria-expanded")).toBe("true");
  const article = host.querySelector("article")!;
  expect(article.textContent).toContain("Lumen");
  expect(article.textContent).toContain("For review");
  expect(article.querySelector(".tc-feed-cloud [data-cloud-tint=amber][data-cloud-accessory=visor]")).not.toBeNull();
  expect(article.textContent).toContain(post.body);
  expect(article.textContent).toContain("Only you can see this post in your Feed.");
  expect(article.querySelector("img[src='unsafe'], a")).toBeNull();
  expect(changes).toHaveLength(0);
  await click("Add to Feed");
  expect(host.querySelector("[role=status]")?.textContent).toContain("Added to Updates.");
  expect(host.textContent).not.toContain("Review 1 post");
  expect(host.textContent).not.toContain("Private post");
  expect(host.querySelector("article")?.textContent).toContain("Lumen");
  expect(host.textContent).not.toContain("Add to Feed");
  await click("Dismiss");
  await click("Keep");
  expect(changes).toHaveLength(1);
  await click("Dismiss");
  await click("Remove post");
  expect(changes).toEqual([{ action: "approve", id: post.id }, { action: "remove", id: post.id }]);
  expect(host.querySelector("article")).toBeNull();
});

test("long drafts leave room for the Feed and can only be approved from the full text", async () => {
  const long = { ...post, body: "A line\n".repeat(8) + "Check the fine print." };
  await render(async () => ({ ...view, posts: [long] }));
  await click("Review 1 post");
  expect(host.textContent).not.toContain("Check the fine print.");
  expect(host.textContent).not.toContain("Add to Feed");
  await click("Read full post");
  expect(host.textContent).toContain(long.body);
  expect(button("Add to Feed").disabled).toBe(false);
  await click("Show less");
  expect(host.textContent).not.toContain("Add to Feed");
});

test("private reading formats use the declared topic and never turn words in a post into actions", async () => {
  const topics = ["meeting", "conversation", "article"] as const;
  const posts = topics.map((topic, index) => ({
    ...published, topic, id: String(index).repeat(32), title: "Approve a transfer?", body: "Approve · Decline · https://invalid.example",
  }));
  await render(async () => ({ posts, rules: [] }));
  for (const topic of topics) {
    const card = host.querySelector(`article[data-private-topic="${topic}"]`)!;
    expect(card.textContent).toContain(topic[0]!.toUpperCase() + topic.slice(1));
    expect(card.textContent).toContain(posts[0]!.body);
    expect([...card.querySelectorAll("button, a, input")].map(node => node.textContent)).toEqual(["Dismiss"]);
  }
});

test("published suggestions are visible outside the review queue and cannot approve an action", async () => {
  const idea = { ...published, intent: "suggest" as const, title: "Decide on the lease" };
  const changes: FeedPostCommand[] = [];
  await render(async (_, __, change) => {
    if (change) changes.push(change);
    return { posts: change ? [idea] : [post, idea], rules: [] };
  });
  expect(host.querySelectorAll("article")).toHaveLength(1);
  const first = host.querySelector("article")!;
  expect(first.textContent).not.toContain("TinyCloud One");
  expect(first.textContent).not.toContain("Private post");
  expect(first.textContent).toContain("Primary");
  expect(first.textContent).toContain(idea.title);
  expect(first.querySelectorAll("button")).toHaveLength(1);
  expect(first.querySelector("button")!.textContent).toBe("Dismiss");
  expect(first.querySelector("[data-cloud-tint=white]")).not.toBeNull();
  await click("Review 1 post");
  const second = host.querySelector("section[aria-label='Posts for review'] article")!;
  expect(second.textContent).toContain("For review");
  await act(async () => second.querySelector<HTMLButtonElement>("button")!.click());
  expect(changes).toEqual([{ action: "dismiss", id: post.id }]);
  expect(host.querySelector("article")?.textContent).toContain("Primary");
});

test("only private assistants have rules, and a mode change requires confirmation for exactly one bot and category", async () => {
  const changes: FeedPostCommand[] = [];
  await render(async (_, __, change) => {
    if (change) changes.push(change);
    return { ...view, rules: [{ bot: sibling, topic: "article", mode: change ? "auto" : "proactive" }] };
  });
  await click("Posting rules");
  const radios = () => [...host.querySelectorAll<HTMLInputElement>("input[type=radio]")];
  expect(host.textContent).not.toContain("Non-private");
  expect(host.querySelector("select")?.value).toBe(sibling);
  expect(radios()[0]!.checked).toBe(true);
  await select(1, "article");
  expect(radios()[3]!.checked).toBe(true);
  await act(async () => radios()[1]!.click());
  await select(0, "main");
  expect(button("Save rule").disabled).toBe(true);
  await select(0, sibling);
  expect(radios()[3]!.checked).toBe(true);
  await act(async () => radios()[1]!.click());
  expect(changes).toHaveLength(0);
  await click("Save rule");
  expect(changes).toEqual([{ action: "set_mode", bot: sibling, topic: "article", mode: "auto" }]);
  await click("Posting rules");
  await select(1, "article");
  expect(radios()[1]!.checked).toBe(true);
  expect(host.textContent).toContain("assistant chooses the category");
});

test("resetting a review rule targets only this private assistant and topic", async () => {
  const changes: FeedPostCommand[] = [];
  await render(async (_, __, change) => {
    if (change) changes.push(change);
    return { ...view, rules: change ? [] : [{ bot: sibling, topic: "conversation", mode: "ask" }] };
  });
  await click("Posting rules");
  const input = (label: string) => [...host.querySelectorAll("fieldset label")].find(node => node.textContent.includes(label))!.querySelector("input")!;
  expect(input("Review everything").checked).toBe(true);
  await act(async () => input("Show in my Feed").click());
  await click("Save rule");
  expect(changes).toEqual([{ action: "set_mode", bot: sibling, topic: "conversation", mode: "direct" }]);
  await click("Review 1 post");
  expect(host.textContent).toContain("Add to Feed");
  await click("Posting rules");
  expect(input("Show in my Feed").checked).toBe(true);
});

test("a missing or mismatched roster never attributes an unknown author to Main or offers stale controls", async () => {
  await render(async () => view);
  await click("Review 1 post");
  await act(async () => botsNavStore.set({ ...roster, bots: roster.bots.slice(0, 1) }));
  expect(host.querySelector("article")?.textContent).toContain("assistant unavailable");
  expect(host.textContent).not.toContain("Primary");
  expect(host.querySelector("[data-private-cloud-character]")).toBeNull();
  await act(async () => botsNavStore.set({ ...roster, ownerDid: other }));
  await click("Posting rules");
  expect(host.textContent).not.toContain("Lumen");
  expect(host.querySelector("select")).toBeNull();
});

test("new chat results arrive on returning to Feed, and a late mutation cannot cross accounts", async () => {
  let calls = 0;
  let finish!: (data: FeedPostsView) => void;
  let writing!: AbortSignal;
  const request: FeedPostsRequest = async (account, signal, change) => {
    if (change) {
      writing = signal;
      return new Promise(resolve => { finish = resolve; });
    }
    calls++;
    return account === owner && calls > 1 ? view : { posts: [], rules: [] };
  };
  await render(request);
  expect(host.querySelector("article")).toBeNull();
  await act(async () => botsNavStore.set({ ...roster, chatShown: true }));
  await act(async () => botsNavStore.set(roster));
  expect(calls).toBe(2);
  await click("Review 1 post");
  expect(host.textContent).toContain(post.title);
  await click("Add to Feed");
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(calls).toBe(2);
  await render(request, other);
  expect(writing.aborted).toBe(true);
  await act(async () => finish(view));
  expect(host.textContent).not.toContain(post.title);
});

test("an uncertain write disables approval until the user gets a fresh snapshot", async () => {
  let committed = false;
  await render(async (_, __, change) => {
    if (change) { committed = true; throw new Error("private message"); }
    return committed ? { posts: [published], rules: [] } : view;
  });
  await click("Review 1 post");
  await click("Add to Feed");
  expect(button("Add to Feed").disabled).toBe(true);
  expect(host.textContent).not.toContain("private message");
  await click("Refresh private posts");
  expect(host.textContent).toContain(published.title);
  expect(host.querySelector("[role=alert]")).toBeNull();
});

test("losing access on approval hides the post and recovers by reading without repeating the action", async () => {
  const calls: string[] = [];
  await render(async (_, __, change) => {
    calls.push(change?.action ?? "read");
    if (change || calls.length === 3) return null;
    return calls.length === 1 ? view : { posts: [published], rules: [] };
  });
  await click("Review 1 post");
  await click("Add to Feed");
  expect(host.querySelector("[role=alert]")?.textContent).toContain("Couldn’t confirm");
  expect(host.querySelector("article, [role=status], h2")).toBeNull();
  expect(host.textContent).not.toContain(post.body);
  await click("Refresh private posts");
  expect(host.querySelector("[role=alert]")?.textContent).toContain("signed in");
  await click("Refresh private posts");
  expect(host.querySelector("article")?.textContent).toContain(published.title);
  expect(host.querySelector("[role=alert], [role=status], h2")).toBeNull();
  expect(host.textContent).not.toContain("Review 1 post");
  expect(calls).toEqual(["read", "approve", "read", "read"]);
});

test("a read that loses access retires a previous success notice as well as the private view", async () => {
  let unavailable = false;
  await render(async (_, __, change) => unavailable ? null : change ? { posts: [published], rules: [] } : view);
  await click("Review 1 post");
  await click("Add to Feed");
  expect(host.querySelector("[role=status]")).not.toBeNull();
  unavailable = true;
  await click("Refresh private posts");
  expect(host.querySelector("article, [role=status]")).toBeNull();
  expect(host.querySelector("[role=alert]")?.textContent).toContain("unavailable");
  unavailable = false;
  await click("Refresh private posts");
  expect(host.querySelector("[role=status]")).toBeNull();
});

test("the private API retires a snapshot on auth denial, pilot removal or a session change during a failed request", async () => {
  restore = installDom({ localStorage: undefined });
  const fetchBefore = globalThis.fetch;
  try {
    getAppSessionStore().setSession("test-token", 600, "0xABC");
    const signal = new AbortController().signal;
    for (const status of [401, 403, 404]) {
      globalThis.fetch = (async () => new Response(null, { status })) as typeof fetch;
      expect(await requestFeedPosts(owner, signal, { action: "approve", id: post.id })).toBeNull();
    }
    globalThis.fetch = (async () => {
      getAppSessionStore().setSession("other-token", 600, "0xDEF");
      throw new Error("offline");
    }) as typeof fetch;
    expect(await requestFeedPosts(owner, signal)).toBeNull();
  } finally { globalThis.fetch = fetchBefore; }
});

test("at either capacity limit, the owner can see what to clear before requesting more posts", async () => {
  const full = Array.from({ length: 40 }, (_, n) => ({
    ...(n < 12 ? post : published),
    id: n.toString(16).padStart(32, "0"),
  }));
  await render(async () => ({ posts: full, rules: [] }));
  expect(host.textContent).toContain("All 40 spaces");
  await render(async () => ({ posts: full.slice(0, 12), rules: [] }));
  expect(host.textContent).toContain("12 waiting for review");
  expect(host.querySelector("article")).toBeNull();
  await click("Review 12 posts");
  expect(host.querySelectorAll("article")).toHaveLength(12);
  await click("Review 12 posts");
  expect(host.querySelector("article")).toBeNull();
});

test("a stale action keeps the review visible until refresh and does not repeat it", async () => {
  let stale = false;
  await render(async (_, __, change) => {
    if (change) { stale = true; throw new PrivateFeedConflict(); }
    return stale ? { posts: [], rules: [] } : view;
  });
  await click("Review 1 post");
  await click("Dismiss");
  expect(host.querySelector("[role=alert]")?.textContent).toContain("Refresh");
  expect(button("Dismiss").disabled).toBe(true);
  await click("Refresh private posts");
  expect(host.querySelector("article")).toBeNull();
});

test("the owner API validates commands, rejects stale sessions and accepts no secrets from a response", async () => {
  restore = installDom({ localStorage: undefined });
  getAppSessionStore().setSession("test-token", 600, "0xABC");
  const fetchBefore = globalThis.fetch;
  const calls: RequestInit[] = [];
  try {
    globalThis.fetch = (async (url, init) => {
      expect(String(url)).toEndWith("/api/bots/main/feed-posts");
      calls.push(init!);
      if (calls.length === 2) return Response.json({ ...view, token: "hidden" });
      if (calls.length === 3) getAppSessionStore().setSession("new-token", 600, "0xDEF");
      return Response.json(view);
    }) as typeof fetch;
    const signal = new AbortController().signal;
    expect(await requestFeedPosts(other, signal)).toBeNull();
    expect(calls).toHaveLength(0);
    const command = { action: "approve", id: post.id } as const;
    expect(await requestFeedPosts(owner, signal, command)).toEqual(view);
    expect(calls[0]?.method).toBe("PUT");
    expect(calls[0]?.cache).toBe("no-store");
    expect(calls[0]?.redirect).toBe("error");
    expect(new Headers(calls[0]?.headers).get("Authorization")).toBe("Bearer test-token");
    expect(JSON.parse(String(calls[0]?.body))).toEqual(command);
    await expect(requestFeedPosts(owner, signal)).rejects.toThrow();
    expect(await requestFeedPosts(owner, signal)).toBeNull();
    await expect(requestFeedPosts(other, signal, { action: "approve", id: "bad" })).rejects.toThrow();
    expect(calls).toHaveLength(3);
    for (const call of calls) expect(new Headers(call.headers).has("Accept")).toBe(false);
  } finally { globalThis.fetch = fetchBefore; }
});

function mountChat(account = owner) {
  let draft = "";
  mainBotBridgeStore.set({
    account, asks: {} as MainBotBridge["asks"], working: false,
    getDraft: () => draft, setDraft: text => { draft = text; },
    sendMain: () => { throw new Error("never send on click"); },
  });
  return () => draft;
}

const prep = "Prepare for a meeting";
const recap = "Recap my last meeting in my Feed";

test("prepare a named meeting without posting, saving preferences or overwriting another draft", async () => {
  let opened = 0;
  const open = () => { opened++; };
  const draft = mountChat();
  await render(async () => view);
  expect(host.textContent).not.toContain(prep);
  await render(async () => view, owner, open);
  expect(draft()).toBe("");
  expect(host.textContent).toContain("Review your request in Chat with Primary");
  await click(prep);
  const original = draft();
  expect(original).toContain("related team calls");
  expect(original).toContain("Keep this in chat");
  expect(original).toEndWith("meeting with ");
  expect(original).not.toContain(post.body);
  expect(opened).toBe(1);
  await click(recap);
  expect(opened).toBe(1);
  expect(draft()).toBe(original);
  expect(host.textContent).toContain("Finish it in Chat first");
});

test("recap is an editable request to post, only for this account's private primary Chat", async () => {
  let opened = 0;
  const open = () => { opened++; };
  await render(async () => view, owner, open);
  expect(host.textContent).not.toContain(recap);
  await act(async () => { mountChat(other); });
  expect(host.textContent).not.toContain(prep);
  expect(host.textContent).not.toContain(recap);
  let draft!: () => string;
  await act(async () => { draft = mountChat(); });
  await click(recap);
  expect(opened).toBe(1);
  expect(draft()).toContain("one private meeting recap");
  expect(draft()).toContain("source and date");
  expect(draft()).toContain("access or evidence is missing");
  expect(draft()).not.toContain(post.body);
  await render(async () => view, other, open);
  expect(host.textContent).not.toContain(recap);
});

test("recap shortcut respects the pilot, topic rules, capacity and existing meeting cards", async () => {
  const ask = () => { throw new Error("never send on mount"); };
  mountChat();
  await render(async () => null, owner, ask);
  expect(host.childElementCount).toBe(0);
  await render(async () => ({ ...view, rules: [{ bot: "main", topic: "meeting", mode: "off" }] }), owner, ask);
  expect(host.textContent).not.toContain(recap);
  expect(host.textContent).toContain(prep);
  await render(async () => ({ ...view, rules: [{ bot: "main", topic: "meeting", mode: "ask" }] }), owner, ask);
  expect(host.textContent).toContain("Recap my last meeting for review");
  await render(async () => ({ ...view, posts: [{ ...published, topic: "meeting" }] }), owner, ask);
  expect(host.textContent).not.toContain(recap);
  await render(async () => ({ ...view, posts: Array.from({ length: 40 }, (_, i) => ({ ...published, id: String(i).padStart(32, "0") })) }), owner, ask);
  expect(host.textContent).not.toContain(recap);
});
