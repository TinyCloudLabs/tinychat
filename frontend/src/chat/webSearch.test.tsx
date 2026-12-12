// TC-1441: chat searches the web only for an account that turned it on, on this device.
import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { TooltipProvider } from "@/components/ui/tooltip";
import { streamAgentChat } from "@/lib/agentChatApi";
import { installDom } from "@/test/dom";
import { WebSearchToggle } from "./WebSearchToggle";
import { readWebSearch, saveWebSearch, WEB_SEARCH_KEY_PREFIX } from "./webSearchSetting";

const realFetch = globalThis.fetch;
let restore: (() => void) | undefined;
let mounted: Root | undefined;
afterEach(() => {
  if (mounted) act(() => mounted!.unmount());
  mounted = undefined;
  restore?.();
  restore = undefined;
  globalThis.fetch = realFetch;
});

const ALICE = "0x00000000000000000000000000000000000A11CE";
const BOB = "0x0000000000000000000000000000000000000B0B";

describe("the setting", () => {
  test("is off until turned on, per account", () => {
    restore = installDom();
    expect(readWebSearch(ALICE)).toBe(false);
    saveWebSearch(ALICE, true);
    expect(readWebSearch(ALICE)).toBe(true);
    expect(readWebSearch(ALICE.toLowerCase())).toBe(true);
    expect(readWebSearch(BOB)).toBe(false);
    saveWebSearch(ALICE, false);
    expect(readWebSearch(ALICE)).toBe(false);
  });

  test("is off when signed out, for an unknown value, or without storage", () => {
    expect(readWebSearch(ALICE)).toBe(false);
    restore = installDom();
    expect(readWebSearch(null)).toBe(false);
    window.localStorage.setItem(`${WEB_SEARCH_KEY_PREFIX}${ALICE.toLowerCase()}`, "true");
    expect(readWebSearch(ALICE)).toBe(false);
  });
});

test("the composer's button shows the setting, turns it on and off, and says where queries go", async () => {
  restore = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  mounted = createRoot(host);
  await act(async () => mounted!.render(<TooltipProvider><WebSearchToggle account={ALICE} /></TooltipProvider>));
  const button = () => host.querySelector<HTMLButtonElement>('button[aria-label="Web search"]')!;
  expect(button().getAttribute("aria-pressed")).toBe("false");
  expect(button().textContent).toContain("outside the private enclave");
  await act(async () => button().click());
  expect(button().getAttribute("aria-pressed")).toBe("true");
  expect(readWebSearch(ALICE)).toBe(true);
  await act(async () => button().click());
  expect(readWebSearch(ALICE)).toBe(false);
});

test("a turn asks for web search only when it is on", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(init!.body as string) as Record<string, unknown>);
    return new Response("data: [DONE]\n\n", { status: 200 });
  }) as typeof fetch;
  for (const webSearch of [undefined, false, true]) {
    for await (const _ of streamAgentChat({ backendUrl: "https://api.test", getToken: () => "t", messages: [{ role: "user", content: "q" }], webSearch })) { /* drain */ }
  }
  expect(bodies.map((body) => body.webSearch)).toEqual([undefined, undefined, true]);
});
