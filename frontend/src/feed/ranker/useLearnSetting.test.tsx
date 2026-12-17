import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { clearAccountSignOutStorage } from "@/lib/accountSignOutStorage";
import { installDom } from "@/test/dom";
import { sqliteFeedDatabase } from "@/test/sqliteFeedDatabase.fixture";
import { learn } from "./learn";
import { readCachedLearnedOrder, readCachedLearnSetting, writeCachedLearnedOrder, writeCachedLearnSetting } from "./learnedCache";
import { readLearnSetting, saveLearnSetting } from "./store";
import { useLearnSetting, type LearnSetting } from "./useLearnSetting";

const values = new Map<string, string>();
const storage = {
  get length() { return values.size; },
  key: (index: number) => [...values.keys()][index] ?? null,
  getItem: (key: string) => values.get(key) ?? null,
  setItem: (key: string, value: string) => { values.set(key, value); },
  removeItem: (key: string) => { values.delete(key); },
  clear: () => values.clear(),
} as Storage;

const did = "did:pkh:eip155:1:0xAbC";
function account() {
  const db = sqliteFeedDatabase();
  return { db, tcw: { did, spaceId: "space", sql: { db: () => db } } as unknown as TinyCloudWeb };
}

describe("useLearnSetting", () => {
  let restore: (() => void) | undefined;
  let root: Root | undefined;
  beforeEach(() => { values.clear(); restore = installDom({ localStorage: storage }); });
  afterEach(async () => {
    await act(async () => root?.unmount());
    restore?.();
    root = restore = undefined;
  });
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });

  async function render(tcw: TinyCloudWeb | null, enabled = true) {
    const seen: (LearnSetting | null)[] = [];
    function Probe() {
      seen.push(useLearnSetting(tcw, enabled));
      return null;
    }
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<Probe />));
    return seen;
  }

  test("is off until the owner turns it on, and the choice is kept in their space", async () => {
    const { db, tcw } = account();
    const seen = await render(tcw);
    await settle();
    expect(seen.map((setting) => setting?.on)).not.toContain(true);
    expect(await readLearnSetting(db)).toBe(false);

    await act(async () => { await seen.at(-1)!.set(true); });
    expect(seen.at(-1)!.on).toBe(true);
    expect(await readLearnSetting(db)).toBe(true);
    expect(readCachedLearnSetting(tcw)).toBe(true);
  });

  test("turning it off removes the device's copy of the learned order", async () => {
    const { db, tcw } = account();
    await saveLearnSetting(db, true, 1);
    writeCachedLearnSetting(tcw, true);
    writeCachedLearnedOrder(tcw, { state: learn([], 1), firstLooks: new Map() });
    const seen = await render(tcw);
    expect(seen[0]!.on).toBe(true);
    await settle();
    await act(async () => { await seen.at(-1)!.set(false); });
    expect(seen.at(-1)!.on).toBe(false);
    expect(await readLearnSetting(db)).toBe(false);
    expect(readCachedLearnedOrder(tcw)).toBeNull();
  });

  test("follows a choice made on another device", async () => {
    const { db, tcw } = account();
    await saveLearnSetting(db, true, 1);
    const seen = await render(tcw);
    expect(seen[0]!.on).toBe(false);
    await settle();
    expect(seen.at(-1)!.on).toBe(true);
  });

  test("changes nothing when the choice cannot be saved", async () => {
    const { db, tcw } = account();
    const seen = await render(tcw);
    await settle();
    db.batch = (async () => ({ ok: false, error: { message: "offline" } })) as never;
    let failed = false;
    await act(async () => { await seen.at(-1)!.set(true).catch(() => { failed = true; }); });
    expect(failed).toBe(true);
    expect(seen.at(-1)!.on).toBe(false);
    expect(readCachedLearnSetting(tcw)).toBe(false);
  });

  test("sign-out clears the device's copy of the choice", async () => {
    const { tcw } = account();
    writeCachedLearnSetting(tcw, true);
    clearAccountSignOutStorage(did, "0xabc");
    expect([...values.keys()]).toEqual([]);
  });

  test("has nothing to offer signed out, where the Feed has no For you, or where no copy is kept", async () => {
    expect((await render(null)).at(-1)).toBeNull();
    await act(async () => root?.unmount());
    expect((await render(account().tcw, false)).at(-1)).toBeNull();
    await act(async () => root?.unmount());
    expect((await render({ ...account().tcw, spaceId: undefined } as never)).at(-1)).toBeNull();
  });
});
