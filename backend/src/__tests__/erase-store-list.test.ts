import { describe, expect, test } from "bun:test";
import type { TinyCloudNode } from "@tinycloud/node-sdk";
import { BackendStorageLane } from "../services/backend-storage-lane.js";
import { createNodeEraseKv } from "../services/erase-store.js";

type Page = { keys: string[]; nextCursor?: string; truncated?: boolean };

/** A node whose list answers from `pages`, one per call, keyed by the cursor it is given. */
function kvOver(pages: (cursor: string | undefined) => Page) {
  const node = {
    kv: { list: async (options: { prefix: string; cursor?: string }) => ({ ok: true, data: pages(options.cursor) }) },
  } as unknown as TinyCloudNode;
  return createNodeEraseKv(node, new BackendStorageLane());
}

describe("the erase's key listing", () => {
  test("follows every page of a long prefix, with no cap on the page count", async () => {
    const total = 450;
    const kv = kvOver((cursor) => {
      const index = cursor === undefined ? 0 : Number(cursor);
      return { keys: [`erased/0x${index}`], ...(index + 1 < total ? { nextCursor: String(index + 1) } : {}) };
    });
    const keys = await kv.list("erased/");
    expect(keys).toHaveLength(total);
    expect(keys[total - 1]).toBe(`erased/0x${total - 1}`);
  });

  test("a cursor that comes back is a loop and fails closed, as does a truncated page with no cursor", async () => {
    const looping = kvOver((cursor) => ({ keys: ["erased/0xa"], nextCursor: cursor === undefined ? "c1" : cursor === "c1" ? "c2" : "c1" }));
    await expect(looping.list("erased/")).rejects.toThrow("erase_listing_truncated");
    const truncated = kvOver(() => ({ keys: ["erased/0xa"], truncated: true }));
    await expect(truncated.list("erased/")).rejects.toThrow("erase_listing_truncated");
  });
});
