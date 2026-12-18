// Mounted-App verification that landing on Feed keeps ChatSlot unmounted until the user
// navigates to Chat, settles app first load via afterFeedFirst (on markFeedFresh() or
// navigating to another non-Chat screen), and keeps ChatSlot mounted once opened.
// Executed via src/App.chatSlotDefer.test.ts in an isolated process.
import { newIdbEnv } from "@/lib/voiceNotes/web/testing/idb";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { markFeedFresh, resetLanesForTests } from "@/lib/localFirst/requestLanes";
import { PlatformContext } from "@/lib/platform";
import { appFirstLoadSettled, resetAppFirstLoad } from "@/lib/replication/replicationFirstLoad";
import { __resetStorageStatusForTests } from "@/lib/storageStatus";
import { installDom } from "@/test/dom";

const ADDRESS = "0x00000000000000000000000000000000000000c1";
const restoreImportDom = installDom();

const clientApi = await import("@tinyboilerplate/client");
const nativeApi = await import("@/lib/openkeyNative");
const renewalApi = await import("@/lib/openkeyNativeRenewal");
const restoreApi = await import("@/lib/sessionRestore");
const signOutApi = await import("@/lib/openkeySignOut");
const pipelineApi = await import("@/lib/voiceNotes/voiceNotePipeline");
const delegationApi = await import("@/lib/transcriptDelegation");
const captureApi = await import("@/lib/voiceNotes/captureEngine");
const audioCacheApi = await import("@/lib/voiceNotes/audioReceiptUpgrade");
const agentEnablementApi = await import("@/chat/useAgentEnablement");
const drainApi = await import("@/chat/useBackgroundDrain");
const transcriberSyncApi = await import("@/chat/useTranscriberLibrarySync");
const recorderProviderApi = await import("@/capture/recorder/RecorderProvider");
const appShellApi = await import("@/shell/AppShell");
const feedApi = await import("@/feed/FeedView");
const webSdkApi = await import("@tinycloud/web-sdk");

let chatSlotMounts = 0;
let chatSlotUnmounts = 0;

function fakeTcw(): TinyCloudWeb {
  return {
    did: `did:pkh:eip155:1:${ADDRESS}`,
    spaceId: "space-c1",
    address: () => ADDRESS,
    sql: {},
    secrets: {},
    hasPermissions: () => true,
    kv: { get: async () => ({ ok: false, error: { code: "KV_NOT_FOUND", message: "none" } }) },
    cleanup: () => {},
  } as unknown as TinyCloudWeb;
}

mock.module("@tinyboilerplate/client", () => ({
  ...clientApi,
  connectWallet: async () => ({ address: ADDRESS, openkey: {}, web3Provider: { request: async () => null } }),
  requestNonce: async () => "nonce",
  createAndSignIn: async () => ({ tcw: fakeTcw(), session: { siwe: "message", signature: "signature" } }),
  restoreTinyCloudWebSession: async () => ({ status: "restored", tcw: fakeTcw() }),
  verifySession: async () => ({ token: "bearer", expiresIn: 3600, address: ADDRESS }),
}));
mock.module("@tinycloud/web-sdk", () => ({
  ...webSdkApi,
  BrowserSessionStorage: class {
    async save() {}
    async load() { return null; }
    async clear() {}
    exists() { return false; }
    isAvailable() { return true; }
  },
}));
mock.module("@/lib/openkeyNative", () => ({
  ...nativeApi,
  isNativeOpenKeySignIn: () => false,
  isNativeOpenKeySession: () => false,
  restoreNativeAtBoot: async () => ({ kind: "none" }),
  nativeRenewalServices: async () => ({}),
  secretsAvailable: () => false,
}));
mock.module("@/lib/openkeyNativeRenewal", () => ({
  ...renewalApi,
  NativeRenewal: class { start() {} stop() {} },
  guardNativeTinyCloudCalls: (tcw: TinyCloudWeb) => tcw,
}));
mock.module("@/lib/sessionRestore", () => ({
  ...restoreApi,
  browserIsOffline: () => false,
  restorePersistedSession: async () => ({ kind: "signedOut" }),
}));
mock.module("@/lib/openkeySignOut", () => ({ ...signOutApi, signOutOpenKeySession: async () => ({ status: "cancelled" }) }));
mock.module("@/lib/transcriptDelegation", () => ({
  ...delegationApi,
  ensureTranscriptWriterDelegation: async () => "disabled",
}));
mock.module("@/lib/voiceNotes/voiceNotePipeline", () => ({ ...pipelineApi, createVoiceNotePipeline: () => null }));
mock.module("@/lib/voiceNotes/captureEngine", () => ({
  ...captureApi,
  captureCapabilities: () => ({ offlineRecorder: false, micDeniedPresentation: false }),
  captureEngineAvailable: () => false,
}));
mock.module("@/lib/voiceNotes/audioReceiptUpgrade", () => ({
  ...audioCacheApi,
  useAudioCacheBoot: () => {},
}));
mock.module("../src/bots/ChatSlot", () => ({
  ChatSlot: ({ active }: { active: boolean }) => {
    useEffect(() => {
      chatSlotMounts += 1;
      return () => {
        chatSlotUnmounts += 1;
      };
    }, []);
    return <div data-testid="chat-slot" data-active={String(active)} />;
  },
}));
mock.module("../src/chat/ChatWorkspace", () => ({
  ChatWorkspace: () => <div data-testid="authenticated-workspace" />,
}));
mock.module("../src/chat/useAgentEnablement", () => ({
  ...agentEnablementApi,
  AgentAccessProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
mock.module("../src/chat/useBackgroundDrain", () => ({ ...drainApi, BackgroundDrainer: () => null }));
mock.module("../src/chat/useGmeetSessionSync", () => ({ GmeetSessionSync: () => null }));
mock.module("../src/chat/BackendReconciler", () => ({ BackendReconciler: () => null }));
mock.module("../src/capture/upload/UploadResumer", () => ({ UploadResumer: () => null }));
mock.module("../src/chat/ConnectorsPage", () => ({ ConnectorsPage: () => null }));
mock.module("../src/capture/CaptureSurface", () => ({ CaptureSurface: () => null }));
mock.module("../src/chat/MeetingsSection", () => ({ MeetingsSection: () => null }));
mock.module("../src/feed/FeedView", () => ({
  ...feedApi,
  FeedView: () => <div data-testid="feed-view" />,
}));
mock.module("../src/chat/useTranscriberLibrarySync", () => ({
  ...transcriberSyncApi,
  TranscriberLibrarySyncProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
mock.module("../src/capture/recorder/RecorderProvider", () => ({
  ...recorderProviderApi,
  RecorderProvider: ({ children }: { children: React.ReactNode }) => (
    <recorderProviderApi.StaticRecorderProvider value={{ available: false }}>{children}</recorderProviderApi.StaticRecorderProvider>
  ),
}));
mock.module("../src/capture/recorder/RecorderShell", () => ({
  RecorderShell: ({ onOpenNote: _onOpenNote, ...shell }: Record<string, unknown>) => <appShellApi.AppShell {...(shell as never)} />,
}));

const { App } = await import("../src/App");

let restoreDom: (() => void) | undefined;
let root: Root | null = null;
let host: HTMLDivElement | null = null;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function settle() {
  await act(async () => { await tick(); await tick(); await tick(); });
}

function memoryLocalStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    clear: () => data.clear(),
    getItem: (key) => data.get(key) ?? null,
    key: (index) => [...data.keys()][index] ?? null,
    removeItem: (key) => { data.delete(key); },
    setItem: (key, value) => { data.set(key, String(value)); },
  };
}

async function mountOnFeed() {
  restoreDom = installDom({ localStorage: globalThis.localStorage, sessionStorage: globalThis.sessionStorage });
  window.history.pushState({}, "", "/chat/feed");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<BrowserRouter><PlatformContext.Provider value="web"><App /></PlatformContext.Provider></BrowserRouter>));
  await settle();
  const signInBtn = [...host.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === "Sign in");
  expect(signInBtn).toBeTruthy();
  await act(async () => { signInBtn!.click(); await tick(); });
  const deadline = Date.now() + 1000;
  while (!host.querySelector("[data-testid=feed-view]") && Date.now() < deadline) await settle();
  expect(host.querySelector("[data-testid=feed-view]")).toBeTruthy();
}

async function navigate(path: string) {
  await act(async () => {
    window.history.pushState({}, "", path);
    window.dispatchEvent(new window.Event("popstate"));
    await tick();
  });
  await settle();
}

const realFetch = globalThis.fetch;
beforeEach(() => {
  chatSlotMounts = 0;
  chatSlotUnmounts = 0;
  resetLanesForTests();
  resetAppFirstLoad();
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: newIdbEnv().factory });
  Object.defineProperty(globalThis, "IDBKeyRange", { configurable: true, value: newIdbEnv().keyRange });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: memoryLocalStorage() });
  globalThis.fetch = (async () => {
    throw new TypeError("Failed to fetch");
  }) as unknown as typeof fetch;
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  host?.remove();
  host = null;
  restoreDom?.();
  restoreDom = undefined;
  globalThis.fetch = realFetch;
  __resetStorageStatusForTests();
  resetLanesForTests();
  resetAppFirstLoad();
});

afterAll(() => {
  restoreImportDom();
});

test("keeps ChatSlot unmounted on Feed landing after markFeedFresh() while settling app first load, then mounts lazily on Chat navigation", async () => {
  await mountOnFeed();
  expect(chatSlotMounts).toBe(0);
  expect(host!.querySelector("[data-testid=chat-slot]")).toBeNull();

  let firstLoadResolved = false;
  void appFirstLoadSettled().then(() => { firstLoadResolved = true; });
  await settle();
  expect(firstLoadResolved).toBe(false);

  await act(async () => {
    markFeedFresh();
    await tick();
  });
  await settle();

  expect(firstLoadResolved).toBe(true);
  expect(chatSlotMounts).toBe(0);
  expect(chatSlotUnmounts).toBe(0);
  expect(host!.querySelector("[data-testid=chat-slot]")).toBeNull();

  await navigate("/chat");
  expect(host!.querySelector("[data-testid=chat-slot]")?.getAttribute("data-active")).toBe("true");
  expect(chatSlotMounts).toBe(1);
  expect(chatSlotUnmounts).toBe(0);

  await navigate("/chat/feed");
  expect(host!.querySelector("[data-testid=chat-slot]")?.getAttribute("data-active")).toBe("false");
  expect(chatSlotMounts).toBe(1);
  expect(chatSlotUnmounts).toBe(0);
});

test("settles app first load without stalling when navigating from Feed to a non-Chat route before markFeedFresh()", async () => {
  await mountOnFeed();
  expect(chatSlotMounts).toBe(0);

  let firstLoadResolved = false;
  void appFirstLoadSettled().then(() => { firstLoadResolved = true; });
  await settle();
  expect(firstLoadResolved).toBe(false);

  await navigate("/chat/capture");
  await settle();

  expect(firstLoadResolved).toBe(true);
  expect(chatSlotMounts).toBe(0);
  expect(chatSlotUnmounts).toBe(0);
});

test("mounts ChatSlot immediately when navigating from Feed to Chat before markFeedFresh(), and keeps it mounted", async () => {
  await mountOnFeed();
  expect(chatSlotMounts).toBe(0);
  expect(host!.querySelector("[data-testid=chat-slot]")).toBeNull();

  await navigate("/chat");
  expect(chatSlotMounts).toBe(1);
  expect(chatSlotUnmounts).toBe(0);
  expect(host!.querySelector("[data-testid=chat-slot]")?.getAttribute("data-active")).toBe("true");

  await navigate("/chat/feed");
  expect(host!.querySelector("[data-testid=chat-slot]")?.getAttribute("data-active")).toBe("false");
  expect(chatSlotMounts).toBe(1);
  expect(chatSlotUnmounts).toBe(0);
});
