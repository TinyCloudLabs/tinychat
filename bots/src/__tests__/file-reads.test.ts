import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { type GatewayConfig, PINNED_FETCH_URL, PINNED_UPSTREAM, PINNED_WEB_API } from "../config";
import { FILE_ERRORS, FILE_TOOL_NAMES } from "../file-tools";
import { type BudgetSnapshot, type BudgetStore, Gateway } from "../gateway";
import { MeetingDesk } from "../meeting-reads";
import { botIdFor } from "../owner";
import { neverRoute, neverTool, toolAllowed } from "../tool-policy";

const OWNER = `did:pkh:eip155:1:0x${"11".repeat(20)}`;
const BOT = botIdFor(OWNER);
const TOKEN = "2".repeat(64);
const SECRET = "files-secret-32-bytes-minimum-1234";
const CONVERSATION = "d".repeat(32);

const cfg = (): GatewayConfig => ({
  egressRoot: "/egress",
  modelKey: "model-key",
  upstream: PINNED_UPSTREAM,
  models: ["m"],
  maxTokens: 100,
  botDailyTokens: 1000,
  globalDailyTokens: 1500,
  maxBodyBytes: 4096,
  maxResponseBytes: 1024 * 1024,
  connectTimeoutMs: 1000,
  totalTimeoutMs: 5000,
  bodyTimeoutMs: 30_000,
  budgetFile: "/unused",
  web: {
    key: "web-key",
    apiUrl: PINNED_WEB_API,
    botDailySearches: 50,
    botDailyPages: 50,
    globalDailySearches: 100,
    globalDailyPages: 100,
    timeoutMs: 1000,
    fetchUrl: PINNED_FETCH_URL,
    fetchTimeoutMs: 1000,
  },
});

const memoryBudget = (): BudgetStore => {
  let saved: BudgetSnapshot | undefined;
  return { load: () => saved, save: (s) => void (saved = structuredClone(s)) };
};

const rpc = (method: string, params: Record<string, unknown> = {}) =>
  new Request("http://localhost/v1/mcp/app", {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

async function call(gateway: Gateway, name: string, args: Record<string, unknown>) {
  const res = await gateway.handle(BOT, rpc("tools/call", { name, arguments: args }));
  const json = (await res.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
  return { text: json.result.content[0]!.text, isError: json.result.isError === true };
}

let logSpy: { mockRestore(): void };
beforeEach(() => {
  logSpy = spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => logSpy.mockRestore());

describe("bots gateway files read area", () => {
  test("list_vault_files and read_vault_file pass tool-policy and wrap responses as untrusted vault file", async () => {
    for (const name of FILE_TOOL_NAMES) {
      expect(neverTool(name)).toBeUndefined();
      expect(toolAllowed("app", name)).toBe(true);
      expect(toolAllowed("web", name)).toBe(false);
      expect(neverRoute("POST", `/api/internal/bots/main/reads/${name}`)).toBeUndefined();
    }

    const desk = new MeetingDesk({
      backendOrigin: "https://api.test",
      backendCallSecret: SECRET,
      fetch: async () =>
        Response.json({
          ok: true,
          text: JSON.stringify({ files: [{ id: "vf_1", name: "Memo.pdf" }] }),
        }),
    });
    const gateway = new Gateway(cfg(), { store: memoryBudget(), meetings: desk });
    gateway.setToken(BOT, TOKEN);

    const listedRes = await gateway.handle(BOT, rpc("tools/list"));
    const listedJson = (await listedRes.json()) as { result: { tools: Array<{ name: string }> } };
    const toolNames = listedJson.result.tools.map((t) => t.name);
    for (const name of FILE_TOOL_NAMES) expect(toolNames).toContain(name);

    expect(gateway.setReads(BOT, { owner: OWNER, areas: [], conversation: CONVERSATION })).toBe(true);
    expect(await call(gateway, "list_vault_files", {})).toEqual({
      text: FILE_ERRORS.off,
      isError: true,
    });

    expect(gateway.setReads(BOT, { owner: OWNER, areas: ["files"], conversation: CONVERSATION })).toBe(true);
    const okRes = await call(gateway, "read_vault_file", { file: "vf_1" });
    expect(okRes.isError).toBe(false);
    expect(okRes.text).toStartWith("<<<OWNER DATA: vault file.");
    expect(okRes.text).toContain("Memo.pdf");
  });

  test("an invalid request is answered with what to pass, and a backend refusal of the route as unavailable", async () => {
    let answer: () => Response = () => Response.json({ ok: false, error: "invalid", code: "invalid" });
    const desk = new MeetingDesk({ backendOrigin: "https://api.test", backendCallSecret: SECRET, fetch: async () => answer() });
    const gateway = new Gateway(cfg(), { store: memoryBudget(), meetings: desk });
    gateway.setToken(BOT, TOKEN);
    expect(gateway.setReads(BOT, { owner: OWNER, areas: ["files"], conversation: CONVERSATION })).toBe(true);

    expect(await call(gateway, "read_vault_file", { file: "notes.txt" })).toEqual({ text: FILE_ERRORS.invalid, isError: true });
    answer = () => Response.json({ ok: false, error: "invalid" }, { status: 400 });
    expect(await call(gateway, "list_vault_files", { limit: 1.5 })).toEqual({ text: FILE_ERRORS.invalid, isError: true });
    answer = () => Response.json({ error: "forbidden" }, { status: 403 });
    expect(await call(gateway, "list_vault_files", {})).toEqual({ text: FILE_ERRORS.unavailable, isError: true });
  });
});
