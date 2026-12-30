import { newIdbEnv } from "@/lib/voiceNotes/web/testing/idb";
import { afterAll, afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
import { act } from "react";
import { Database } from "bun:sqlite";
import { createRoot, type Root } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { installDom } from "@/test/dom";
import { PlatformContext, type AppPlatform } from "@/lib/platform";
import type { NativeRenewalDeps } from "@/lib/openkeyNativeRenewal";
import { RECORDING_NOTE_LOCAL_PREFIX, RECORDING_NOTES_DB, RECORDING_NOTES_STORE } from "@/lib/voiceNotes/recordingNotes";
import { heldAnswerKey, holdAnswer, isHeld, releaseAnswer } from "@/feed/answerOutbox";
import { createHeldResultStore, HELD_RESULTS_DB } from "@/lib/voiceNotes/heldResults";
import { readTranscriptCommit } from "@/lib/voiceNotes/voiceNoteCommits";
import { createVoiceNoteRow, ensureVoiceNoteIdentity } from "@/lib/voiceNotes/voiceNoteRows";
import { __resetStorageStatusForTests, isStorageReadOnly, reportStorageError, reportStoragePlanTier,
  STORAGE_FULL_DETAIL, STORAGE_FULL_RECORDING_LINE, STORAGE_READ_ONLY_NOTICE } from "@/lib/storageStatus";

const restoreImportDom = installDom({ localStorage: globalThis.localStorage, sessionStorage: globalThis.sessionStorage });
const authStorage = { localStorage: window.localStorage, sessionStorage: window.sessionStorage };
const originalFetch = globalThis.fetch;
const pendingVoiceNotesKey = "fixture:pending-voice-notes";
const pendingVoiceNotesCheckFailureKey = "fixture:pending-voice-notes-check-failure";
const pendingVoiceNotesDeleteFailureKey = "fixture:pending-voice-notes-delete-failure";
function setPendingVoiceNotes(recordings: Array<Record<string, unknown>>) {
  authStorage.localStorage.setItem(pendingVoiceNotesKey, JSON.stringify(recordings));
}
const clientApi = await import("@tinyboilerplate/client");
const nativeApi = await import("@/lib/openkeyNative");
const renewalApi = await import("@/lib/openkeyNativeRenewal");
const restoreApi = await import("@/lib/sessionRestore");
const signOutApi = await import("@/lib/openkeySignOut");
const pipelineApi = await import("@/lib/voiceNotes/voiceNotePipeline");
const grantApi = await import("@/lib/connectors/encryptionGrant");
const captureApi = await import("@/lib/voiceNotes/captureEngine");
const feedStoreApi = await import("@/feed/feedStore");
const originalSettleHeldAnswers = feedStoreApi.settleHeldAnswersForSignOut;
const agentEnablementApi = await import("@/chat/useAgentEnablement");
const { AgentAccessProvider } = agentEnablementApi;
const transcriberSyncApi = await import("@/chat/useTranscriberLibrarySync");
const recorderProviderApi = await import("@/capture/recorder/RecorderProvider");
const uploadResumerApi = await import("@/capture/upload/UploadResumer");
const voiceNotesApi = await import("../src/lib/voiceNotes/nativeVoiceNotes");
const storageDialogApi = await import("../src/chat/StorageFullDialog");
await Promise.all([
  import("../src/shell/NativeSignIn"),
  import("../src/chat/SignOutConfirmDialog"),
]);
const replicationSwitchApi = await import("../src/lib/replication/replicationSwitch");
const replicationFlagApi = await import("../src/lib/replication/replicationFlag");
const { REPLICATION_COPY_KEY } = await import("../src/lib/replication/replicationCopyMarker");
const { REPLICA_PURGE_FAILED_WARNING } = await import("../src/lib/replication/replicationSignOut");

let nativeMode = false;
let captureInstallCalls = 0;
let captureEngineInstalled = false;
let loginAddress = "0x00000000000000000000000000000000000000a1";
let signInCalls = 0;
let lastSignInConfig: Record<string, unknown> | null = null;
let verifyCalls = 0;
let signOutStarted: (() => void) | null = null;
let releaseSignOut: (() => void) | null = null;
let lastTcw: (TinyCloudWeb & { replication?: { close: () => Promise<void>; purgeLocalCopy: () => Promise<{ ok: boolean }> } }) | null = null;
let signOutEvents: string[] = [];
let widgetSawSessionsCleared: boolean | null = null;
let connectedOpenKey: object | null = null;
let signedOutOpenKey: unknown = null;
const deletedVoiceNoteIds: string[] = [];
let clearAppSession: (() => void) | null = null;
let cleanedClients = 0;
const removeCopyCalls: unknown[][] = [];
let bindPaused = false;
let removeCopyOutcome: Promise<{ status: string; code?: string }> | { status: string; code?: string } = { status: "purged" };
let restoreCalls = 0;
let restorePause = false;
let nativeRestoreAfterCrash = false;
let releaseRestore: (() => void) | null = null;
let restoreStarted: (() => void) | null = null;
let realSettings = false;
let captureReady: Promise<void> | undefined;
let listPendingGate: (() => Promise<void>) | undefined;
let deleteAudioGate: (() => Promise<void>) | undefined;
let accountHandoffGate: (() => Promise<void>) | undefined;
let flushAnswers: typeof feedStoreApi.settleHeldAnswersForSignOut | undefined;
let endNativeSession: ((revoke?: boolean) => void) | undefined;
let heldAccountDid: string | null = null;
let captureEngineWaitStarted: (() => void) | undefined;
const sessionHooks = new WeakMap<object, { handoff: () => Promise<boolean>; onCleared?: () => void }>();

function fakeTcw(address: string): TinyCloudWeb {
  const tcw = { did: `did:pkh:eip155:1:${address}`, spaceId: `space-${address.slice(-2)}`, address: () => address,
    sql: {}, kv: {}, secrets: {}, signOut: async () => { signOutEvents.push("sdk-signout"); },
    cleanup: () => { cleanedClients++; } } as unknown as TinyCloudWeb & { replication?: { close: () => Promise<void> } };
  lastTcw = tcw;
  return tcw;
}

mock.module("@tinyboilerplate/client", () => ({
  ...clientApi,
  connectWallet: async () => {
    connectedOpenKey = {};
    return { address: loginAddress, openkey: connectedOpenKey, web3Provider: {} };
  },
  requestNonce: async () => "nonce",
  loadAppManifest: async () => ({ manifest_version: 1, app_id: "chat.tinycloud.tinychat" }),
  createAndSignIn: async (_provider: unknown, config: Record<string, unknown>) => {
    signInCalls++;
    lastSignInConfig = config;
    return { tcw: fakeTcw(loginAddress), session: { siwe: "message", signature: "signature" } };
  },
  verifySession: async () => {
    verifyCalls++;
    return { token: "bearer", expiresIn: 3600, address: loginAddress };
  },
}));
mock.module("@/feed/feedStore", () => ({
  ...feedStoreApi,
  settleHeldAnswersForSignOut: (...args: Parameters<typeof feedStoreApi.settleHeldAnswersForSignOut>) =>
    (flushAnswers ?? originalSettleHeldAnswers)(...args),
}));
mock.module("@/lib/openkeyNative", () => ({
  ...nativeApi,
  isNativeOpenKeySignIn: () => nativeMode,
  isNativeOpenKeySession: () => nativeMode,
  restoreNativeAtBoot: async () => {
    if (nativeMode && nativeApi.nativeSignOutPending()) return { kind: "signOutPending" };
    if (!nativeRestoreAfterCrash) return { kind: "none" };
    return { kind: "restored", address: loginAddress, tcw: fakeTcw(loginAddress), session: {}, openkey: {} };
  },
  signOutNative: async () => { signOutEvents.push("native-revoke"); },
  signInNative: async () => ({
    verified: { address: loginAddress, token: "native-bearer", expiresIn: 3600 },
    session: {}, openkey: {}, tcw: fakeTcw(loginAddress),
  }),
  nativeRenewalServices: async () => ({}),
  secretsAvailable: () => false,
  loadOpenKeySocialProviders: async () => [],
}));
mock.module("@/lib/openkeyNativeRenewal", () => ({
  ...renewalApi,
  NativeRenewal: class {
    constructor({ onTerminal }: NativeRenewalDeps) {
      endNativeSession = (revoke = false) => onTerminal(renewalApi.NATIVE_SESSION_ENDED_MESSAGE, revoke);
    }
    start() {}
    stop() {}
    resume() {}
  },
  guardNativeTinyCloudCalls: (tcw: TinyCloudWeb) => tcw,
}));
mock.module("@/lib/sessionRestore", () => ({
  ...restoreApi,
  browserIsOffline: () => false,
  restorePersistedSession: async (sessionStore: { getAddress: () => string | null }) => {
    restoreCalls++;
    const address = sessionStore.getAddress();
    const hadStoredSession = Boolean(address
      && window.localStorage.getItem(`tinycloud:session:${address.toLowerCase()}`));
    if (restorePause) {
      restoreStarted?.();
      await new Promise<void>((resolve) => { releaseRestore = resolve; });
    }
    return address && hadStoredSession
      ? { kind: "restored", address, tcw: fakeTcw(address) }
      : { kind: "signedOut" };
  },
}));
mock.module("@/lib/sessionSignedOut", () => ({
  clearSessionAfterHandoff: async (store: { clear: () => void }) => {
    const hook = sessionHooks.get(store);
    if (hook && !await hook.handoff()) throw new Error("Couldn't stop voice recording for this account on this phone, so you're still signed in. Try again.");
    store.clear();
    hook?.onCleared?.();
  },
  registerSessionSignedOutHook: (store: object, handoff: () => Promise<boolean>, onCleared?: () => void) => {
    const hook = { handoff, onCleared };
    sessionHooks.set(store, hook);
    clearAppSession = onCleared ?? null;
    return () => {
      if (sessionHooks.get(store) === hook) sessionHooks.delete(store);
      clearAppSession = null;
    };
  },
}));
mock.module("@/lib/openkeySignOut", () => ({
  ...signOutApi,
  signOutOpenKeySession: async (current: unknown) => {
    signedOutOpenKey = current;
    signOutEvents.push("openkey-widget");
    widgetSawSessionsCleared = window.localStorage.getItem(`tinycloud:session:${loginAddress.toLowerCase()}`) === null
      && window.localStorage.getItem(`tinycloud:session:runtime-grants:${loginAddress.toLowerCase()}`) === null
      && window.localStorage.getItem("tinycloud:session:active-address") === null
      && window.localStorage.getItem("xyz.tinycloud.tinychat:session") === null;
    signOutStarted?.();
    if (releaseSignOut) await new Promise<void>((resolve) => { releaseSignOut = resolve; });
    return { status: "cancelled" };
  },
}));
mock.module("@/lib/connectors/encryptionGrant", () => ({ ...grantApi, withEncryptionDecryptGrant: (manifest: unknown) => manifest }));
mock.module("@/lib/voiceNotes/voiceNotePipeline", () => ({ ...pipelineApi, createVoiceNotePipeline: () => null }));
mock.module("../src/lib/voiceNotes/web/registerWebEngine", () => ({
  enableWebCaptureEngine: async () => { captureInstallCalls++; captureEngineInstalled = true; },
}));
mock.module("@/lib/voiceNotes/captureEngine", () => ({
  ...captureApi,
  captureEngineSettled: () => {
    captureEngineWaitStarted?.();
    return captureReady ?? Promise.resolve();
  },
  captureCapabilities: () => ({ offlineRecorder: false, micDeniedPresentation: false }),
  captureEngineAvailable: () => captureEngineInstalled,
  subscribeCaptureCapabilities: () => () => undefined,
}));
mock.module("../src/lib/replication/replicationFlag", () => ({ ...replicationFlagApi, isReplicationBindPaused: () => bindPaused }));
mock.module("../src/lib/replication/replicationSwitch", () => ({
  ...replicationSwitchApi,
  removeLocalCopyNow: async (...args: unknown[]) => { removeCopyCalls.push(args); return removeCopyOutcome; },
}));
mock.module("../src/chat/ChatWorkspace", () => ({
  ChatWorkspace: ({ settings }: { settings: React.ReactNode }) => <div data-testid="authenticated-workspace">{settings}</div>,
}));
const { SettingsPage } = await import("../src/chat/SettingsPage");
mock.module("../src/chat/SettingsPage", () => ({
  SettingsPage: (props: React.ComponentProps<typeof SettingsPage>) => realSettings ? <SettingsPage {...props} /> : (
    <>
      {window.location.pathname === "/chat/settings" && isStorageReadOnly() && (
        <div data-testid="settings-storage-full-banner" role="region" aria-label="Storage full">
          <storageDialogApi.StorageFullMessage detail />
        </div>
      )}
      {props.error && <div role="alert">{props.error}</div>}
      <button disabled={props.signingOut} onClick={() => props.onSignOut()}>Test sign out</button>
      {props.recordingRead && <button onClick={props.onCancelRecordingRead}>Cancel recording check</button>}
    </>
  ),
}));
mock.module("../src/chat/useAgentEnablement", () => ({
  ...agentEnablementApi,
  AgentAccessProvider: (props: React.ComponentProps<typeof AgentAccessProvider>) =>
    realSettings ? <AgentAccessProvider {...props} /> : <>{props.children}</>,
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
mock.module("../src/capture/recorder/RecordingOverlay", () => ({ RecordingOverlay: () => null }));
mock.module("../src/capture/recorder/RecorderShell", () => ({
  RecorderShell: ({ chat, settings }: { chat: React.ReactNode; settings: React.ReactNode }) => <>{chat}{settings}</>,
}));

const nativeVoiceNotesFixture = {
  ...voiceNotesApi,
  nativeVoiceNotesAvailable: () => nativeMode,
  VoiceNotes: {
    ...voiceNotesApi.VoiceNotes,
    status: async () => ({ intent: "stopped" }),
    getCaptureDefaults: async () => ({ status: heldAccountDid ? "signed_in" : "signed_out", accountDid: heldAccountDid, transitionGen: 0 }),
    setAccountState: async () => { await accountHandoffGate?.(); },
    listPending: async () => {
      await listPendingGate?.();
      if (authStorage.localStorage.getItem(pendingVoiceNotesCheckFailureKey) === "true") {
        throw new Error("local voice-note listing failed");
      }
      return { recordings: JSON.parse(authStorage.localStorage.getItem(pendingVoiceNotesKey) ?? "[]") as Array<Record<string, unknown>> };
    },
    deleteAudio: async ({ id }: { id: string }) => {
      await deleteAudioGate?.();
      if (authStorage.localStorage.getItem(pendingVoiceNotesDeleteFailureKey) === "true") {
        throw new Error("local voice-note deletion failed");
      }
      deletedVoiceNoteIds.push(id);
    },
  },
};
mock.module("../src/lib/voiceNotes/nativeVoiceNotes", () => nativeVoiceNotesFixture);
mock.module("@/lib/voiceNotes/nativeVoiceNotes", () => nativeVoiceNotesFixture);
const { App } = await import("../src/App");

let restoreDom: (() => void) | undefined;
let root: Root | null = null;
let host: HTMLDivElement | null = null;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function settle() {
  await act(async () => { await tick(); await tick(); await tick(); });
}
async function waitFor(predicate: () => boolean, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await settle();
}
function bootSettled() {
  if (restorePause) return true;
  if (host!.textContent?.includes("Restoring your session")) return false;
  const main = host!.querySelector("main");
  return main === null || main.childElementCount > 0;
}
function waitForPendingVoiceNoteDialog() {
  return waitFor(() => document.body.querySelector('[data-testid="pending-voice-note-signout"]') !== null);
}
async function mount(platform: AppPlatform) {
  restoreDom = installDom(authStorage);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<BrowserRouter><PlatformContext.Provider value={platform}><App /></PlatformContext.Provider></BrowserRouter>));
  await settle();
  await waitFor(bootSettled);
}
async function remount(platform: AppPlatform) {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<BrowserRouter><PlatformContext.Provider value={platform}><App /></PlatformContext.Provider></BrowserRouter>));
  await settle();
  await waitFor(bootSettled);
}
function findButton(label: string) {
  return [...document.body.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === label || entry.getAttribute("aria-label") === label);
}
async function waitForSignIn() {
  const timeoutMs = 2_000;
  const ready = () => findButton("Sign in")?.disabled === false;
  await waitFor(ready, timeoutMs);
  if (!ready()) {
    throw new Error(`Timed out after ${timeoutMs} ms waiting for an enabled "Sign in" button; DOM=${document.body.innerHTML}`);
  }
}
async function click(label: string, scope?: Element) {
  const button = scope ? [...scope.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === label) : findButton(label);
  expect(button, `missing ${label}; DOM=${document.body.innerHTML}`).toBeTruthy();
  await act(async () => { button!.click(); await tick(); });
}
async function navigate(path: string) {
  await act(async () => {
    window.history.pushState({}, "", path);
    window.dispatchEvent(new window.Event("popstate"));
    await tick();
  });
  await settle();
}

beforeEach(() => {
  // All auth in this fixture is synthetic. A local backend must never see its fake bearer.
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/api/chat/models") return Response.json({ models: [] });
    throw new Error(`Unexpected auth fixture request: ${url.pathname}`);
  }) as typeof fetch;
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: newIdbEnv().factory });
  Object.defineProperty(globalThis, "IDBKeyRange", { configurable: true, value: newIdbEnv().keyRange });
  authStorage.localStorage.clear();
  authStorage.sessionStorage.clear();
  nativeMode = false;
  loginAddress = "0x00000000000000000000000000000000000000a1";
  captureEngineInstalled = false;
  captureInstallCalls = 0;
  signInCalls = 0;
  lastSignInConfig = null;
  verifyCalls = 0;
  signOutStarted = null;
  releaseSignOut = null;
  cleanedClients = 0;
  lastTcw = null;
  signOutEvents = [];
  widgetSawSessionsCleared = null;
  connectedOpenKey = null;
  signedOutOpenKey = null;
  authStorage.localStorage.removeItem(pendingVoiceNotesKey);
  authStorage.localStorage.removeItem(pendingVoiceNotesCheckFailureKey);
  authStorage.localStorage.removeItem(pendingVoiceNotesDeleteFailureKey);
  deletedVoiceNoteIds.length = 0;
  clearAppSession = null;
  restoreCalls = 0;
  removeCopyCalls.length = 0;
  bindPaused = false;
  removeCopyOutcome = { status: "purged" };
  restorePause = false;
  nativeRestoreAfterCrash = false;
  releaseRestore = null;
  restoreStarted = null;
  realSettings = false;
  captureReady = undefined;
  listPendingGate = undefined;
  deleteAudioGate = undefined;
  accountHandoffGate = undefined;
  flushAnswers = undefined;
  endNativeSession = undefined;
  heldAccountDid = null;
  captureEngineWaitStarted = undefined;
});
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  host?.remove();
  host = null;
  restoreDom?.();
  restoreDom = undefined;
  // Notify any cached recording-notes connection before swapping in a new factory.
  if (typeof indexedDB.deleteDatabase === "function") {
    await new Promise<void>((resolve, reject) => {
      const deletion = indexedDB.deleteDatabase(RECORDING_NOTES_DB);
      deletion.onsuccess = () => resolve();
      deletion.onerror = () => reject(deletion.error);
    });
  }
  globalThis.fetch = originalFetch;
  __resetStorageStatusForTests();
});
afterAll(() => { mock.restore(); restoreImportDom(); });

async function signInFixture(platform: AppPlatform) {
  nativeMode = platform === "ios" || platform === "android";
  await mount(platform);
  await signInFixtureAccount();
}

async function signInFixtureAccount() {
  const action = nativeMode ? "Continue with Google" : "Sign in";
  await waitFor(() => findButton(action)?.disabled === false);
  await click(action);
  await waitFor(() => host!.querySelector('[data-testid="authenticated-workspace"]') !== null);
}

function fixtureRecordings(ids: string[]) {
  setPendingVoiceNotes(ids.map((id) => ({ id, owner: `did:pkh:eip155:1:${loginAddress}` })));
}

function settingsDialog() {
  return document.querySelector('[data-testid="sign-out-confirm-dialog"]');
}

function pendingDialog() {
  return document.querySelector('[data-testid="pending-voice-note-signout"]');
}

async function openSettingsConfirmation() {
  await click("Sign out");
  await waitFor(() => settingsDialog() !== null);
}

test.each([
  ["web", 6_000], ["tauri", 12_000], ["ios", 6_000], ["android", 12_000],
] as const)("%s finishes the same recording check after %d ms", async (platform, delay) => {
  await signInFixture(platform);
  const ready = Promise.withResolvers<void>();
  const listed = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  captureReady = ready.promise;
  let listings = 0;
  listPendingGate = () => { listings++; listed.resolve(); return finish.promise; };
  const button = findButton("Test sign out")!;
  const sessionKey = "xyz.tinycloud.tinychat:session";
  const session = localStorage.getItem(sessionKey);
  expect(session).not.toBeNull();

  jest.useFakeTimers();
  try {
    await act(async () => { button.click(); button.click(); });
    await act(async () => { ready.resolve(); await listed.promise; });
    await act(async () => { jest.advanceTimersByTime(delay); });
    expect(button.disabled).toBe(true);
    expect(listings).toBe(1);
    expect(localStorage.getItem(sessionKey)).toBe(session);
    expect(signOutEvents).toEqual([]);
    await act(async () => { finish.resolve(); });
  } finally { jest.useRealTimers(); }

  await waitFor(() => host!.querySelector('[data-testid="authenticated-workspace"]') === null);
  expect(localStorage.getItem(sessionKey)).toBeNull();
  expect(listings).toBe(1);
  expect(deletedVoiceNoteIds).toEqual([]);
});

test.each(["web", "tauri", "ios", "android"] as const)("%s ignores a late recording check rejection after Cancel", async (platform) => {
  await signInFixture(platform);
  fixtureRecordings(["only-copy"]);
  await click("Test sign out");
  await waitForPendingVoiceNoteDialog();
  const read = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  listPendingGate = () => { started.resolve(); return read.promise; };
  jest.useFakeTimers();
  try {
    await act(async () => {
      findButton(platform === "ios" || platform === "android" ? "Sign out anyway" : "Keep and sign out")!.click();
      await started.promise;
      jest.advanceTimersByTime(5_000);
    });
  } finally { jest.useRealTimers(); }
  await click("Cancel recording check");
  await act(async () => { read.reject(new Error("late recording read failure")); await tick(); });
  expect(pendingDialog()).toBeNull();
  expect(localStorage.getItem("xyz.tinycloud.tinychat:session")).not.toBeNull();
  expect(deletedVoiceNoteIds).toEqual([]);
});

test.each([["ios", false], ["android", true]] as const)(
  "%s signs out when OpenKey ends the session during a recording check (cancel first: %s)", async (platform, cancelFirst) => {
    await signInFixture(platform);
    fixtureRecordings(["only-copy"]);
    await click("Test sign out");
    await waitForPendingVoiceNoteDialog();
    const read = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    listPendingGate = () => { started.resolve(); return read.promise; };
    jest.useFakeTimers();
    try {
      await act(async () => {
        findButton("Sign out anyway")!.click();
        await started.promise;
        jest.advanceTimersByTime(5_000);
      });
    } finally { jest.useRealTimers(); }
    await act(async () => {
      if (cancelFirst) findButton("Cancel recording check")!.click();
      endNativeSession!(!cancelFirst);
    });
    await settle();
    expect(localStorage.getItem("xyz.tinycloud.tinychat:session")).toBeNull();
    expect(pendingDialog()).toBeNull();
    await act(async () => { read.resolve(); await tick(); });
    expect(signOutEvents).toEqual(cancelFirst ? ["sdk-signout"] : ["sdk-signout", "native-revoke"]);
    expect(deletedVoiceNoteIds).toEqual([]);
  },
);

test.each(["cancel", "account change"] as const)("a late approved recording read cannot act after %s", async (interruption) => {
  await signInFixture("web");
  fixtureRecordings(["only-copy"]);
  await click("Test sign out");
  await waitForPendingVoiceNoteDialog();
  const finish = Promise.withResolvers<void>();
  listPendingGate = () => finish.promise;
  jest.useFakeTimers();
  try {
    await act(async () => { findButton("More")!.click(); });
    await act(async () => { findButton("Delete recording and sign out")!.click(); });
    await act(async () => { jest.advanceTimersByTime(6_000); });
    expect(findButton("Cancel recording check")?.disabled).toBe(false);
  } finally { jest.useRealTimers(); }
  if (interruption === "cancel") {
    await click("Cancel recording check");
    expect(pendingDialog()).toBeNull();
  } else {
    await act(async () => { clearAppSession!(); await tick(); });
    loginAddress = "0x00000000000000000000000000000000000000b2";
    await signInFixtureAccount();
  }
  const events = [...signOutEvents];
  await act(async () => { finish.resolve(); await tick(); });
  expect(JSON.parse(localStorage.getItem("xyz.tinycloud.tinychat:session") ?? "null")?.address).toBe(loginAddress);
  expect(pendingDialog()).toBeNull();
  expect(deletedVoiceNoteIds).toEqual([]);
  expect(signOutEvents).toEqual(events);
});

test("a slow sign-out check stays in the Account row and can be cancelled", async () => {
  realSettings = true;
  await signInFixture("ios");
  const entered = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<void>();
  listPendingGate = () => { entered.resolve(); return pending.promise; };
  await click("Sign out");
  await entered.promise;
  expect(settingsDialog()).toBeNull();
  expect(findButton("Cancel")?.disabled).toBe(false);
  await click("Cancel");
  await act(async () => { pending.resolve(); await tick(); });
  expect(settingsDialog()).toBeNull();
  expect(signOutEvents).toEqual([]);
});

test("Settings can leave a check and ignore its response after reopening", async () => {
  realSettings = true;
  await signInFixture("ios");
  const cancelled = Promise.withResolvers<void>();
  listPendingGate = () => cancelled.promise;
  await click("Sign out");
  expect(settingsDialog()).toBeNull();
  expect(findButton("Cancel")?.disabled).toBe(false);
  await click("Cancel");
  expect(settingsDialog()).toBeNull();
  listPendingGate = undefined;
  await openSettingsConfirmation();
  await waitFor(() => settingsDialog()?.querySelector("h2")?.textContent === "Sign out?");
  fixtureRecordings(["current"]);
  await act(async () => { cancelled.resolve(); await tick(); });
  expect(settingsDialog()?.querySelector("h2")?.textContent).toBe("Sign out?");
});

test("Settings keeps both slow reads in the account row and finishes without retry", async () => {
  realSettings = true;
  await signInFixture("ios");
  let listings = 0;
  const listed = Promise.withResolvers<void>();
  listPendingGate = () => {
    listings++;
    listed.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 6_000);
    return promise;
  };
  const signOut = findButton("Sign out")!;
  jest.useFakeTimers();
  try {
    await act(async () => { signOut.click(); await listed.promise; });
    await act(async () => { jest.advanceTimersByTime(5_000); });
    expect(settingsDialog()).toBeNull();
    expect(host!.textContent).toContain("Still checking…");
    expect(findButton("Cancel")?.disabled).toBe(false);
    await act(async () => { jest.advanceTimersByTime(1_000); });
    const dialog = settingsDialog();
    expect(dialog?.querySelector("h2")?.textContent).toBe("Sign out?");
    const confirm = [...dialog!.querySelectorAll("button")].find((button) => button.textContent === "Sign out")!;
    await act(async () => { confirm.click(); });
    await act(async () => { jest.advanceTimersByTime(5_999); });
    expect(settingsDialog()).toBeNull();
    expect(host!.textContent).toContain("Still checking…");
    expect(listings).toBe(2);
    expect(localStorage.getItem("xyz.tinycloud.tinychat:session")).not.toBeNull();
    await act(async () => { jest.advanceTimersByTime(1); });
  } finally { jest.useRealTimers(); }
  await waitFor(() => host!.querySelector('[data-testid="authenticated-workspace"]') === null);
  expect(localStorage.getItem("xyz.tinycloud.tinychat:session")).toBeNull();
  expect(listings).toBe(2);
});

test("a blocked notes upgrade does not delete a recording or leave sign-out busy", async () => {
  realSettings = true;
  await signInFixture("web");
  const { promise, resolve, reject } = Promise.withResolvers<IDBDatabase>();
  const request = indexedDB.open(RECORDING_NOTES_DB, 1);
  request.onupgradeneeded = () => request.result.createObjectStore("notes", { keyPath: "recordingId" });
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
  const blocker = await promise;
  try {
    captureEngineInstalled = true;
    fixtureRecordings(["only-copy"]);
    await openSettingsConfirmation();
    await waitFor(() => settingsDialog()?.textContent?.includes("1 recording is only in this browser") === true);
    await click("More");
    await click("Delete recording and sign out");
    await waitFor(() => pendingDialog()?.textContent?.includes("still signed in") === true, 250);
    expect(pendingDialog()?.textContent).toContain("still signed in");
    expect(findButton("Close")?.disabled).toBe(false);
    expect(deletedVoiceNoteIds).toEqual([]);
    await click("Close");
  } finally { blocker.close(); }
  await settle();
  expect(deletedVoiceNoteIds).toEqual([]);
  expect(host!.querySelector('[data-testid="authenticated-workspace"]')).not.toBeNull();
});

test.each([["ios", false], ["android", true]] as const)(
  "%s waits for the approved deletion before terminal sign-out (delete fails: %s)", async (platform, fails) => {
    await signInFixture(platform);
    const id = `approved-${platform}-recording`;
    fixtureRecordings([id]);
    await click("Test sign out");
    await waitForPendingVoiceNoteDialog();
    const deletion = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    deleteAudioGate = () => { started.resolve(); return deletion.promise; };
    await click("Sign out anyway");
    await started.promise;
    await act(async () => { endNativeSession!(); await tick(); });
    expect(localStorage.getItem("xyz.tinycloud.tinychat:session")).not.toBeNull();
    expect(signOutEvents).toEqual([]);
    await act(async () => {
      if (fails) deletion.reject(new Error("recording deletion failed"));
      else deletion.resolve();
    });
    await settle();
    expect(localStorage.getItem("xyz.tinycloud.tinychat:session")).toBeNull();
    expect(signOutEvents).toEqual(["sdk-signout"]);
    expect(deletedVoiceNoteIds).toEqual(fails ? [] : [id]);
  },
);

test.each([
  ["web", "partial"], ["ios", "partial"], ["web", "reload"], ["ios", "reload"], ["ios", "failed handoff"],
] as const)("%s saves a held transcript with %s", async (platform, scenario) => {
  realSettings = scenario !== "reload";
  const accountSuffix = scenario === "reload" ? platform === "ios" ? "a4" : "a3"
    : scenario === "failed handoff" ? "a5" : platform === "ios" ? "a2" : "a1";
  loginAddress = `0x${accountSuffix.padStart(40, "0")}`;
  await signInFixture(platform);
  const tcw = lastTcw!;
  heldAccountDid = tcw.did;
  const sourceId = "synthetic-field-note";
  const body = "Invented field notes for the Tuesday demo.";
  using sql = new Database(":memory:");
  const kv = new Map<string, string | Uint8Array>();
  let refuseWrite = false;
  let pauseWrite = false;
  const writing = Promise.withResolvers<void>();
  const finishWrite = Promise.withResolvers<void>();
  Object.assign(tcw, {
    sql: { db: () => ({
      query: async (query: string, args: never[] = []) => ({ ok: true, data: { rows: sql.query(query).values(...args) } }),
      execute: async (query: string, args: never[] = []) => { sql.query(query).run(...args); return { ok: true, data: { rows: [] } }; },
    }) },
    kv: {
      put: async (key: string, value: string | Uint8Array, opts?: { ifNoneMatch?: string }) => {
        if (refuseWrite) return { ok: false, error: { code: "NETWORK_ERROR", message: "Synthetic refusal" } };
        if (pauseWrite) { writing.resolve(); await finishWrite.promise; }
        if (refuseWrite) return { ok: false, error: { code: "NETWORK_ERROR", message: "Synthetic refusal" } };
        if (opts?.ifNoneMatch === "*" && kv.has(key)) return { ok: false, error: { code: "KV_PRECONDITION_FAILED", message: "Already exists" } };
        kv.set(key, value);
        return { ok: true, data: { headers: {} } };
      },
      get: async (key: string) => kv.has(key)
        ? { ok: true, data: { data: kv.get(key) } }
        : { ok: false, error: { code: "KV_NOT_FOUND", message: "Missing" } },
    },
  });
  const recording = { id: sourceId, startedAt: 1_700_000_000_000, durationMs: 1_000, mimeType: "audio/mp4",
    sizeBytes: 4, silencedMs: 0, silencedEvents: 0, noSignalMs: 0 };
  expect(await ensureVoiceNoteIdentity(tcw)).toEqual({ status: "established" });
  await createVoiceNoteRow(tcw, recording, "Tuesday field notes", undefined, "web");
  const held = createHeldResultStore(tcw.did);
  await held.hold({ version: 1, did: tcw.did, spaceId: tcw.spaceId!, sourceId, engine: "private-cloud", provider: null,
    intent: { kind: "unknown" }, transcript: { rev: 1, sentences: [{ index: 0, text: body, start_time: 0, end_time: 1 }],
      metadata: {}, speakers: [] } });

  if (scenario === "reload") {
    const address = tcw.address().toLowerCase();
    localStorage.setItem(`tinycloud:session:${address}`, "synthetic persisted SDK session");
    const outboxKey = `tinychat.home.answer-unsent.v1:${tcw.spaceId}:["fixture-agent","meeting-card"]`;
    localStorage.setItem(outboxKey, JSON.stringify({ sourceId: "fixture-agent", cardId: "meeting-card",
      revision: 1, issuanceId: "first", outcome: "refused", at: new Date().toISOString(), text: "A local answer not yet sent" }));
    // A previous unreadable check sends the user to the App's recording review.
    listPendingGate = async () => { throw new Error("Recording list unavailable"); };
    await click("Test sign out");
    await waitForPendingVoiceNoteDialog();
    listPendingGate = undefined;
    await click("Try again", pendingDialog()!);
    await waitFor(() => findButton("Save first")?.disabled === false);
    pauseWrite = true;
    try {
      await click("Save first", pendingDialog()!);
      await writing.promise;
      refuseWrite = true;
      nativeRestoreAfterCrash = platform === "ios";
      await remount(platform);
      expect(host!.querySelector('[data-testid="authenticated-workspace"]')).not.toBeNull();
      expect(lastTcw?.did).toBe(tcw.did);
      expect(localStorage.getItem("xyz.tinycloud.tinychat:session")).not.toBeNull();
      expect(localStorage.getItem(outboxKey)).toContain("A local answer not yet sent");
      expect(await held.readHeld(sourceId)).not.toBeNull();
      expect(nativeApi.nativeSignOutPending()).toBe(false);
      expect(localStorage.getItem("xyz.tinycloud.tinychat:signout-pending")).toBeNull();
      expect(signOutEvents).toEqual([]);
    } finally {
      finishWrite.resolve();
      await settle();
    }
    return;
  }

  const factory = indexedDB;
  const open = factory.open.bind(factory);
  const legacyNotes = Promise.withResolvers<IDBDatabase>();
  const request = open(RECORDING_NOTES_DB);
  request.onsuccess = () => legacyNotes.resolve(request.result);
  request.onerror = () => legacyNotes.reject(request.error);
  (await legacyNotes.promise).close();
  factory.open = (name, version) => {
    if (name === RECORDING_NOTES_DB) throw new DOMException("Store unavailable", "UnknownError");
    return open(name, version);
  };
  listPendingGate = async () => { throw new Error("Recording list unavailable"); };
  try {
    await openSettingsConfirmation();
    expect(settingsDialog()?.textContent).toContain("There may be more.");
    expect(findButton("Save first")?.disabled).toBe(false);

    refuseWrite = true;
    await click("Save first");
    await waitFor(() => findButton("Try again")?.disabled === false, 1500);
    expect(await held.readHeld(sourceId)).not.toBeNull();
    expect(await readTranscriptCommit(tcw, sourceId)).toBeNull();

    refuseWrite = false;
    pauseWrite = platform === "ios";
    if (platform === "web") {
      listPendingGate = undefined;
      factory.open = open;
    }
    await click("Try again");
    if (platform === "ios") {
      await writing.promise;
      let handoffStarted = false;
      captureEngineWaitStarted = () => { handoffStarted = true; };
      if (scenario === "failed handoff") {
        captureEngineInstalled = true;
        accountHandoffGate = async () => { throw new Error("Synthetic capture handoff failure"); };
      }
      await act(async () => { endNativeSession!(); await tick(); });
      expect(handoffStarted).toBe(false);
      expect(localStorage.getItem("xyz.tinycloud.tinychat:session")).not.toBeNull();
      expect(signOutEvents).toEqual([]);
      await act(async () => { finishWrite.resolve(); await tick(); });
      if (scenario === "failed handoff") {
        await waitFor(() => findButton("Close")?.disabled === false);
        expect(findButton("Close")?.disabled).toBe(false);
        expect(localStorage.getItem("xyz.tinycloud.tinychat:session")).not.toBeNull();
        expect(signOutEvents).toEqual([]);
        await click("Close");
        expect(settingsDialog()).toBeNull();
        return;
      }
      await waitFor(() => settingsDialog() === null);
      expect(localStorage.getItem("xyz.tinycloud.tinychat:session")).toBeNull();
      expect(signOutEvents).toEqual(["sdk-signout"]);
    } else {
      await waitFor(() => settingsDialog()?.querySelector("h2")?.textContent === "Saved what we found", 1500);
      const next = [...settingsDialog()!.querySelectorAll("button")].find((button) => button.textContent === "Sign out")!;
      expect(next.disabled).toBe(true);
      await act(async () => next.click());
      expect(signOutEvents).toEqual([]);
      expect(localStorage.getItem("xyz.tinycloud.tinychat:session")).not.toBeNull();
      await waitFor(() => !next.disabled, 1500);
    }
    const committed = await readTranscriptCommit(tcw, sourceId);
    expect(committed?.rev).toBe(1);
    expect(kv.get(committed!.bodyKey)).toContain(body);
    expect(await held.readHeld(sourceId)).toBeNull();
    expect(deletedVoiceNoteIds).toEqual([]);
    if (platform === "web") {
      await click("Sign out", settingsDialog()!);
      await waitFor(() => signOutEvents.includes("openkey-widget") && localStorage.getItem("xyz.tinycloud.tinychat:session") === null);
      expect(signOutEvents).toEqual(["sdk-signout", "openkey-widget"]);
      expect(deletedVoiceNoteIds).toEqual([]);
    }
  } finally {
    finishWrite.resolve();
    factory.open = open;
  }
});

test.each([
  ["web", "empty"],
  ["web", "recording"],
  ["web", "unreadable"],
  ["tauri", "unreadable"],
  ["ios", "unreadable"],
  ["android", "unreadable"],
] as const)("%s can choose to sign out after repeated check failures (%s)", async (platform, result) => {
  realSettings = true;
  await signInFixture(platform);
  if (!nativeMode) {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const request = indexedDB.open(RECORDING_NOTES_DB);
    request.onsuccess = () => { request.result.close(); resolve(); };
    request.onerror = () => reject(request.error);
    await promise;
    const open = indexedDB.open.bind(indexedDB);
    indexedDB.open = (name, version) => {
      if (name === RECORDING_NOTES_DB) throw new DOMException("Store unavailable", "UnknownError");
      return open(name, version);
    };
  }
  if (result !== "empty") fixtureRecordings(["local-recording"]);
  listPendingGate = () => Promise.reject(new Error("Recordings unavailable"));

  await openSettingsConfirmation();
  await waitFor(() => findButton("Try again") !== undefined);
  await click("Try again");
  await waitFor(() => findButton("Try again") !== undefined);
  if (result !== "unreadable") listPendingGate = undefined;
  await click("Sign out anyway");

  if (result === "empty") {
    await waitForSignIn();
  } else if (result === "recording") {
    await waitForPendingVoiceNoteDialog();
    expect(pendingDialog()).not.toBeNull();
    await click("Close");
  } else {
    await waitForPendingVoiceNoteDialog();
    expect(pendingDialog()?.textContent).toContain("Couldn't check your recordings, so you're still signed in.");
    expect(findButton("Sign out anyway")).toBeUndefined();
  }
  expect(host!.querySelector('[data-testid="authenticated-workspace"]') !== null).toBe(result !== "empty");
  expect(deletedVoiceNoteIds).toEqual([]);
});

test("a recording seen during a partial check still needs its own approval", async () => {
  realSettings = true;
  await signInFixture("ios");
  fixtureRecordings(["not-yet-approved"]);
  const factory = indexedDB;
  const open = factory.open.bind(factory);
  const created = Promise.withResolvers<IDBDatabase>();
  const request = open(HELD_RESULTS_DB);
  request.onsuccess = () => created.resolve(request.result);
  request.onerror = () => created.reject(request.error);
  (await created.promise).close();
  factory.open = (name, version) => {
    if (name === HELD_RESULTS_DB) throw new DOMException("Store unavailable", "UnknownError");
    return open(name, version);
  };
  try {
    await openSettingsConfirmation();
    expect(settingsDialog()?.textContent).toContain("There may be more.");
    await click("Sign out anyway");
    await waitForPendingVoiceNoteDialog();
    expect(pendingDialog()).not.toBeNull();
    expect(deletedVoiceNoteIds).toEqual([]);
    await click("Close");
  } finally { factory.open = open; }
  expect(localStorage.getItem("xyz.tinycloud.tinychat:session")).not.toBeNull();
});

test.each([
  { platform: "ios", shown: [], fresh: "available", summary: "Sign out?" },
  { platform: "ios", shown: ["previous"], fresh: "available", summary: "1 recording isn't saved yet" },
  { platform: "web", shown: ["previous"], fresh: "available", summary: "1 recording is only in this browser" },
] as const)("$platform confirms the displayed recording inventory: $shown", async ({ platform, shown, fresh, summary }) => {
  realSettings = true;
  await signInFixture(platform);
  if (platform === "web") captureEngineInstalled = true;
  fixtureRecordings([...shown]);
  await openSettingsConfirmation();
  await waitFor(() => settingsDialog()?.textContent?.includes(summary) === true);
  expect(settingsDialog()?.textContent).toContain(summary);
  if (platform === "web") await click("More");
  fixtureRecordings([fresh]);
  await click(platform === "web" ? "Delete recording and sign out" : shown.length ? "Sign out anyway" : "Sign out", settingsDialog()!);
  await waitFor(() => pendingDialog() !== null || deletedVoiceNoteIds.length > 0);
  expect(pendingDialog()).not.toBeNull();
  expect(deletedVoiceNoteIds).toEqual([]);

  const finish = platform === "web" ? "Delete recording and sign out" : "Sign out anyway";
  fixtureRecordings(["next"]);
  if (platform === "web") await click("More");
  await click(finish);
  expect(deletedVoiceNoteIds).toEqual([]);
  if (platform === "web") await click("More");
  await click(finish);
  await waitFor(() => deletedVoiceNoteIds.length > 0);
  expect(deletedVoiceNoteIds).toEqual(["next"]);
});

test("browser sign-in mounts the workspace; committed A sign-out clears storage UI before B becomes ready", async () => {
  await mount("web");
  await click("Sign in");
  await settle();
  expect(signInCalls).toBe(1);
  expect(verifyCalls).toBe(1);
  expect(host!.querySelector('[data-testid="authenticated-workspace"]')).toBeTruthy();
  // OpenKey's authorize frame (it offers renewal, TC-2872); still no app-key grants in the signed manifest.
  const config = lastSignInConfig as unknown as { openkey?: { mode?: unknown }; manifest: Record<string, unknown> };
  expect(config.openkey).toMatchObject({ mode: "iframe", expiryChangeable: true });
  expect("keys" in config.manifest).toBe(false);
  expect("keys_app_id" in config.manifest).toBe(false);

  await act(async () => { reportStorageError({ code: "STORAGE_QUOTA_EXCEEDED", message: "full" }); await tick(); });
  expect(isStorageReadOnly()).toBe(true);
  expect(host!.textContent).toContain("Storage full");

  let started!: () => void;
  const startedPromise = new Promise<void>((resolve) => { started = resolve; });
  signOutStarted = started;
  releaseSignOut = () => {};
  await click("Test sign out");
  await waitForSignIn();
  await startedPromise;
  expect(Boolean(host!.querySelector('[data-testid="authenticated-workspace"]'))).toBe(false);
  await act(async () => { releaseSignOut?.(); releaseSignOut = null; await tick(); await tick(); });
  await settle();
  expect(host!.querySelector('[data-testid="authenticated-workspace"]')).toBeNull();
  expect(host!.textContent).toContain("You're signed out of TinyCloud One, but still signed in to OpenKey on this device. To use another account, sign out at openkey.so first.");
  expect(host!.textContent).not.toContain("Storage full");
  expect(isStorageReadOnly()).toBe(false);

  loginAddress = "0x00000000000000000000000000000000000000b2";
  await click("Sign in");
  await settle();
  expect(signInCalls).toBe(2);
  expect(verifyCalls).toBe(2);
  expect(host!.querySelector('[data-testid="authenticated-workspace"]')).toBeTruthy();
  expect(host!.textContent).not.toContain("Storage full");
  await click("Test sign out");
  await waitForSignIn();
  loginAddress = "0x00000000000000000000000000000000000000a1";
  await click("Sign in");
  await settle();
  expect(signInCalls).toBe(3);
  expect(verifyCalls).toBe(3);
  expect(host!.querySelector('[data-testid="authenticated-workspace"]')).toBeTruthy();
  expect(host!.textContent).not.toContain("Storage full");
});
test("web sign-out signs out the OpenKey session that signed in, so OpenKey stops that sign-in's renewal lease; the receipt leaves the device", async () => {
  await mount("web");
  await click("Sign in");
  await settle();
  // The sign-in asked OpenKey for renewal through the client the wallet connection returned.
  expect((lastSignInConfig as { openkey?: { client?: unknown } }).openkey?.client).toBeTruthy();
  expect(connectedOpenKey).toBeTruthy();
  const receiptKey = `tinychat:renewal-receipt:${loginAddress.toLowerCase()}`;
  window.localStorage.setItem(receiptKey, JSON.stringify({ leaseCid: "the sign-in lease" }));

  const { promise: startedPromise, resolve: started } = Promise.withResolvers<void>();
  signOutStarted = started;
  await click("Test sign out");
  await startedPromise;
  // The same OpenKey client, so the same OpenKey session, signs itself out: OpenKey stops the lease recorded under it.
  expect(signedOutOpenKey).toBe(connectedOpenKey);
  expect(window.localStorage.getItem(receiptKey)).toBeNull();
  await settle();
});
test("web sign-out clears SDK and app sessions before a hung OpenKey confirmation returns, then restores signed out", async () => {
  await mount("web");
  await click("Sign in");
  await settle();
  const address = loginAddress.toLowerCase();
  const did = `did:pkh:eip155:1:${loginAddress}`;
  const spaceId = `space-${loginAddress.slice(-2)}`;
  window.localStorage.setItem(`tinycloud:session:${address}`, JSON.stringify({
    address: loginAddress,
    chainId: 1,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  }));
  window.localStorage.setItem(`tinycloud:session:runtime-grants:${address}`, "runtime grants");
  window.localStorage.setItem("tinycloud:session:active-address", address);
  window.localStorage.setItem("xyz.tinycloud.tinychat:session", JSON.stringify({
    token: "stored-session",
    expiresAt: Date.now() + 60_000,
    address: loginAddress,
  }));
  expect(window.localStorage.getItem(`tinycloud:session:${address}`)).not.toBeNull();
  expect(window.localStorage.getItem("tinycloud:session:active-address")).toBe(address);
  expect(window.localStorage.getItem("xyz.tinycloud.tinychat:session")).not.toBeNull();

  const perAddressKeys = [
    `tinychat:index:${did}`,
    `xyz.tinycloud.tinychat:manifest-revision:${address}`,
    `exo-audio-receipt-pass:${did}:${spaceId}`,
    `exo.voiceNotes.partialAudio.${encodeURIComponent(did)}.${encodeURIComponent(spaceId)}`,
  ];
  for (const key of perAddressKeys) window.localStorage.setItem(key, "account data");
  window.localStorage.setItem("xyz.tinycloud.tinychat:auth-kind", "native");
  window.localStorage.setItem("exo.capture.transitionGen", "7");
  window.localStorage.setItem("exo.voiceNotes.partialAudio.signed-out.local", "local recording");
  expect(lastTcw).toBeTruthy();
  lastTcw!.replication = {
    purgeLocalCopy: async () => { signOutEvents.push("replica-purge"); return { ok: true }; },
  };

  let started!: () => void;
  const startedPromise = new Promise<void>((resolve) => { started = resolve; });
  signOutStarted = started;
  releaseSignOut = () => {};
  await click("Test sign out");
  await waitForSignIn();
  await startedPromise;

  expect(Boolean(host!.querySelector('[data-testid="authenticated-workspace"]'))).toBe(false);
  expect(window.localStorage.getItem(`tinycloud:session:${address}`)).toBeNull();
  expect(window.localStorage.getItem(`tinycloud:session:runtime-grants:${address}`)).toBeNull();
  expect(window.localStorage.getItem("tinycloud:session:active-address")).toBeNull();
  expect(window.localStorage.getItem("xyz.tinycloud.tinychat:session")).toBeNull();
  expect(perAddressKeys.every((key) => window.localStorage.getItem(key) === null)).toBe(true);
  expect(window.localStorage.getItem("exo.capture.transitionGen")).toBe("7");
  expect(window.localStorage.getItem("exo.voiceNotes.partialAudio.signed-out.local")).toBe("local recording");
  expect(widgetSawSessionsCleared).toBe(true);
  expect(signOutEvents).toEqual(["sdk-signout", "openkey-widget"]);
  expect(window.localStorage.getItem("xyz.tinycloud.tinychat:auth-kind")).toBeNull();
  expect(captureInstallCalls).toBeGreaterThan(0);

  await act(async () => { releaseSignOut?.(); releaseSignOut = null; await tick(); });
  await remount("web");
  await waitForSignIn();
  expect(Boolean(host!.querySelector('[data-testid="authenticated-workspace"]'))).toBe(false);
});
test("TC-2883 a production sign-out with binding paused erases the copy this client never bound, and warns when that fails", async () => {
  await mount("web");
  await click("Sign in");
  await settle();
  expect(lastTcw!.replication).toBeUndefined();
  window.localStorage.setItem(REPLICATION_COPY_KEY, `did:pkh:eip155:1:${loginAddress}`);
  let failRemoval!: () => void;
  removeCopyOutcome = new Promise((resolve) => { failRemoval = () => resolve({ status: "failed", code: "DELETE_BLOCKED" }); });
  bindPaused = true; // a production build
  await click("Test sign out");
  await waitForSignIn();
  expect(removeCopyCalls).toHaveLength(1);
  expect(host!.textContent).not.toContain(REPLICA_PURGE_FAILED_WARNING);
  await act(async () => { failRemoval(); await tick(); });
  await settle();
  expect(host!.textContent).toContain(REPLICA_PURGE_FAILED_WARNING);
});

test("TC-2883 with binding not paused (dev builds), sign-out leaves an unbound copy to the next page load", async () => {
  await mount("web");
  await click("Sign in");
  await settle();
  window.localStorage.setItem(REPLICATION_COPY_KEY, `did:pkh:eip155:1:${loginAddress}`);
  await click("Test sign out");
  await waitForSignIn();
  expect(removeCopyCalls).toHaveLength(0);
});

test("a restore finishing after local sign-out cannot restore the session", async () => {
  await mount("web");
  await click("Sign in");
  await settle();
  const address = loginAddress.toLowerCase();
  window.localStorage.setItem(`tinycloud:session:${address}`, "sdk session");
  window.localStorage.setItem("tinycloud:session:active-address", address);
  window.localStorage.setItem("xyz.tinycloud.tinychat:session", JSON.stringify({
    token: "stored-session",
    expiresAt: Date.now() + 60_000,
    address: loginAddress,
  }));

  let started!: () => void;
  const startedPromise = new Promise<void>((resolve) => { started = resolve; });
  restorePause = true;
  restoreStarted = started;
  if (root) await act(async () => root!.unmount());
  host?.remove();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<BrowserRouter><PlatformContext.Provider value="web"><App /></PlatformContext.Provider></BrowserRouter>);
  });
  const didStart = await Promise.race([
    startedPromise.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1_000)),
  ]);
  expect(didStart).toBe(true);
  expect(clearAppSession).toBeTruthy();

  await act(async () => { clearAppSession!(); await tick(); });
  expect(window.localStorage.getItem(`tinycloud:session:${address}`)).toBeNull();
  expect(host!.querySelector('[data-testid="authenticated-workspace"]')).toBeNull();

  await act(async () => { releaseRestore?.(); releaseRestore = null; await tick(); await tick(); });
  await waitForSignIn();
  expect(host!.querySelector('[data-testid="authenticated-workspace"]')).toBeNull();
  expect(cleanedClients).toBe(1);
});

test("TC-2785 sign-out offers keep, delete and cancel and retains local-only notes on keep", async () => {
  const address = loginAddress.toLowerCase();
  const did = `did:pkh:eip155:1:${loginAddress}`;
  setPendingVoiceNotes([{
    id: "pending-note",
    owner: did,
    ledger: { audio: { state: "pending" } },
  }]);
  await mount("web");
  await click("Sign in");
  await settle();
  window.localStorage.setItem(`tinycloud:session:${address}`, "sdk session");
  window.localStorage.setItem("tinycloud:session:active-address", address);
  window.localStorage.setItem("xyz.tinycloud.tinychat:session", "app session");

  await click("Test sign out");
  await settle();
  await waitForPendingVoiceNoteDialog();
  expect(findButton("Keep and sign out")?.disabled).toBe(false);
  expect(findButton("Delete recording and sign out")?.closest("[hidden]")).not.toBeNull();
  expect(window.localStorage.getItem(`tinycloud:session:${address}`)).not.toBeNull();
  expect(signOutEvents).toEqual([]);
  expect(window.localStorage.getItem("xyz.tinycloud.tinychat:signout-pending")).toBeNull();
  await click("Close");
  expect(host!.querySelector('[data-testid="authenticated-workspace"]')).toBeTruthy();
  await click("Test sign out");
  await settle();
  await waitForPendingVoiceNoteDialog();
  await click("Keep and sign out");
  await waitForSignIn();
  expect(deletedVoiceNoteIds).toEqual([]);
  expect(host!.querySelector('[data-testid="authenticated-workspace"]')).toBeNull();
  expect(window.localStorage.getItem(`tinycloud:session:${address}`)).toBeNull();
  expect(window.localStorage.getItem("xyz.tinycloud.tinychat:signout-pending")).toBeNull();
});
test("sign-out explains when checking whether pending voice notes are saved fails", async () => {
  await mount("web");
  await click("Sign in");
  await settle();
  authStorage.localStorage.setItem(pendingVoiceNotesCheckFailureKey, "true");
  await click("Test sign out");
  await settle();
  const message = "Couldn't check your recordings, so you're still signed in.";
  expect(host!.querySelector('[role="alert"]')?.textContent).toBe(message);
  expect(host!.querySelector('[data-testid="authenticated-workspace"]')).toBeTruthy();

  await click("Close");
  authStorage.localStorage.removeItem(pendingVoiceNotesCheckFailureKey);
  fixtureRecordings(["current"]);
  await click("Test sign out");
  await waitForPendingVoiceNoteDialog();
  authStorage.localStorage.setItem(pendingVoiceNotesCheckFailureKey, "true");
  await click("More");
  await click("Delete recording and sign out");
  expect(pendingDialog()?.textContent).toContain(message);
  expect(findButton("Try again")?.disabled).toBe(false);
  expect(deletedVoiceNoteIds).toEqual([]);
});

test.each(["web", "tauri"] as const)("%s with capture installed still checks owned local recording work", async (platform) => {
  realSettings = true;
  await signInFixture(platform);
  captureEngineInstalled = true;
  // A record with durable audio can still have local work that sign-out discards.
  localStorage.setItem(`exo.voiceNotes.privateCloudJobs:${lastTcw!.did}`, JSON.stringify({
    "invented-source": { attemptId: "attempt" },
  }));
  await openSettingsConfirmation();
  expect(settingsDialog()?.querySelector("h2")?.textContent).toBe("Couldn't check for unsaved work");
  expect(findButton("Try again")?.disabled).toBe(false);
  await click("Close");
  localStorage.removeItem(`exo.voiceNotes.privateCloudJobs:${lastTcw!.did}`);
  localStorage.setItem("exo.voiceNotes.privateCloudJobs:did:unrelated", JSON.stringify({
    "invented-source": { attemptId: "attempt" },
  }));
  await openSettingsConfirmation();
  expect(settingsDialog()?.querySelector("h2")?.textContent).toBe("Sign out?");
});

test.each(["web", "tauri"] as const)("%s with capture installed does not clear an unreadable Markdown inventory", async (platform) => {
  realSettings = true;
  await signInFixture(platform);
  captureEngineInstalled = true;
  const did = lastTcw!.did;
  const key = (owner: string | null, id: string) => JSON.stringify([owner, id]);
  const localKey = (owner: string | null, id: string) => RECORDING_NOTE_LOCAL_PREFIX + key(owner, id);
  const local = localKey(did, "fixture-local");
  const legacy = RECORDING_NOTE_LOCAL_PREFIX + "fixture-legacy";
  const request = indexedDB.open(RECORDING_NOTES_DB, 2);
  request.onupgradeneeded = () => { request.result.createObjectStore(RECORDING_NOTES_STORE, { keyPath: "storageId" }); };
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const put = (...notes: object[]) => new Promise<void>((resolve, reject) => {
    const tx = db.transaction(RECORDING_NOTES_STORE, "readwrite");
    for (const note of notes) tx.objectStore(RECORDING_NOTES_STORE).put(note);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  const note = (recordingId: string, md: string) => ({ recordingId, md, revision: 1,
    createdAt: "2026-01-01T12:00:00Z", editedAt: "2026-01-01T12:00:00Z" });
  const { collectSignOutUnsentInventory } = await import("@/lib/signOutUnsentInventory");
  const check = async (complete: boolean) => {
    await openSettingsConfirmation();
    expect(settingsDialog()?.querySelector("h2")?.textContent)
      .toBe(complete ? "Sign out?" : "Couldn't check for unsaved work");
    if (!complete) {
      expect(findButton("Try again")?.disabled).toBe(false);
      expect(await collectSignOutUnsentInventory({ did, spaceId: lastTcw!.spaceId ?? null, platform }))
        .toMatchObject({ voiceRecordings: 0, voiceRecordingIds: [], indeterminate: true });
    }
    await click("Close");
  };
  try {
    localStorage.setItem(localKey("did:other", "same-id"), "{truncated");
    localStorage.setItem(localKey(did, "empty"), JSON.stringify(note("empty", "   ")));
    localStorage.setItem(localKey(did, "deleted"), JSON.stringify({ recordingId: "deleted", deleted: true }));
    await put({ ...note("synced", "Already saved"), storageId: key(did, "synced"), syncedRevision: 1 },
      { storageId: key("did:other", "same-id"), recordingId: "same-id", md: "Not our note" });
    await check(true);

    localStorage.setItem(local, "{truncated");
    await check(false);
    localStorage.removeItem(local);
    localStorage.setItem(legacy, JSON.stringify(note("fixture-legacy", "Unclaimed work")));
    await check(false);
    localStorage.removeItem(legacy);

    await put({ storageId: key(did, "broken"), recordingId: "broken", md: "Unconfirmed work" });
    await check(false);
    await put({ ...note("broken", "Now saved"), storageId: key(did, "broken"), syncedRevision: 1 });
    await check(true);
  } finally { db.close(); }
});

test("a blocked notes upgrade from Settings cannot authorize deletion or show a clean check", async () => {
  realSettings = true;
  await signInFixture("web");
  captureEngineInstalled = true;
  fixtureRecordings(["approved-recording"]);
  const factory = indexedDB;
  const open = factory.open.bind(factory);
  const request = open(RECORDING_NOTES_DB, 1);
  request.onupgradeneeded = () => { request.result.createObjectStore("notes", { keyPath: "recordingId" }); };
  const blocker = await new Promise<IDBDatabase>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    await openSettingsConfirmation();
    await click("More", settingsDialog()!);
    await click("Delete recording and sign out", settingsDialog()!);
    await waitForPendingVoiceNoteDialog();
    expect(pendingDialog()?.textContent).toContain("Couldn't open your recording notes");
    expect(findButton("Try again")?.disabled).toBe(false);
    expect(pendingDialog()?.textContent).not.toContain("Your Feed, chats and notes stay in your account.");
    expect([...pendingDialog()!.querySelectorAll("button")].some((button) => /sign out/i.test(button.textContent ?? ""))).toBe(false);
    expect(signOutEvents).toEqual([]);
    expect(deletedVoiceNoteIds).toEqual([]);
  } finally {
    blocker.close();
  }
  await click("Try again", pendingDialog()!);
  await waitForPendingVoiceNoteDialog();
  expect(pendingDialog()?.textContent).toContain("1 recording is only in this browser");
  expect(deletedVoiceNoteIds).toEqual([]);
});

test("review Send first confirms the Feed answer, then waits for a new sign-out tap", async () => {
  await signInFixture("web");
  const space = lastTcw!.spaceId!;
  const answer = { sourceId: "fixture-agent", cardId: "card", issuanceId: "issuance",
    revision: 1, responseId: "answer", text: "An invented reply", at: new Date().toISOString() };
  holdAnswer(space, answer);
  listPendingGate = async () => { throw new Error("Recording list unavailable"); };
  await click("Test sign out");
  await waitForPendingVoiceNoteDialog();
  listPendingGate = undefined;
  await click("Try again", pendingDialog()!);
  await waitForPendingVoiceNoteDialog();
  const wrote = Promise.withResolvers<void>();
  flushAnswers = async (_tcw, _bound, options) => {
    expect(options?.keepUnsent).toBe(true);
    expect(isHeld(space, answer)).toBe(true);
    releaseAnswer(space, answer);
    wrote.resolve();
  };
  await click("Send first", pendingDialog()!);
  await wrote.promise;
  await waitFor(() => pendingDialog()?.querySelector("h2")?.textContent === "Sent what we found");
  const next = [...pendingDialog()!.querySelectorAll("button")].find((button) => button.textContent === "Sign out")!;
  expect(next.disabled).toBe(true);
  await act(async () => next.click());
  expect(localStorage.getItem(heldAnswerKey(space, answer))).toBeNull();
  expect(localStorage.getItem("xyz.tinycloud.tinychat:session")).not.toBeNull();
  expect(signOutEvents).toEqual([]);
  await waitFor(() => !next.disabled);
  flushAnswers = undefined;
  await click("Sign out", pendingDialog()!);
  await waitForSignIn();
  expect(signOutEvents).toContain("sdk-signout");
});

test("recording review reports remaining work after saving and follows offline changes", async () => {
  await signInFixture("ios");
  setPendingVoiceNotes([{ id: "unclaimed-recording" }]);
  await click("Test sign out");
  await waitForPendingVoiceNoteDialog();
  await click("Save first", pendingDialog()!);
  await waitFor(() => findButton("Try again")?.disabled === false);
  expect(pendingDialog()?.textContent).toContain("Couldn't save it.");
  const oldOnline = Object.getOwnPropertyDescriptor(navigator, "onLine");
  try {
    Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
    await act(async () => { window.dispatchEvent(new Event("offline")); });
    expect(pendingDialog()?.textContent).toContain("You're offline");
    expect(findButton("Stay signed in")?.disabled).toBe(false);
    Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
    await act(async () => { window.dispatchEvent(new Event("online")); });
    expect(findButton("Try again")?.disabled).toBe(false);
  } finally {
    if (oldOnline) Object.defineProperty(navigator, "onLine", oldOnline);
    else Reflect.deleteProperty(navigator, "onLine");
  }
});

test("the pending-note dialog uses plural copy for multiple voice notes", async () => {
  const did = `did:pkh:eip155:1:${loginAddress}`;
  setPendingVoiceNotes([
    { id: "pending-note-1", owner: did, ledger: { audio: { state: "pending" } } },
    { id: "pending-note-2", owner: did, ledger: { audio: { state: "pending" } } },
  ]);
  await mount("web");
  await click("Sign in");
  await settle();
  await click("Test sign out");
  await settle();
  await waitForPendingVoiceNoteDialog();
  expect(document.body.querySelector('[data-testid="pending-voice-note-signout"]')?.textContent)
    .toContain("2 recordings are only in this browser");
  await click("More");
  expect(findButton("Delete recordings and sign out")?.closest("[hidden]")).toBeNull();
});

test("failed pending-note deletion keeps the owner signed in with recovery copy", async () => {
  const address = loginAddress.toLowerCase();
  const did = `did:pkh:eip155:1:${loginAddress}`;
  setPendingVoiceNotes([{ id: "pending-note-delete-failure", owner: did, ledger: { audio: { state: "pending" } } }]);
  authStorage.localStorage.setItem(pendingVoiceNotesDeleteFailureKey, "true");
  await mount("web");
  await click("Sign in");
  await settle();
  window.localStorage.setItem(`tinycloud:session:${address}`, "sdk session");
  await click("Test sign out");
  await settle();
  await waitForPendingVoiceNoteDialog();
  await click("More");
  await click("Delete recording and sign out");
  await settle();
  expect(document.body.querySelector('[data-testid="pending-voice-note-signout"] [role="alert"]')?.textContent)
    .toBe("Couldn't delete all your voice notes, so you're still signed in. Try again.");
  expect(host!.querySelector('[data-testid="authenticated-workspace"]')).toBeTruthy();
  expect(window.localStorage.getItem(`tinycloud:session:${address}`)).not.toBeNull();
  expect(host!.textContent).not.toContain("You're still signed in on this tab. If you reload or close it, you'll need to sign in again.");
});

test("a failed note deletion with a retained sign-out fence reports the signed-in state", async () => {
  const address = loginAddress.toLowerCase();
  const did = `did:pkh:eip155:1:${loginAddress}`;
  setPendingVoiceNotes([{ id: "pending-note-fenced-delete", owner: did, ledger: { audio: { state: "pending" } } }]);
  authStorage.localStorage.setItem(pendingVoiceNotesDeleteFailureKey, "true");
  await mount("web");
  await click("Sign in");
  await settle();
  window.localStorage.setItem(`tinycloud:session:${address}`, "sdk session");
  await click("Test sign out");
  await settle();
  await waitForPendingVoiceNoteDialog();

  const storage = window.localStorage;
  const fenceKey = "xyz.tinycloud.tinychat:signout-pending";
  const originalRemoveItem = storage.removeItem.bind(storage);
  Object.defineProperty(storage, "removeItem", {
    configurable: true,
    value: (key: string) => {
      if (key === fenceKey) throw new Error("storage unavailable");
      originalRemoveItem(key);
    },
  });
  try {
    await click("More");
    await click("Delete recording and sign out");
    await settle();
    expect(document.body.querySelector('[data-testid="pending-voice-note-signout"] [role="alert"]')?.textContent)
      .toBe("Couldn't delete all your voice notes, so you're still signed in. Try again.");
    expect(host!.textContent)
      .toContain("You're still signed in on this tab. If you reload or close it, you'll need to sign in again.");
    expect(host!.textContent)
      .not.toContain("You're signed out of TinyCloud One, but this device didn't finish clearing your session.");
    expect(host!.querySelector('[data-testid="authenticated-workspace"]')).toBeTruthy();
    expect(window.localStorage.getItem(`tinycloud:session:${address}`)).not.toBeNull();
    expect(window.localStorage.getItem(fenceKey)).not.toBeNull();
  } finally {
    Object.defineProperty(storage, "removeItem", { configurable: true, value: originalRemoveItem });
  }
});

test("sign-out recovery copy distinguishes a local-clear failure from an unfinished SDK cleanup", async () => {
  await mount("web");
  await click("Sign in");
  await settle();
  const storage = window.localStorage;
  const fenceKey = "xyz.tinycloud.tinychat:signout-pending";
  const originalSetItem = storage.setItem.bind(storage);
  Object.defineProperty(storage, "setItem", {
    configurable: true,
    value: (key: string, value: string) => {
      if (key === fenceKey) throw new Error("storage unavailable");
      originalSetItem(key, value);
    },
  });
  try {
    await click("Test sign out");
    await settle();
    expect(host!.querySelector('[role="alert"]')?.textContent)
      .toBe("Couldn't sign you out on this device. You're still signed in. Try again.");
    expect(host!.querySelector('[data-testid="authenticated-workspace"]')).toBeTruthy();
  } finally {
    Object.defineProperty(storage, "setItem", { configurable: true, value: originalSetItem });
  }

  lastTcw!.signOut = async () => { throw new Error("SDK cleanup failed"); };
  await click("Test sign out");
  await waitForSignIn();
  expect(host!.textContent)
    .toContain("You're signed out of TinyCloud One, but this device didn't finish clearing your session. Sign in again, then sign out.");

  const originalRemoveItem = storage.removeItem.bind(storage);
  Object.defineProperty(storage, "removeItem", {
    configurable: true,
    value: (key: string) => {
      if (key === fenceKey) throw new Error("storage unavailable");
      originalRemoveItem(key);
    },
  });
  try {
    await click("Sign in");
    await settle();
    expect(host!.textContent)
      .toContain("Sign-out didn't finish on this device. Sign in again, then sign out.");
  } finally {
    Object.defineProperty(storage, "removeItem", { configurable: true, value: originalRemoveItem });
  }
});

test("a delayed SDK session write after a hung sign-out cannot restore across reloads", async () => {
  await mount("web");
  await click("Sign in");
  await settle();
  const address = loginAddress.toLowerCase();
  const appSession = JSON.stringify({ token: "app-session", expiresAt: Date.now() + 60_000, address: loginAddress });
  window.localStorage.setItem("xyz.tinycloud.tinychat:session", appSession);
  const restoresBeforeSignOut = restoreCalls;
  lastTcw!.signOut = () => new Promise<void>(() => {});
  let releaseLateWrite!: () => void;
  const lateWrite = new Promise<void>((resolve) => {
    releaseLateWrite = () => {
      window.localStorage.setItem(`tinycloud:session:${address}`, "late SDK session");
      window.localStorage.setItem("tinycloud:session:active-address", address);
      window.localStorage.setItem("xyz.tinycloud.tinychat:session", appSession);
      resolve();
    };
  });

  await click("Test sign out");
  await waitForSignIn();
  expect(window.localStorage.getItem("xyz.tinycloud.tinychat:signout-pending")).not.toBeNull();
  expect(window.localStorage.getItem(`tinycloud:session:${address}`)).toBeNull();

  jest.useFakeTimers();
  try {
    await act(async () => {
      jest.advanceTimersByTime(5_100);
      for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    });
  } finally {
    jest.useRealTimers();
  }

  expect(window.localStorage.getItem("xyz.tinycloud.tinychat:session")).toBeNull();
  await remount("web");
  await waitForSignIn();
  expect(restoreCalls).toBe(restoresBeforeSignOut);
  expect(host!.querySelector('[data-testid="authenticated-workspace"]')).toBeNull();
  expect(window.localStorage.getItem(`tinycloud:session:${address}`)).toBeNull();
  expect(window.localStorage.getItem("tinycloud:session:active-address")).toBeNull();

  // A storage write that began before logout may finish after the first new App boot.
  releaseLateWrite();
  await lateWrite;
  await remount("web");
  await waitForSignIn();
  expect(restoreCalls).toBe(restoresBeforeSignOut);
  expect(window.localStorage.getItem("xyz.tinycloud.tinychat:session")).toBeNull();
  expect(window.localStorage.getItem(`tinycloud:session:${address}`)).toBeNull();
  expect(window.localStorage.getItem("tinycloud:session:active-address")).toBeNull();

  loginAddress = "0x00000000000000000000000000000000000000b2";
  await click("Sign in");
  await settle();
  const otherAddress = loginAddress.toLowerCase();
  window.localStorage.setItem(`tinycloud:session:${otherAddress}`, "new account session");
  window.localStorage.setItem("tinycloud:session:active-address", otherAddress);
  window.localStorage.setItem("xyz.tinycloud.tinychat:session", JSON.stringify({
    token: "account-b-session",
    expiresAt: Date.now() + 60_000,
    address: loginAddress,
  }));
  const restoresBeforeOtherAccount = restoreCalls;
  await remount("web");
  expect(restoreCalls).toBe(restoresBeforeOtherAccount + 1);
  expect(host!.querySelector('[data-testid="authenticated-workspace"]')).toBeTruthy();
  expect(window.localStorage.getItem("xyz.tinycloud.tinychat:signout-pending")).toContain(address);
});


test("native interactive sign-in mounts the authenticated workspace", async () => {
  nativeMode = true;
  await mount("ios");
  await waitFor(() => host!.querySelector('[data-testid="native-sign-in"]') !== null);
  expect(host!.querySelector('[data-testid="native-sign-in"]')).toBeTruthy();
  await click("Continue with Google");
  await settle();
  expect(host!.querySelector('[data-testid="authenticated-workspace"]')).toBeTruthy();
});

test("mounted App shows one shared read-only notice outside Settings and keeps Settings detail there", async () => {
  await mount("web");
  await click("Sign in");
  await settle();
  await act(async () => {
    reportStoragePlanTier("free");
    reportStorageError({ code: "STORAGE_QUOTA_EXCEEDED", message: "full" });
    await tick();
  });

  const globalNotice = host!.querySelector('[data-testid="app-storage-read-only-notice"]');
  expect(globalNotice?.textContent).toContain(STORAGE_READ_ONLY_NOTICE);
  expect(globalNotice?.textContent).not.toContain(STORAGE_FULL_RECORDING_LINE);
  expect(host!.querySelectorAll('[aria-label="Storage full"]')).toHaveLength(1);

  await navigate("/chat/settings");
  expect(host!.querySelector('[data-testid="app-storage-read-only-notice"]')).toBeNull();
  const settingsBanner = host!.querySelector('[data-testid="settings-storage-full-banner"]');
  expect(settingsBanner?.textContent).toContain(STORAGE_FULL_DETAIL.free);
  expect(host!.querySelectorAll('[aria-label="Storage full"]')).toHaveLength(1);
});


test("TC-2785 native iOS retains the blocking Save/Delete flow until its ownership port", async () => {
  const did = `did:pkh:eip155:1:${loginAddress}`;
  setPendingVoiceNotes([{ id: "ios-only-copy", owner: did, ledger: { audio: { state: "pending" } } }]);
  await mount("ios");
  await click("Sign in");
  await settle();
  await click("Test sign out");
  await settle();
  await waitForPendingVoiceNoteDialog();
  expect(findButton("Save first")?.disabled).toBe(false);
  expect(findButton("Keep and sign out")).toBeUndefined();
  expect(host!.querySelector('[data-testid="authenticated-workspace"]')).toBeTruthy();
});

test("TC-2785 a local-result clear failure releases the sign-out fence and keeps the session", async () => {
  await mount("web");
  await click("Sign in");
  await settle();
  const factory = globalThis.indexedDB;
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: {
    open(name: string, version?: number) {
      if (name === "exo-held-results") throw new Error("device storage unavailable");
      return factory.open(name, version);
    },
  } });
  await click("Test sign out");
  await settle();
  expect(host!.querySelector('[data-testid="authenticated-workspace"]')).toBeTruthy();
  expect(window.localStorage.getItem("xyz.tinycloud.tinychat:signout-pending")).toBeNull();
  expect(signOutEvents).toEqual([]);
});

test("a restart that finds a sign-out still pending clears the owner's held answers, unsent answers and post drafts, whatever their space", async () => {
  const address = loginAddress.toLowerCase();
  const storage = authStorage.localStorage;
  // A restart has no client and no space to clear by: these carry the owner's words and must not outlive the account.
  const answers = ['tinychat.home.answer-outbox.v1:space-a:["agent","card",1,"issuance"]', 'tinychat.home.answer-unsent.v1:space-b:["agent","card"]', 'tinychat.home.post-draft.v1:space-c:["agent","card"]'];
  for (const key of answers) storage.setItem(key, "{}");
  storage.setItem("tinycloud:session:active-address", address);
  storage.setItem(`tinycloud:session:${address}`, "sdk session");
  storage.setItem("xyz.tinycloud.tinychat:signout-pending", `restart-token|${address}`);
  await mount("web");
  await waitForSignIn();
  expect(host!.querySelector('[data-testid="authenticated-workspace"]')).toBeNull();
  for (const key of answers) expect(storage.getItem(key)).toBeNull();
});
