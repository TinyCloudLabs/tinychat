// Listing stored history grants (TC-3325): Main's by one pattern, other bots' by another, never one entry by both.
import { describe, expect, test } from "bun:test";
import type { TinyCloudNode } from "@tinycloud/node-sdk";
import { BotHistory } from "../bot-history";

const privateKey = `0x${"11".repeat(32)}` as const;
const host = "http://127.0.0.1:9137";
const A = `0x${"a".repeat(40)}`;
const B = `0x${"b".repeat(40)}`;
const K1 = "1".repeat(32);
const K2 = "2".repeat(32);
const G = "bot-history/grants/";

/** What is stored, in every shape worth telling apart. */
const stored = (prefix = "") => [
  `${prefix}${G}${A}`, // Main's, for A
  `${prefix}${G}${A}/${K1}`, // another bot of A's
  `${prefix}${G}${B}/${K2}`, // a bot of B's; B has no grant for Main
  `${prefix}${G}${A}/main`, // never written this way; neither pattern may take it
  `${prefix}${G}${A}/${K1.replace(/1/g, "A")}`, // not a key
  `${prefix}${G}${A}/${K2}/extra`, // deeper than a bot's entry
  `${prefix}${G}0xnotanaddress/${K1}`,
  `${prefix}${G}${A.toUpperCase().replace("0X", "0x")}`, // not how an address is stored
];

/** A backend node that only lists, in pages. Nothing leaves the process. */
function listing(keys: string[], options: { pageSize?: number; cutShort?: boolean } = {}) {
  const asked: Array<{ prefix: string; cursor?: string }> = [];
  const node = {
    kv: {
      list: async (request: { prefix: string; cursor?: string }) => {
        asked.push(request);
        const all = keys.filter(key => key.includes(request.prefix));
        const start = request.cursor ? Number(request.cursor) : 0;
        const size = options.pageSize ?? all.length;
        const page = all.slice(start, start + size);
        if (options.cutShort) return { ok: true, data: { keys: page, truncated: true } };
        return { ok: true, data: start + size < all.length ? { keys: page, truncated: true, nextCursor: String(start + size) } : { keys: page } };
      },
    },
  } as unknown as TinyCloudNode;
  return { asked, history: new BotHistory(node, privateKey, host) };
}

describe("listing stored history grants", () => {
  test("owners are those with a grant for Main, and an entry for another bot is never an owner", async () => {
    const { history } = listing(stored());
    expect(await history.owners()).toEqual([A]);
  });

  test("other bots' grants are found by owner and key, and Main's entry is never one of them", async () => {
    const { history } = listing(stored());
    expect(await history.siblingGrants()).toEqual([{ address: A, key: K1 }, { address: B, key: K2 }]);
  });

  test("both hold when the store returns keys with something in front of them", async () => {
    const { history } = listing(stored("tinycloud:pkh:eip155:1:0xabc:backend/kv/"));
    expect(await history.owners()).toEqual([A]);
    expect(await history.siblingGrants()).toEqual([{ address: A, key: K1 }, { address: B, key: K2 }]);
  });

  test("both read every page", async () => {
    for (const pageSize of [1, 2, 3]) {
      const { asked, history } = listing(stored(), { pageSize });
      expect([pageSize, await history.owners()]).toEqual([pageSize, [A]]);
      expect([pageSize, await history.siblingGrants()]).toEqual([pageSize, [{ address: A, key: K1 }, { address: B, key: K2 }]]);
      expect(asked.every(request => request.prefix === G)).toBe(true);
    }
  });

  test("a listing that is cut short with no way to continue is an error for both, never a shorter list", async () => {
    const { history } = listing(stored(), { pageSize: 2, cutShort: true });
    await expect(history.owners()).rejects.toThrow("history_owner_pagination_unavailable");
    await expect(history.siblingGrants()).rejects.toThrow("history_owner_pagination_unavailable");
  });
});
