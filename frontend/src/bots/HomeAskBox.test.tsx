import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { installDom } from "@/test/dom";
import type { BotsApi } from "./botsApi";
import { BotsError } from "./botsApi";
import { HomeAskBox } from "./HomeAskBox";

let restore: (() => void) | undefined;
let mounted: Root | undefined;
// Unmount before removing the DOM: a live root keeps React scheduling against a window that later tests no longer have.
afterEach(() => {
  if (mounted) act(() => mounted!.unmount());
  mounted = undefined;
  restore?.();
  restore = undefined;
});

function api(status: () => Promise<{ enabled: boolean }>, messages: BotsApi["listMainMessages"] = async () => []): BotsApi {
  return {
    getBotsStatus: status,
    listMainMessages: messages,
    sendToMain: async () => {},
  };
}

async function render(client: BotsApi) {
  restore = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted = root;
  await act(async () => root.render(<HomeAskBox api={client} />));
  await act(async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); });
  return host;
}

test("the ask box renders nothing for an account without tiny bots", async () => {
  expect((await render(api(async () => ({ enabled: false })))).innerHTML).toBe("");
});

test("the ask box renders nothing when the status call fails", async () => {
  expect((await render(api(async () => { throw new Error("offline"); }))).innerHTML).toBe("");
});

test("an enabled account sees the ask box with Main's chip", async () => {
  const host = await render(api(async () => ({ enabled: true })));
  expect(host.querySelector("textarea")?.getAttribute("placeholder")).toBe("What do you want done?");
  expect(host.querySelector('button[aria-label="Open TrustBot\'s chat"]')).not.toBeNull();
});

test("an enabled account whose Main chat does not answer sees no ask box", async () => {
  const host = await render(api(async () => ({ enabled: true }), async () => { throw new Error("bot_unavailable"); }));
  expect(host.innerHTML).toBe("");
});

test("an account whose old erase is still running sees one calm line where the ask box would be", async () => {
  const host = await render(api(async () => ({ enabled: true }), async () => { throw new BotsError("account_erasing"); }));
  expect(host.textContent).toBe("Your previous account is still being erased. This can take up to an hour.");
  expect(host.querySelector("textarea")).toBeNull();
});

test("any other failure still shows nothing", async () => {
  const host = await render(api(async () => ({ enabled: true }), async () => { throw new BotsError("failed"); }));
  expect(host.innerHTML).toBe("");
});

test("clicking the agent chip switches to a connected Feed agent (e.g. @Sugiyama) and sends directly to it", async () => {
  restore = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted = root;

  const sentToFeed: Array<{ agentId: string; text: string }> = [];
  const sentToMain: string[] = [];
  const client: BotsApi = {
    getBotsStatus: async () => ({ enabled: true }),
    listMainMessages: async () => [],
    sendToMain: async (text) => { sentToMain.push(text); },
  } as unknown as BotsApi;

  const feedAgents = [
    {
      agentId: "sugiyama",
      label: "Sugiyama",
      outputResource: "xyz.tinycloud.tinychat/feed/feed_output_sugiyama",
      responseResource: "xyz.tinycloud.tinychat/feed/feed_responses_sugiyama",
    },
    {
      agentId: "holden",
      label: "Holden",
      outputResource: "xyz.tinycloud.tinychat/feed/feed_output_holden",
      responseResource: "xyz.tinycloud.tinychat/feed/feed_responses_holden",
    },
  ];

  await act(async () =>
    root.render(
      <HomeAskBox
        api={client}
        feedAgents={feedAgents}
        activeFeedAgentId="sugiyama"
        activeFeedAgentLabel="Sugiyama"
        onSendToFeedAgent={async (agent, text) => {
          sentToFeed.push({ agentId: agent.agentId, text });
        }}
      />,
    ),
  );
  await act(async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); });

  const picker = host.querySelector<HTMLButtonElement>("[data-ask-agent-picker]")!;
  expect(picker).not.toBeNull();
  expect(picker.textContent).toContain("@TrustBot");

  await act(async () => picker.click());
  const menu = host.querySelector("[data-ask-agent-menu]")!;
  expect(menu).not.toBeNull();
  const sugiyamaOption = menu.querySelector<HTMLButtonElement>('[data-ask-agent-option="feed:sugiyama"]')!;
  expect(sugiyamaOption.textContent).toContain("@Sugiyama");
  expect(sugiyamaOption.textContent).toContain("Feed agent");

  await act(async () => sugiyamaOption.click());
  expect(host.querySelector("[data-ask-agent-picker]")?.textContent).toContain("@Sugiyama");
  expect(host.querySelector("textarea")?.getAttribute("placeholder")).toBe("Message @Sugiyama…");

  const box = host.querySelector<HTMLTextAreaElement>("textarea")!;
  await act(async () => {
    box.focus();
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(
      box,
      "Wire in my Google Calendar for morning meetings.",
    );
    box.dispatchEvent(new KeyboardEvent("keyup", { key: "a", bubbles: true }));
  });
  await act(async () => {
    host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
  });
  await act(async () => { await Promise.resolve(); });

  expect(sentToMain).toEqual([]);
  expect(sentToFeed).toEqual([
    { agentId: "sugiyama", text: "Wire in my Google Calendar for morning meetings." },
  ]);
  expect(host.querySelector('[data-ask-status="ok"]')?.textContent).toContain("Sent to @Sugiyama");
});

test("Main's first read starts beside the status check, and the box still waits for both", async () => {
  let answerStatus: (value: { enabled: boolean }) => void = () => {};
  let answerRead: (value: []) => void = () => {};
  let readStarted = false;
  const status = () => new Promise<{ enabled: boolean }>((resolve) => { answerStatus = resolve; });
  const messages = () => { readStarted = true; return new Promise<[]>((resolve) => { answerRead = resolve; }); };
  const host = await render(api(status, messages as BotsApi["listMainMessages"]));
  // Status not answered yet, and the read is already out.
  expect(readStarted).toBe(true);
  expect(host.querySelector("textarea")).toBeNull();
  await act(async () => { answerStatus({ enabled: true }); for (let i = 0; i < 4; i++) await Promise.resolve(); });
  expect(host.querySelector("textarea")).toBeNull();
  await act(async () => { answerRead([]); for (let i = 0; i < 4; i++) await Promise.resolve(); });
  expect(host.querySelector("textarea")?.getAttribute("placeholder")).toBe("What do you want done?");
});

test("a disabled account's early read is dropped quietly: nothing shows, nothing is thrown", async () => {
  const host = await render(api(async () => ({ enabled: false }), async () => { throw new BotsError("failed"); }));
  expect(host.innerHTML).toBe("");
});
