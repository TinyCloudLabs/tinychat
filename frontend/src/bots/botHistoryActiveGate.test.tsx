import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import { installDom } from "@/test/dom";
import { MAIN_BOT } from "./BotAvatar";
import { botRosterApi, type BotChatApi } from "./botChatApi";
import type { BotHistoryAccess, BotsController, ControllerBot } from "./BotsChat";
import { BotsChat } from "./BotsChat";
import { ChatSlot } from "./ChatSlot";
import { saveChatView } from "./chatViewSetting";
import { enqueueMainSend } from "./mainBotBridge";
import * as trustbotReadGrant from "./trustbotReadGrant";
import type { BotChats } from "./useBotChat";

const MAIN: ControllerBot = { key: "main", name: "Main", environment: "private", state: "active" };
const READY: BotsController = { status: "ready", roster: { bots: [MAIN] } };

let restoreDom: (() => void) | undefined;
const roots = new Set<Root>();

afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
  restoreDom?.();
  restoreDom = undefined;
});

const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

function makeSpies() {
  const listConversation = mock(async (_key: string) => ({ messages: [], activity: [] }));
  const listMessages = mock(async (_key: string) => []);
  const readNotice = mock(async (_key: string) => null);
  const chatApi: BotChatApi = {
    listMessages,
    listConversation,
    send: async () => {},
    readNotice,
    acknowledgeNotice: async (_key, notice) => notice,
  };
  const enabled = mock(async () => true);
  const authorize = mock(async () => {});
  const grant = mock(async () => {});
  const read = mock(async () => [{ id: "archived-1", role: "bot" as const, text: "Archived greeting", at: "" }]);
  const history: BotHistoryAccess = { enabled, authorize, grant, read };
  return { chatApi, listConversation, listMessages, readNotice, history, enabled, authorize, grant, read };
}

describe("bot-history active gate", () => {
  for (const [problem, action] of [
    [new Error("history_session_expired"), "Sign in"],
    [new Error("history_session_missing"), "Sign in"],
    [new Error("history_signed_out"), "Sign in"],
    [{ code: "UNAUTHORIZED" }, "Sign in"],
    [new Error("network_error"), "Try again"],
    [new Error("history_authority_missing"), "Try again"],
    [new Error("history_approval_declined"), "Review request"],
  ] as const) {
    test(`opening chat offers ${action} for ${problem instanceof Error ? problem.message : problem.code}`, async () => {
      restoreDom = installDom();
      const { chatApi, history, authorize, read } = makeSpies();
      const reconnect = mock(() => {});
      authorize.mockImplementation(async () => { throw problem; });
      const host = document.body.appendChild(document.createElement("div"));
      const root = createRoot(host);
      roots.add(root);
      await act(async () => root.render(
        <BotsChat controller={READY} selected="main" faceOf={() => MAIN_BOT} history={history} active chatApi={chatApi} onReconnect={reconnect} />,
      ));
      await flush();
      expect(read).not.toHaveBeenCalled();
      expect(reconnect).not.toHaveBeenCalled();
      const button = host.querySelector<HTMLButtonElement>('[role="alert"] button')!;
      expect(button.textContent).toBe(action);
      await act(async () => button.click());
      expect(reconnect).toHaveBeenCalledTimes(action === "Sign in" ? 1 : 0);
      expect(authorize).toHaveBeenCalledTimes(action === "Sign in" ? 1 : 2);
    });
  }

  test("Feed's first send uses one grant for its initial load, then rechecks for the next turn", async () => {
    restoreDom = installDom();
    const { chatApi, history, authorize, grant, read } = makeSpies();
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    roots.add(root);
    let chats!: BotChats;
    const sent: string[] = [];
    chatApi.send = async (_key, text, emit) => {
      sent.push(text);
      emit({ type: "done", messageId: text });
    };
    enqueueMainSend("owner", "First");
    await act(async () => root.render(
      <BotsChat controller={READY} selected="main" faceOf={() => MAIN_BOT} account="owner" active={false}
        chatApi={chatApi} history={history} onChats={value => { if (value) chats = value; }} />,
    ));
    await flush();
    expect(sent).toEqual(["First"]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(grant).toHaveBeenCalledTimes(1);
    await act(async () => { await chats.send("main", "Next"); });
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(grant).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledTimes(1);
  });

  test("an expired Feed handoff offers sign-in once and restores the unsent prompt in the same owner's composer", async () => {
    restoreDom = installDom();
    const { chatApi, history, authorize } = makeSpies();
    const send = mock(async () => {});
    chatApi.send = send;
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    roots.add(root);
    const old = { did: "owner", spaceId: "private" } as TinyCloudWeb;
    const next = { ...old } as TinyCloudWeb;
    authorize.mockImplementation(async () => { throw new Error("history_session_expired"); });
    enqueueMainSend("owner", "Private unsent note");
    const render = async (client: TinyCloudWeb, key: string) => {
      await act(async () => root.render(
        <BotsChat key={key} controller={READY} selected="main" faceOf={() => MAIN_BOT} account="owner" active
          tcw={client} chatApi={chatApi} history={history} onReconnect={resume => resume?.(next)} />,
      ));
      await flush();
    };
    await render(old, "initial");
    const buttons = host.querySelectorAll<HTMLButtonElement>('[role="alert"] button');
    expect(buttons.length).toBe(1);
    expect(buttons[0]!.textContent).toBe("Sign in");
    await act(async () => buttons[0]!.click());
    authorize.mockImplementation(async () => {});
    await render(next, "reconnected");
    expect(host.querySelector("textarea")?.value).toBe("Private unsent note");
    expect(host.textContent).not.toContain("session expired");
    await render(next, "remounted");
    expect(host.querySelector("textarea")?.value).toBe("");
    expect(send).not.toHaveBeenCalled();
  });

  test("mounting BotsChat and ChatSlot with active={false} does not authorize or read history, leaves main unviewed, and keeps default-ON reads intact", async () => {
    restoreDom = installDom();
    const account = "did:pkh:eip155:1:0x00000000000000000000000000000000000000b1";
    saveChatView(account, "bots");
    const tcw = { did: account } as unknown as TinyCloudWeb;
    const ensureDefaults = spyOn(trustbotReadGrant, "ensureDefaultTrustBotReads").mockResolvedValue(false);
    const ensureGrant = spyOn(trustbotReadGrant, "ensureTrustBotReadGrant").mockResolvedValue(false);

    try {
      const { chatApi, listConversation, history, authorize, read } = makeSpies();
      const host = document.body.appendChild(document.createElement("div"));
      const root = createRoot(host);
      roots.add(root);

      await act(async () => {
        await import("./BotsSurface");
        root.render(
          <MemoryRouter initialEntries={["/"]}>
            <ChatSlot
              account={account}
              tcw={tcw}
              active={false}
              classic={<p>Classic</p>}
              api={{
                getBotsStatus: async () => ({ enabled: true }),
                listMainMessages: async () => [],
                sendToMain: async () => {},
              }}
              chatApi={chatApi}
              rosterApi={{
                ...botRosterApi,
                list: async () => ({
                  bots: [],
                  deleted: [],
                  capMode: "flat3",
                  limits: null,
                  canCreate: { private: false, regular: false },
                }),
              }}
              history={history}
            />
          </MemoryRouter>,
        );
      });
      await flush();

      expect(host.querySelector('[data-chat-view="bots"]')).not.toBeNull();
      expect(authorize).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      expect(listConversation).not.toHaveBeenCalled();
      // Default-ON TrustBot reads bootstrap still runs silently on mount.
      expect(ensureDefaults).toHaveBeenCalledTimes(1);
      expect(ensureDefaults).toHaveBeenCalledWith(tcw);
    } finally {
      ensureDefaults.mockRestore();
      ensureGrant.mockRestore();
    }
  });

  test("flipping active from false to true calls authorize and listConversation exactly once even while loading", async () => {
    restoreDom = installDom();
    const { chatApi, listConversation, history, authorize, read } = makeSpies();
    const deferred = Promise.withResolvers<void>();
    authorize.mockImplementation(async (onApproval?: (waiting: boolean) => void) => {
      onApproval?.(true);
      await deferred.promise;
      onApproval?.(false);
    });

    let capturedChats: BotChats | null = null;
    const viewCalls: (string | null)[] = [];
    const onChats = (chats: BotChats | null) => {
      if (chats && chats !== capturedChats) {
        const origView = chats.view.bind(chats);
        chats.view = (key) => {
          viewCalls.push(key);
          origView(key);
        };
      }
      capturedChats = chats;
    };

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    roots.add(root);

    const draw = (active: boolean) =>
      act(async () => {
        root.render(
          <BotsChat
            controller={READY}
            selected="main"
            faceOf={(b) => ({ ...MAIN_BOT, name: b.name })}
            history={history}
            active={active}
            chatApi={chatApi}
            onChats={onChats}
          />,
        );
      });

    await draw(false);
    await flush();
    expect(authorize).toHaveBeenCalledTimes(0);
    expect(listConversation).toHaveBeenCalledTimes(0);
    expect(read).toHaveBeenCalledTimes(0);
    expect(viewCalls).not.toContain("main");

    // Flip active false -> true while authorize() stays pending ("loading").
    await draw(true);
    await flush();
    expect(listConversation).not.toHaveBeenCalled();
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(viewCalls.at(-1)).toBe("main");
    expect(host.textContent).toContain("You’re signed in. Confirm in OpenKey");

    // Resolve authorize and confirm no duplicate read or authorize occurred.
    deferred.resolve();
    await flush();
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(listConversation).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("Archived greeting");
    expect(host.textContent).not.toContain("Confirm in OpenKey");
  });

  test("a message can finish after the snapshot while older records are still decrypting", async () => {
    restoreDom = installDom();
    const { chatApi, history } = makeSpies();
    const archive = Promise.withResolvers<Awaited<ReturnType<BotHistoryAccess["read"]>>>();
    let listed!: () => void;
    let chats!: BotChats;
    const sent: string[] = [];
    history.read = async (_key, _signal, onListed) => { listed = onListed!; return archive.promise; };
    const recent = { id: "recent", role: "bot" as const, text: "Recent", at: "" };
    chatApi.listConversation = async () => ({ messages: [recent], activity: [] });
    chatApi.send = async (_key, text, emit) => {
      sent.push(text);
      emit({ type: "activity", activity: { id: "work", verb: "ran_commands", count: 1, at: "" } });
      emit({ type: "delta", text: "New answer" });
      emit({ type: "done", messageId: "new" });
    };
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    roots.add(root);
    await act(async () => root.render(
      <BotsChat controller={READY} selected="main" faceOf={() => MAIN_BOT} history={history} active chatApi={chatApi}
        onChats={(value) => { if (value) chats = value; }} />,
    ));
    await flush();
    await act(async () => { void chats.send("main", "Start"); });
    await flush();
    expect(sent).toEqual([]);
    expect(host.textContent).toContain("Start");
    expect(host.textContent).toContain("Opening your chat…");
    await act(async () => listed());
    await flush();
    expect(sent).toEqual(["Start"]);
    expect(chats.get("main").history).toBe("loading");
    expect(chats.get("main").lines.map((l) => l.text)).toEqual(["Recent", "Start", "New answer"]);
    await act(async () => {
      archive.resolve([{ ...recent, id: "old", text: "Older" }, recent]);
      await chats.ensureHistory("main");
    });
    const { lines } = chats.get("main");
    expect(lines.map((l) => l.text)).toEqual(["Older", "Recent", "Start", "New answer"]);
    expect(chats.activity("main")).toMatchObject([{ id: "work", after: lines[2]!.id, inTurn: false }]);
  });

  test("first open waits for TrustBot's history grant before requesting its conversation", async () => {
    restoreDom = installDom();
    const { chatApi, history, grant, listConversation } = makeSpies();
    const renewal = Promise.withResolvers<void>();
    let historyReady = false;
    grant.mockImplementation(() => renewal.promise);
    listConversation.mockImplementation(async () => {
      if (!historyReady) throw new Error("The bot's cold sandbox is unavailable");
      return { messages: [], activity: [] };
    });

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    roots.add(root);
    await act(async () => root.render(
      <BotsChat controller={READY} selected="main" faceOf={() => MAIN_BOT} history={history} active chatApi={chatApi} />,
    ));
    await flush();
    expect(grant).toHaveBeenCalled();
    expect(listConversation).not.toHaveBeenCalled();
    historyReady = true;
    renewal.resolve();
    await flush();
    expect(listConversation).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("Archived greeting");
    expect(host.textContent).not.toContain("Couldn't load your earlier messages");
  });

  test("toggling active true -> false -> true calls chats.view(null) when inactive and reloads history on return", async () => {
    restoreDom = installDom();
    const { chatApi, listConversation, history, authorize, read } = makeSpies();
    let capturedChats: BotChats | null = null;
    const viewCalls: (string | null)[] = [];
    const onChats = (chats: BotChats | null) => {
      if (chats && chats !== capturedChats) {
        const origView = chats.view.bind(chats);
        chats.view = (key) => {
          viewCalls.push(key);
          origView(key);
        };
      }
      capturedChats = chats;
    };

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    roots.add(root);

    const draw = (active: boolean) =>
      act(async () => {
        root.render(
          <BotsChat
            controller={READY}
            selected="main"
            faceOf={(b) => ({ ...MAIN_BOT, name: b.name })}
            history={history}
            active={active}
            chatApi={chatApi}
            onChats={onChats}
          />,
        );
      });

    await draw(true);
    await flush();
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(listConversation).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);

    await draw(false);
    await flush();
    expect(viewCalls.at(-1)).toBeNull();
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(listConversation).toHaveBeenCalledTimes(1);

    await draw(true);
    await flush();
    expect(viewCalls.at(-1)).toBe("main");
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(listConversation).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledTimes(2);
  });
});
