// The page side of test/home-feed-outbox.e2e.test.ts: the real Home feed (FeedViewEntries over the real
// createHomeFeedSource) in a real browser. Only the SDK transport is replaced: every SQL call goes
// to the test's server, which runs it on SQLite and can hold a write back to stand in for a slow
// node. Home mounts only when the test asks, so the outbox can be read first.
import { createElement, Fragment } from "react";
import { createPortal, flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import type { FeedDatabase } from "@tinycloud/sdk-services/feed";
import { FeedViewEntries } from "@/feed/FeedView";
import { FeedCommentDraftScope } from "@/feed/commentDrafts";
import { createHomeFeedSource } from "@/feed/feedStore";
import { useLocalThreadStorage } from "@/lib/threadStore";
import { initSizeClass } from "@/lib/sizeClass";

initSizeClass();
const initialSpace = new URLSearchParams(location.search).get("space") ?? "";

async function call(space: string, body: Record<string, unknown>) {
  const response = await fetch("/sql", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ space, ...body }) });
  return response.json();
}
function remote(space: string, resource: string): FeedDatabase {
  return {
    query: (sql, params = []) => call(space, { resource, op: "query", sql, params }),
    execute: (sql, params = []) => call(space, { resource, op: "execute", sql, params }),
    batch: (statements) => call(space, { resource, op: "batch", statements }),
  } as FeedDatabase;
}
const updates = new EventTarget();
const hooks = {
  async *subscribe(_subscriptions: unknown, options?: { signal?: AbortSignal; onReady?: () => void }) {
    options?.onReady?.();
    while (!options?.signal?.aborted) {
      await new Promise<void>((resolve) => {
        const ready = () => {
          updates.removeEventListener("change", ready);
          options?.signal?.removeEventListener("abort", ready);
          resolve();
        };
        updates.addEventListener("change", ready);
        options?.signal?.addEventListener("abort", ready);
      });
      if (!options?.signal?.aborted) yield {};
    }
  },
};
function sourceFor(space: string) {
  const tcw = useLocalThreadStorage({ spaceId: space, did: `did:pkh:eip155:1:${space}`, hooks,
    sql: { db: (resource: string) => remote(space, resource) } } as unknown as TinyCloudWeb);
  return createHomeFeedSource(tcw);
}

let root: Root | undefined;
let peer: HTMLElement | undefined;
let account: string | null = initialSpace;
let source = sourceFor(initialSpace);

function show(screen: "feed" | "chat" = "feed") {
  if (!root) {
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  }
  const feed = createElement(FeedViewEntries, { key: account, realEntries: [], source });
  const content = account === null ? createElement("p", null, "Signed out")
    : screen === "chat" ? createElement("main", null, "Chat") : feed;
  root.render(createElement(MemoryRouter, null,
    createElement(FeedCommentDraftScope, { account, children: createElement(Fragment, null, content,
      peer && account !== null && createPortal(feed, peer)) })));
}

const api = {
  notify() { updates.dispatchEvent(new Event("change")); },
  /** The page-close outbox's entries, read before Home mounts. */
  outbox(): Record<string, string> {
    const entries: Record<string, string> = {};
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index)!;
      if (key.startsWith("tinychat.home.answer-outbox.v1:")) entries[key] = localStorage.getItem(key)!;
    }
    return entries;
  },
  mount() { show(); },
  showChat() { flushSync(() => show("chat")); },
  showPeer(host?: HTMLElement) { peer = host; flushSync(() => show()); },
  signIn(space: string) {
    if (account !== space) source = sourceFor(space);
    account = space;
    flushSync(() => show());
  },
  signOut() { account = null; flushSync(() => show()); },
};

export type OutboxPageApi = typeof api;
(window as unknown as { harness: OutboxPageApi }).harness = api;
