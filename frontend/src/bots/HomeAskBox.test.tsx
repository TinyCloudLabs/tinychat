import { afterEach, expect, spyOn, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import { installDom } from "@/test/dom";
import { __resetStorageStatusForTests, endStorageAccountSession } from "@/lib/storageStatus";
import * as sheet from "../components/ui/responsive-sheet";
import type { BotsApi } from "./botsApi";
import { BotsError } from "./botsApi";
import { HomeAskBox } from "./HomeAskBox";
import { MAIN_BOT } from "./BotAvatar";
import { botsNavStore } from "./botsNav";
import { readPendingMainDraft, setPendingMainDraft } from "./mainBotBridge";

let restore: (() => void) | undefined;
let mounted: Root | undefined;
// Unmount before removing the DOM: a live root keeps React scheduling against a window that later tests no longer have.
afterEach(() => {
  if (mounted) act(() => mounted!.unmount());
  mounted = undefined;
  botsNavStore.set(null);
  __resetStorageStatusForTests();
  restore?.();
  restore = undefined;
});

async function typeDraft(box: HTMLTextAreaElement, value: string) {
  await act(async () => {
    box.focus();
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(box, value);
    box.dispatchEvent(new KeyboardEvent("keyup", { key: "a", bubbles: true }));
  });
}

async function pickAgent(host: HTMLElement, id: string) {
  await act(async () => host.querySelector<HTMLButtonElement>("[data-ask-agent-picker]")!.click());
  await act(async () => host.querySelector<HTMLButtonElement>(`[data-ask-agent-option="${id}"]`)!.click());
}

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
  await typeDraft(host.querySelector("textarea")!, "Only for Main");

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
  expect(box.value).toBe("");
  await typeDraft(box, "Wire in my Google Calendar for morning meetings.");
  await act(async () => {
    host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
  });
  await act(async () => { await Promise.resolve(); });

  expect(sentToMain).toEqual([]);
  expect(sentToFeed).toEqual([
    { agentId: "sugiyama", text: "Wire in my Google Calendar for morning meetings." },
  ]);
  expect(host.querySelector('[data-ask-status="ok"]')?.textContent).toContain("Sent to @Sugiyama");
  expect(box.value).toBe("");
  await pickAgent(host, "bot:main");
  expect(host.querySelector("textarea")?.value).toBe("Only for Main");
});

const agent = { agentId: "example", label: "Example", outputResource: "out", responseResource: "in" };

async function draftHome(send: (text: string) => Promise<void>) {
  restore = installDom();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted = root;
  const account = "did:key:example";
  const client = api(async () => ({ enabled: true }));
  const show = async (did = account, spaceId = "test") => {
    const tcw = { did, spaceId } as unknown as TinyCloudWeb;
    await act(async () => root.render(
      <MemoryRouter>
        <HomeAskBox api={client} tcw={tcw} feedAgents={[agent]} onSendToFeedAgent={(_, text) => send(text)} />
      </MemoryRouter>,
    ));
  };
  const leave = () => act(async () => root.render(null));
  const field = () => host.querySelector("textarea")!;
  const submit = () => act(async () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
  window.localStorage.setItem(`tinychat:home-ask-agent:v1:${account}`, "feed:example");
  return { host, account, show, leave, field, submit };
}

test("a remembered Feed agent never inherits a Main draft or clears newer edits after returning Home", async () => {
  const delivery = Promise.withResolvers<void>();
  const sent: string[] = [];
  const { host, account, show, leave, field, submit } = await draftHome(async text => {
    sent.push(text);
    await delivery.promise;
  });
  setPendingMainDraft(account, "Private draft");
  await show();
  expect(host.querySelector("[data-ask-agent-picker]")?.textContent).toContain("@Example");
  expect(field().value).toBe("");
  await typeDraft(field(), "For Example");
  await submit();
  await leave();
  await show();
  expect(field().value).toBe("For Example");
  expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
  await typeDraft(field(), "Another thought");
  await pickAgent(host, "bot:main");
  expect(field().value).toBe("Private draft");
  await act(async () => delivery.resolve());
  expect(readPendingMainDraft(account)).toBe("Private draft");
  expect(host.querySelector("[data-ask-status]")).toBeNull();
  await pickAgent(host, "feed:example");
  expect(field().value).toBe("Another thought");
  expect(sent).toEqual(["For Example"]);
});

test("delivery while away from Home retains failed drafts and clears a successful retry", async () => {
  let delivery = Promise.withResolvers<void>();
  const { show, leave, field, submit } = await draftHome(() => delivery.promise);
  await show();
  await typeDraft(field(), "Retry this");
  await submit();
  await leave();
  await act(async () => delivery.reject(new Error("offline")));
  await show();
  expect(field().value).toBe("Retry this");
  delivery = Promise.withResolvers<void>();
  await submit();
  await leave();
  await act(async () => delivery.resolve());
  await show();
  expect(field().value).toBe("");
});

test("Feed and sibling drafts survive navigation only within the same account, space and session", async () => {
  const { account, host, show, leave, field } = await draftHome(async () => {});
  botsNavStore.set({
    ownerDid: account,
    bots: [{ key: "example", name: "Sibling", face: MAIN_BOT }],
    selected: "main", chatShown: false, chats: null,
    newBot: { enabled: false, counter: null, reason: null, open: () => {} },
  });
  await show();
  await typeDraft(field(), "For the Feed agent");
  await pickAgent(host, "bot:example");
  expect(field().value).toBe("");
  await typeDraft(field(), "For the sibling");
  await pickAgent(host, "bot:main");
  await leave();
  await show(account, "another-space");
  await pickAgent(host, "bot:example");
  expect(field().value).toBe("");
  await pickAgent(host, "feed:example");
  expect(field().value).toBe("");
  await show("did:key:other");
  await pickAgent(host, "feed:example");
  expect(field().value).toBe("");
  await show();
  expect(field().value).toBe("For the Feed agent");
  await pickAgent(host, "bot:example");
  expect(field().value).toBe("For the sibling");
  await leave();
  endStorageAccountSession();
  await show();
  expect(field().value).toBe("");
  await pickAgent(host, "feed:example");
  expect(field().value).toBe("");
});

test("Classic Chat always sends to Main when the Feed composer has a different recipient", async () => {
  // Keep the dialog body inline since Radix portals do not attach in happy-dom.
  const dialog = spyOn(sheet, "ResponsiveSheet").mockImplementation(({ open, children, footer }) =>
    open ? <div role="dialog">{children}{footer}</div> : <></>);
  try {
    const sentToMain: string[] = [];
    const sentToFeed: string[] = [];
    const client = api(async () => ({ enabled: true }));
    client.sendToMain = async (text) => { sentToMain.push(text); };
    const host = await render(client);
    await act(async () => mounted!.render(
      <HomeAskBox api={client} feedAgents={[agent]}
        onSendToFeedAgent={async (_, text) => { sentToFeed.push(text); throw new Error("offline"); }} />,
    ));
    await typeDraft(host.querySelector("textarea")!, "Private message");
    await pickAgent(host, "feed:example");
    await typeDraft(host.querySelector("textarea")!, "Try again later");
    await act(async () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    expect(host.querySelector("textarea")?.value).toBe("Try again later");
    await act(async () => host.querySelector<HTMLButtonElement>("[data-ask-agent-picker]")!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[role="menuitem"]')!.click());
    expect(host.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')?.value).toBe("Private message");
    await act(async () => host.querySelector<HTMLButtonElement>('[role="dialog"] button[type="submit"]')!.click());
    expect(sentToMain).toEqual(["Private message"]);
    expect(sentToFeed).toEqual(["Try again later"]);
    expect(host.querySelector("textarea")?.value).toBe("Try again later");
  } finally {
    dialog.mockRestore();
  }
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
