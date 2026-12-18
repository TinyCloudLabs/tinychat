import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { createDefaultFeedPolicy } from "@/feed/adaptive/parse";
import { getAppSessionStore } from "@/lib/androidSessionStore";
import { installDom } from "@/test/dom";
import { MAIN_BOT } from "./BotAvatar";
import { BotPanel } from "./BotPanel";

const task = {
  id: "c".repeat(32), prompt: "Which proposals need a decision?", time: "07:00", cadence: "weekdays", zone: "America/New_York",
  state: "scheduled", nextAt: Date.parse("2026-12-17T12:00Z"), result: { at: 1, text: "PRIVATE BRIEF CONTENT" },
};
let root: Root;
let host: HTMLDivElement;
let restore: () => void;
let originalFetch: typeof fetch;
let adaptive: string | undefined;
let requests: RequestInit[];
let queries: { sql: string; signal: AbortSignal; redactErrors: boolean }[];
let respond: () => Promise<Response>;
let stored: () => Promise<unknown>;
const owner = {
  did: "did:pkh:eip155:1:0xabc", spaceId: "owner-space",
  sql: { db: () => ({
    query: (sql: string, _params: unknown, options: { signal: AbortSignal; redactErrors: boolean }) => {
      queries.push({ sql, ...options });
      return stored();
    },
  }) },
} as unknown as TinyCloudWeb;

beforeEach(() => {
  adaptive = process.env.VITE_ADAPTIVE_FEED;
  process.env.VITE_ADAPTIVE_FEED = "true";
  restore = installDom({ localStorage: undefined });
  getAppSessionStore().setSession("test-token", 600, "0xABC");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  originalFetch = globalThis.fetch;
  requests = [];
  queries = [];
  respond = async () => Response.json({ tasks: [task] });
  stored = async () => ({
    ok: true, data: { rows: [[JSON.stringify(createDefaultFeedPolicy()), "Prioritize <b>contracts</b>", "123", "today"]] },
  });
  globalThis.fetch = (async (input, init) => {
    if (!String(input).endsWith("/api/bots/main/feed-tasks")) return new Response(null, { status: 404 });
    requests.push(init!);
    return respond();
  }) as typeof fetch;
});

afterEach(() => {
  act(() => root.unmount());
  globalThis.fetch = originalFetch;
  if (adaptive === undefined) delete process.env.VITE_ADAPTIVE_FEED;
  else process.env.VITE_ADAPTIVE_FEED = adaptive;
  restore();
});

async function render(key = "main", confidential = true, tcw = owner) {
  const bot = { key, name: MAIN_BOT.name, private: confidential, face: MAIN_BOT };
  await act(async () => root.render(<BotPanel bot={bot} activity={[]} awake={false} tcw={tcw} feedAccess="on" />));
}

function toggle() {
  const button = Array.from(host.querySelectorAll("button")).find(item => item.textContent === "Advanced");
  if (!button) throw new Error("Missing Advanced disclosure");
  return button;
}

async function click() {
  await act(async () => toggle().click());
  await act(async () => { await import("./BotAdvanced"); });
}

test("Advanced reads only on expansion, shows the saved Feed prompt and schedule but excludes the brief", async () => {
  await render();
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  expect(requests).toHaveLength(0);
  expect(queries).toHaveLength(0);
  await click();
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
  expect(requests.map(request => request.method)).toEqual(["GET"]);
  expect(queries).toHaveLength(1);
  expect(queries[0].sql).toMatch(/^SELECT .* FROM feed_policy/);
  expect(queries[0].redactErrors).toBe(true);
  expect(host.textContent).toContain("TinyCloud One assistant");
  expect(host.textContent).toContain("Outside agents can send cards");
  expect(host.textContent).toContain("main.md");
  expect(host.textContent).toContain("Feed and chats · Allowed");
  expect(host.textContent).toContain("Prioritize <b>contracts</b>");
  expect(host.querySelector("b")).toBeNull();
  expect(host.textContent).toContain(task.prompt);
  expect(host.textContent).toContain("Weekdays · 07:00 · America/New_York");
  expect(host.querySelector("time")?.dateTime).toBe(new Date(task.nextAt).toISOString());
  expect(host.textContent).not.toContain(task.result.text);
  await click();
  expect(host.textContent).not.toContain(task.prompt);
});

test("Advanced distinguishes meeting prep from Feed reviews without exposing either result", async () => {
  const prep = { ...task, id: "b".repeat(32), meetingQuery: "Atlas rollout", prompt: "Find open questions", state: "access", nextAt: null };
  respond = async () => Response.json({ tasks: [prep, { ...task, state: "access", nextAt: null }] });
  await render();
  await click();
  const [meeting, feed] = host.querySelectorAll("li");
  expect(meeting?.textContent).toContain("Meeting prep · Atlas rollout");
  expect(meeting?.textContent).toContain("Needs Meetings access");
  expect(meeting?.textContent).not.toContain("Feed and chats");
  expect(feed?.textContent).toContain("Needs Feed and chats access");
  expect(host.textContent).not.toContain(task.result.text);
});

test("additional and regular assistants cannot read the primary assistant’s Feed settings", async () => {
  for (const [key, confidential] of [["additional", true], ["second", false], ["main", false]] as const) {
    await render(key, confidential);
    await click();
    expect(host.textContent).toContain(key === "main" ? "main.md" : "sibling.md");
    expect(host.textContent).not.toContain("Feed and chats · Allowed");
    expect(host.textContent).not.toContain("Feed instructions");
    if (!confidential) expect(host.textContent).toContain("Regular");
    if (key !== "main") expect(host.textContent).toContain("doesn’t inherit");
  }
  expect(requests).toHaveLength(0);
  expect(queries).toHaveLength(0);
});

test("closing or changing owner cancels pending reads and discards late private data", async () => {
  let complete!: (value: Response) => void;
  respond = () => new Promise(resolve => { complete = resolve; });
  stored = () => new Promise(() => {});
  await render();
  await click();
  await click();
  expect(requests[0].signal?.aborted).toBe(true);
  expect(queries[0].signal.aborted).toBe(true);
  await click();
  await render("main", true, { ...owner, did: "did:pkh:eip155:1:0xdef" } as TinyCloudWeb);
  expect(requests[1].signal?.aborted).toBe(true);
  expect(queries[1].signal.aborted).toBe(true);
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  await act(async () => complete(Response.json({ tasks: [task] })));
  expect(host.textContent).not.toContain(task.prompt);
});

test("unavailable schedules and failed reads never masquerade as an empty setup or leak errors", async () => {
  respond = async () => new Response(null, { status: 404 });
  stored = async () => { throw new Error("sensitive details"); };
  await render();
  await click();
  expect(host.textContent).toContain("Schedules unavailable");
  expect(host.textContent).toContain("Couldn’t load your saved instructions");
  expect(host.textContent).not.toContain("sensitive details");
  expect(host.textContent).not.toContain("No briefs scheduled");
  await click();
  respond = async () => Response.json({ tasks: [] });
  stored = async () => ({ ok: true, data: { rows: [] } });
  await click();
  expect(host.textContent).toContain("No briefs scheduled");
  expect(host.textContent).toContain("No instructions saved");
});

test("an additional bot reports its archive preference separately from working state", async () => {
  const bot = { key: "a".repeat(32), name: "Research", private: true, face: MAIN_BOT };
  await render(bot.key);
  await click();
  expect(host.textContent).toContain("wasn’t selected at setup");
  await act(async () => root.render(<BotPanel bot={{ ...bot, archiveHistory: true }} activity={[]} awake={false} tcw={owner} />));
  expect(host.textContent).toContain("was selected at setup");
  expect(host.textContent).toContain("active history permission");
  expect(host.textContent).toContain("resume recent work");
  expect(host.textContent).toContain("separate from the bot’s working files");
  expect(requests).toHaveLength(0);
  expect(queries).toHaveLength(0);
});
