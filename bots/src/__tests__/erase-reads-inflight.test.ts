// Account erase (TC-4416): a meeting read that is waiting on the backend when the owner's bots are erased answers
// nothing and leaves no mark behind; a later setting from the supervisor works again. The revocation marker's
// temporary file goes with the marker.
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type GatewayConfig, PINNED_FETCH_URL, PINNED_UPSTREAM, PINNED_WEB_API } from "../config";
import { type BudgetSnapshot, type BudgetStore, Gateway, type UpstreamFetch } from "../gateway";
import { removeHistoryRevocation, saveHistoryRevocation } from "../history";
import { botLayout } from "../layout";
import { type HeldStore, MeetingDesk, READ_ERRORS } from "../meeting-reads";
import { botIdFor } from "../owner";

const OWNER = `did:pkh:eip155:1:0x${"ab".repeat(20)}`;
const BOT = botIdFor(OWNER);
const TOKEN = "1".repeat(64);
const CONVERSATION = "c".repeat(32);

const cfg = (): GatewayConfig => ({
  egressRoot: "/egress", modelKey: "model-key", upstream: PINNED_UPSTREAM, models: ["m"], maxTokens: 100, botDailyTokens: 1000,
  globalDailyTokens: 1500, maxBodyBytes: 4096, maxResponseBytes: 1024 * 1024, connectTimeoutMs: 1000, totalTimeoutMs: 5000,
  bodyTimeoutMs: 30_000, budgetFile: "/unused",
  web: { key: "web-key", apiUrl: PINNED_WEB_API, botDailySearches: 50, botDailyPages: 50, globalDailySearches: 100, globalDailyPages: 100, timeoutMs: 1000, fetchUrl: PINNED_FETCH_URL, fetchTimeoutMs: 1000 },
});

const memoryBudget = (): BudgetStore => {
  let saved: BudgetSnapshot | undefined;
  return { load: () => saved, save: snapshot => void (saved = structuredClone(snapshot)) };
};

const memoryHeld = (): HeldStore & { saved?: Record<string, string> } => {
  const store = {
    saved: undefined as Record<string, string> | undefined,
    load: () => store.saved,
    save(marks: Record<string, string>) { store.saved = { ...marks }; },
  };
  return store;
};

/** A backend whose answer is held until the test releases it: the read is "in flight" while the erase runs. */
function setup() {
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  const { promise: asked, resolve: reached } = Promise.withResolvers<void>();
  const send: UpstreamFetch = async () => {
    reached();
    await gate;
    return Response.json({ ok: true, text: "Retrieved 1 meeting. [M1:S] We ship Friday." });
  };
  const held = memoryHeld();
  const meetings = new MeetingDesk({ backendOrigin: "https://api.test", backendCallSecret: "s".repeat(48), store: held, fetch: send });
  const gateway = new Gateway(cfg(), { store: memoryBudget(), meetings });
  gateway.setToken(BOT, TOKEN);
  return { gateway, held, release, asked };
}

const read = async (gateway: Gateway) => {
  const response = await gateway.handle(BOT, new Request("http://localhost/v1/mcp/app", {
    method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "tinycloud_read_meeting", arguments: { focus: "summary" } } }),
  }));
  const body: { result: { content: Array<{ text: string }>; isError?: boolean } } = await response.json();
  return { text: body.result.content[0]!.text, isError: body.result.isError === true };
};

let spy: { mockRestore(): void };
beforeEach(() => {
  spy = spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => spy.mockRestore());

describe("an erase while a meeting read waits on the backend", () => {
  test("the read answers with the fixed refusal and the held file stays without the bot", async () => {
    const { gateway, held, release, asked } = setup();
    expect(gateway.setReads(BOT, { areas: ["meetings"], owner: OWNER, conversation: CONVERSATION })).toBe(true);
    const pending = read(gateway);
    await asked;
    expect(gateway.eraseBots([BOT])).toBe(true);
    release();
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.text).toBe(READ_ERRORS.unavailable);
    expect(result.text).not.toContain("ship Friday");
    expect(held.saved ?? {}).toEqual({});
  });

  test("a read that is not erased is marked and answers", async () => {
    const { gateway, held, release, asked } = setup();
    gateway.setReads(BOT, { areas: ["meetings"], owner: OWNER, conversation: CONVERSATION });
    const pending = read(gateway);
    await asked;
    release();
    expect((await pending).text).toContain("We ship Friday.");
    expect(held.saved).toEqual({ [BOT]: CONVERSATION });
  });

  test("after the erase the supervisor's next setting makes reads work again", async () => {
    const { gateway, held, release, asked } = setup();
    gateway.setReads(BOT, { areas: ["meetings"], owner: OWNER, conversation: CONVERSATION });
    expect(gateway.eraseBots([BOT])).toBe(true);
    gateway.setToken(BOT, TOKEN);
    expect(gateway.setReads(BOT, { areas: ["meetings"], owner: OWNER, conversation: CONVERSATION })).toBe(true);
    const pending = read(gateway);
    await asked;
    release();
    expect((await pending).text).toContain("We ship Friday.");
    expect(held.saved).toEqual({ [BOT]: CONVERSATION });
  });
});

describe("the history revocation marker", () => {
  const tmp = mkdtempSync(join(tmpdir(), "erase-revocation-"));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  test("goes with the temporary file a save that stopped part-way leaves", () => {
    const layout = botLayout("c".repeat(64), { dataRoot: join(tmp, "data"), runRoot: join(tmp, "run"), egressRoot: join(tmp, "egress") });
    const marker = `${layout.dataDir}.history-revocation.json`;
    saveHistoryRevocation(layout, { validUntil: 1, grant: { cid: "bafy-grant", revision: 1, kind: "revoke" }, revoked: true });
    writeFileSync(`${marker}.new`, "{}");
    expect(existsSync(marker)).toBe(true);
    removeHistoryRevocation(layout);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(`${marker}.new`)).toBe(false);
  });
});
