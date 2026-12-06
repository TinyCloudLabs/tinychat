// Mounted-App proof of a web sign-in that ends with the one-time account setup declined or closed: the SDK's
// AccountSetupRequiredError (code ACCOUNT_SETUP_REQUIRED) shows one line and a Try again that starts a fresh sign-in.
// Run by src/App.setupDeclined.test.ts in its own process (mock.module is process-wide).
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { installDom } from "@/test/dom";
import { PlatformContext, type AppPlatform } from "@/lib/platform";

const restoreImportDom = installDom();
const clientApi = await import("@tinyboilerplate/client");
const nativeApi = await import("@/lib/openkeyNative");
const renewalApi = await import("@/lib/openkeyNativeRenewal");
const signOutApi = await import("@/lib/openkeySignOut");
const pipelineApi = await import("@/lib/voiceNotes/voiceNotePipeline");
const grantApi = await import("@/lib/connectors/encryptionGrant");
const captureApi = await import("@/lib/voiceNotes/captureEngine");
const agentEnablementApi = await import("@/chat/useAgentEnablement");
const transcriberSyncApi = await import("@/chat/useTranscriberLibrarySync");
const recorderProviderApi = await import("@/capture/recorder/RecorderProvider");
const uploadResumerApi = await import("@/capture/upload/UploadResumer");

const ADDRESS = "0x00000000000000000000000000000000000000a1";
const DECLINED_LINE = "Your account needs a one-time setup before you can sign in.";

/** What the next createAndSignIn does: "decline" rejects as the SDK does when the setup is declined or closed. */
type Outcome = "ok" | "decline" | "other";
let outcomes: Outcome[] = [];
let signInCalls = 0;

/** The SDK's refusal for an owner with no account record: a class named AccountSetupRequiredError with this code. */
function declinedSetupError(): Error {
  const error = new Error("Finish setting up your TinyCloud account");
  error.name = "AccountSetupRequiredError";
  return Object.assign(error, { code: "ACCOUNT_SETUP_REQUIRED" });
}

function fakeTcw(): TinyCloudWeb {
  return { did: `did:pkh:eip155:1:${ADDRESS}`, spaceId: "space-a1", address: () => ADDRESS, sql: {}, kv: {}, secrets: {} } as unknown as TinyCloudWeb;
}

mock.module("@tinyboilerplate/client", () => ({
  ...clientApi,
  connectWallet: async () => ({ address: ADDRESS, openkey: {}, web3Provider: {} }),
  requestNonce: async () => "nonce",
  loadAppManifest: async () => ({}),
  createAndSignIn: async () => {
    signInCalls++;
    const outcome = outcomes.shift() ?? "ok";
    if (outcome === "decline") throw declinedSetupError();
    if (outcome === "other") throw new Error("boom");
    return { tcw: fakeTcw(), session: { siwe: "message", signature: "signature" } };
  },
  verifySession: async () => ({ token: "bearer", expiresIn: 3600, address: ADDRESS }),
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
mock.module("@/lib/openkeySignOut", () => ({ ...signOutApi, signOutOpenKeySession: async () => ({ status: "cancelled" }) }));
mock.module("@/lib/connectors/encryptionGrant", () => ({ ...grantApi, withEncryptionDecryptGrant: (manifest: unknown) => manifest }));
mock.module("@/lib/voiceNotes/voiceNotePipeline", () => ({ ...pipelineApi, createVoiceNotePipeline: () => null }));
mock.module("@/lib/voiceNotes/captureEngine", () => ({
  ...captureApi,
  captureCapabilities: () => ({ offlineRecorder: false, micDeniedPresentation: false }),
  captureEngineAvailable: () => false,
}));
mock.module("../src/chat/ChatWorkspace", () => ({
  ChatWorkspace: ({ settings }: { settings: React.ReactNode }) => <div data-testid="authenticated-workspace">{settings}</div>,
}));
mock.module("../src/chat/SettingsPage", () => ({ SettingsPage: () => null }));
mock.module("../src/chat/useAgentEnablement", () => ({
  ...agentEnablementApi,
  AgentAccessProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
mock.module("../src/chat/useTranscriberLibrarySync", () => ({
  ...transcriberSyncApi,
  TranscriberLibrarySyncProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
mock.module("../src/capture/recorder/RecorderProvider", () => ({
  ...recorderProviderApi,
  RecorderProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
mock.module("../src/capture/upload/UploadResumer", () => ({ ...uploadResumerApi, UploadResumer: () => null }));
mock.module("../src/capture/recorder/RecorderShell", () => ({
  RecorderShell: ({ chat, settings }: { chat: React.ReactNode; settings: React.ReactNode }) => <>{chat}{settings}</>,
}));

const { App } = await import("../src/App");

let restoreDom: (() => void) | undefined;
let root: Root | null = null;
let host: HTMLDivElement | null = null;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function settle() {
  await act(async () => { await tick(); await tick(); await tick(); });
}
async function mount(platform: AppPlatform = "web") {
  restoreDom = installDom({ localStorage: globalThis.localStorage, sessionStorage: globalThis.sessionStorage });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<BrowserRouter><PlatformContext.Provider value={platform}><App /></PlatformContext.Provider></BrowserRouter>));
  await settle();
}
async function click(label: string) {
  const button = [...host!.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === label);
  expect(button, `missing ${label}; DOM=${host!.innerHTML}`).toBeTruthy();
  await act(async () => { button!.click(); await tick(); });
}
async function unmount() {
  if (root) await act(async () => root!.unmount());
  root = null;
  host?.remove();
  host = null;
  restoreDom?.();
  restoreDom = undefined;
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
const buttons = () => [...host!.querySelectorAll("button")].map((entry) => entry.textContent?.trim());

beforeEach(() => {
  outcomes = [];
  signInCalls = 0;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: memoryLocalStorage() });
});
afterEach(async () => { await unmount(); });
afterAll(() => { mock.restore(); restoreImportDom(); Reflect.deleteProperty(globalThis, "localStorage"); });

test("a sign-in that ends with the account setup declined shows the one line and Try again, and stores nothing", async () => {
  outcomes = ["decline"];
  await mount();
  expect(host!.textContent).not.toContain(DECLINED_LINE);
  await click("Sign in");
  await settle();
  expect(host!.textContent).toContain(DECLINED_LINE);
  expect(buttons()).toContain("Try again");
  expect(buttons()).not.toContain("Sign in");
  expect(host!.querySelector('[data-testid="authenticated-workspace"]')).toBeNull();
  expect(localStorage.length).toBe(0);
});

test("Try again starts one fresh sign-in, which signs in", async () => {
  outcomes = ["decline", "ok"];
  await mount();
  await click("Sign in");
  await settle();
  expect(signInCalls).toBe(1);
  await click("Try again");
  await settle();
  expect(signInCalls).toBe(2);
  expect(host!.querySelector('[data-testid="authenticated-workspace"]')).toBeTruthy();
  expect(host!.textContent).not.toContain(DECLINED_LINE);
});

test("a different sign-in error does not show the account setup line", async () => {
  outcomes = ["other"];
  await mount();
  await click("Sign in");
  await settle();
  expect(host!.textContent).not.toContain(DECLINED_LINE);
  expect(host!.textContent).toContain("Couldn't sign in. Try again.");
  expect(buttons()).toContain("Sign in");
  expect(buttons()).not.toContain("Try again");
});

test("a successful sign-in shows no account setup line", async () => {
  await mount();
  await click("Sign in");
  await settle();
  expect(signInCalls).toBe(1);
  expect(host!.querySelector('[data-testid="authenticated-workspace"]')).toBeTruthy();
  expect(host!.textContent).not.toContain(DECLINED_LINE);
});

test("declining twice shows the line twice, and nothing starts without a click", async () => {
  outcomes = ["decline", "decline"];
  await mount();
  await click("Sign in");
  await settle();
  await click("Try again");
  await settle();
  expect(host!.textContent).toContain(DECLINED_LINE);
  expect(buttons()).toContain("Try again");
  await settle();
  await settle();
  expect(signInCalls).toBe(2);
});
