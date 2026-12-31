import { expect, spyOn, test } from "bun:test";
import { getAppSessionStore } from "@/lib/androidSessionStore";
import { installDom } from "@/test/dom";
import { requestFeedPosts } from "./feedPostsApi";

const address = "0x" + "22".repeat(20);
const owner = `did:pkh:eip155:1:${address}`;

test("Private Feed posts opt into structured report responses on reads and writes", async () => {
  const restore = installDom({});
  const transport = spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ posts: [], rules: [] }));
  try {
    getAppSessionStore().setSession("fixture-token", 3600, address);
    const signal = new AbortController().signal;
    await requestFeedPosts(owner, signal);
    await requestFeedPosts(owner, signal, { action: "dismiss", id: "2".repeat(32) });
    expect(transport.mock.calls.map(([url, init]) => ({
      path: new URL(String(url)).pathname,
      method: init?.method,
      accept: new Headers(init?.headers).get("accept"),
    }))).toEqual(["GET", "PUT"].map(method => ({
      path: "/api/bots/main/feed-posts",
      method,
      accept: "application/vnd.tinycloud.feed-posts.v2+json",
    })));
  } finally {
    transport.mockRestore();
    restore();
  }
});
