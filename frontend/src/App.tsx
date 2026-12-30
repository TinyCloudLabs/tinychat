import {
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useLocation, useNavigate } from "react-router-dom";
import OpenKey from "@openkey/sdk";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import type { NativeSession, OpenKeyNative } from "@openkey/sdk-capacitor";
import { logSession } from "./lib/debugLog";
import { getAppSessionStore } from "./lib/androidSessionStore";
import {
  clearPersistedSession,
  connectWallet,
  createAndSignIn,
  createTinyCloudWeb,
  createApiClient,
  loadRenewalReceipt,
  renewalVerifyProof,
  requestNonce,
  restoreTinyCloudWebSession,
  verifyRenewedSession,
  verifySession,
} from "@tinyboilerplate/client";
import {
  CONNECTORS_KV_PREFIX,
  manifestCarriesBundle,
  OFFERED_CHAT_MODELS,
  offeredChatModelContextTokens,
} from "@tinyboilerplate/core";
import { baseSignInManifest, homeFeaturesToRequest, webRestoreManifest, webSignInManifest, readHomeFeatures, type HomeFeature } from "./lib/homeFeatures";
import { reauthorizeHome } from "./lib/homeReauthorize";
import { homeWorkBusyNow, useInFlightWork, type InFlightWork } from "./lib/inFlightWork";
import { HomeFeatureAccessContext, HomeFeatureGate, useHomeFeatureAccessState, type FeatureAccessOutcome, type RequestFeatureAccess } from "./shell/homeFeatureAccess";
import { deferOriginMove } from "./lib/originMove";
import { enableWebCaptureEngine } from "./lib/voiceNotes/web/registerWebEngine";
import { replicationConfigPatch, startReplicationFill, stopReplicationFill } from "./lib/replication/replicationClient";
import { markAppFirstLoadSettled } from "./lib/replication/replicationFirstLoad";
import { rememberReplicationPrincipal, replicationCopyMayExist } from "./lib/replication/replicationCopyMarker";
import { isReplicationBindPaused } from "./lib/replication/replicationFlag";
import { purgeReplicaCopyWhenOffOnce } from "./lib/replication/replicationOffPurge";
import { replicationRestorePatch } from "./lib/replication/replicationRestore";
import { markReadOnlySession, readOnlyAccountProvider } from "./lib/replication/readOnlyAccountProvider";
import { replicationPrincipalFor } from "./lib/replication/replicationOptIn";
import { clientHasReplication, REPLICA_PURGE_FAILED_WARNING, signOutReplicaAware } from "./lib/replication/replicationSignOut";
import { bindNativeProjectionStore, nativeProjectionStoreFor, wipeNativeReplicaOnSignOut } from "./lib/replication/nativeReplicaStore";
import { removeLocalCopyNow } from "./lib/replication/replicationSwitch";
import { clearSignedOutAccountStorage, clearSignedOutHeldResults, clearWebSignOutBackstop, type SignOutScope } from "./lib/signOutLocalData";
import {
  clearWebSignOutPending,
  hasWebSignOutPending,
  setWebSignOutPending,
  webSignOutPendingAddress,
  webSignOutPendingKeepsUnsentWork,
} from "./lib/sessionSignOutFence";
import { useVisualViewportFit } from "./lib/useVisualViewport";
import { voiceprintNamingEnabled } from "./lib/speakerNaming/voiceprintFeature";
import type { VoiceprintMatcher } from "./lib/speakerNaming/voiceprintCascade";
import { createWebSignInPrefetch, WEB_APP_MANIFEST, type WebSignInPrefetch } from "./lib/webSignInPrefetch";
import { createEarlyVerify, type EarlyVerify } from "./lib/webSignInEarlyVerify";
import type { ModelOption } from "./chat/ModelPicker";
import { fetchEnrichedChatModels } from "./lib/chatModels";
import { AgentAccessProvider } from "./chat/useAgentEnablement";
import {
  associateStorageAccountClient,
  beginStorageAccountSession,
  endStorageAccountSession,
  isStorageAccountScopeCurrent,
  isStorageReadOnly,
  storageScopeFor,
  subscribeStorageReadOnly,
  subscribeStorageScopeRetired,
  reportStoragePlanTier,
  STORAGE_READ_ONLY_NOTICE,
  NATIVE_PLAN_NOTE,
} from "./lib/storageStatus";
import { billingLinksAllowed, openManageStorage } from "./lib/openManageStorage";
import { useStorageFreePlan } from "./lib/useStorageFreePlan";
import {
  clearThreadStoreMemoryCaches,
  hydrateMemoryCache,
  readMemoryCache,
  useLocalThreadStorage,
} from "./lib/threadStore";
import { resolveLocalValidation, prepareLocalSignIn } from "./lib/localValidation";
import { DEFAULT_CONTEXT_TOKENS } from "./chat/compaction";
import { readShareTokenFromLocation } from "./lib/shareToken";
import { bindShareStores } from "./lib/shareStoresBinding";
import { isShareLinkPath } from "./lib/nativeShares/link";
import { computeDesktopMenuState, requestNewChat } from "./lib/desktopMenu";
import { historyPrefetch } from "./lib/historyPrefetch";
import { createCalendarAutojoinClient } from "./lib/connectors/calendarAutojoinApi";
import { afterFeedFirst, noteScreen } from "./lib/localFirst/requestLanes";
import {
  createBillingClient,
  type BillingClient,
  type BillingConfig,
  type BillingStatus,
} from "./lib/billingApi";
import {
  onBillingEvent,
  onModelSelectionError,
  onPaywallError,
} from "./lib/chatApi";
import { isPaywallActionable } from "./lib/paywall";
import type { CreditLimitContext } from "./lib/creditLimit";
import {
  fetchConfigWithRetry,
  shouldRefetch,
  type RefetchTrigger,
} from "./lib/billingConfigPolicy";
import { afterFirstPaint } from "./lib/afterFirstPaint";
import { FeedView, preloadHomeAskBox } from "./feed/FeedView";
import { markBoot } from "./lib/bootMarks";
import { afterPaintFrames, markExo } from "./lib/perfMarks";
import { ChatSlot } from "./bots/ChatSlot";
import { useBotHistoryDescriptorRenewal } from "./bots/historyAuthorization";
import { resetEarlierHistory } from "./bots/earlierHistory";
import { homeFeedSourceFor, settleHeldAnswersForSignOut, SIGN_OUT_FLUSH_MS } from "./feed/feedStore";
import { FeedCommentDraftScope } from "./feed/commentDrafts";
import { HomeEntryGate } from "./home/HomeEntryGate";
import { readCachedFirstScreen, readFirstScreen } from "./home/firstScreenStore";
import { HeaderLiveChip } from "./capture/recorder/HeaderLiveChip";
import { LocalModelOfferPill } from "./capture/recorder/LocalModelOfferPill";
import { AppNotice } from "./components/AppNotice";
import { RecorderProvider, recorderActive, useOptionalRecorder } from "./capture/recorder/RecorderProvider";
import { RecorderShell } from "./capture/recorder/RecorderShell";
import { TinyCloudButtonSync } from "./chat/TinyCloudButtonSync";
import { useOpenSavedNote, useShowRecordingNote } from "./capture/library/useOpenSavedNote";
import { resetNavigationMemory } from "./shell/navigation";
import { ONE_ADD_APP_ENABLED, ONE_NAV_ENABLED } from "./shell/navPins";
import {
  HOME_PATH,
  legacyRedirectFor,
  PATHS,
  redirectsWhenSignedOut,
  screenFor,
} from "./shell/routes";
import { appPlatform, PlatformContext, sdkUiPlatform } from "./lib/platform";
import { useSizeClass } from "./lib/sizeClass";
// …and W6's headless counterpart of MeetingsSection: the same meetings copied into the user's OWN
// space whenever a session with an unlocked vault happens to be open. Separate
// from the view on purpose — the view must keep working with no vault at all.
import {
  badgePendingCount,
  clearBackgroundDrainRecord,
  readBackgroundDrainRecord,
  subscribeBackgroundDrainRecord,
} from "./chat/backgroundDrainRecord";
import { TranscriberLibrarySyncProvider } from "./chat/useTranscriberLibrarySync";
import { WordFixesSync } from "./lib/wordFixes/WordFixesSync";
import { useAudioCacheBoot } from "./lib/voiceNotes/audioReceiptUpgrade";
import { VoiceNotes, type VoiceNoteRecording } from "./lib/voiceNotes/nativeVoiceNotes";
import { captureCapabilities, captureEngineAvailable, captureEngineSettled, subscribeCaptureCapabilities } from "./lib/voiceNotes/captureEngine";
import { deletePendingRecordings } from "./lib/voiceNotes/recorderSaves";
import { prepareRecordingNoteStorage } from "./lib/voiceNotes/recordingNotes";
import { withVoiceNoteReadDeadline } from "./lib/voiceNotes/saveDeadline";
import { recordingReviewInventory, SIGN_OUT_CHECK_SLOW, signOutSaveStatus, useSignOutOnline,
  type SignOutSaveStatus, type SignOutUnsentInventory } from "./lib/signOutInventorySummary";
import { SIGN_OUT_WORDS } from "./chat/shortWindowCopy";
import { clearPlaybackCacheForSignOut, hasVerifiedSpaceCopy } from "./lib/voiceNotes/audioPlaybackCache";
import { importPhoneRecorder } from "./capture/recorder/final/LazyPhoneRecorder";
import { AppLockGate } from "./components/AppLockGate";
import { appLock } from "./lib/appLock";
import { shouldMountRecordingOverlay } from "./capture/recorder/recordingOverlayVisibility";
import { handoffBeforeCredentialClear, withCaptureDeadline } from "./lib/voiceNotes/accountHandoff";
import { createVoiceNotePipeline } from "./lib/voiceNotes/voiceNotePipeline";
import { nextTransitionGen } from "./lib/voiceNotes/accountHandoff";
import { advanceAccountGeneration } from "./lib/voiceNotes/accountContext";
import type {
  ModelSelectionController,
  SelectionView,
} from "./chat/modelSelection";
import { clearAgentSessionCache } from "./lib/agentDelegation";
import { clearVaultSecretCache } from "./lib/connectors/connectorSecrets";
import { isSignInCancelled, UserFacingError } from "./lib/authErrors";
import { ACCOUNT_SETUP_DECLINED_MESSAGE, isAccountSetupRequired } from "./lib/accountSetup";
import { signOutOpenKeySession } from "./lib/openkeySignOut";
import { registryPublishConfig } from "./lib/registryConsent/config";
import { RoutedFinishSetupLinkHost } from "./shell/FinishSetupNotice";
import { appDialogOpen } from "./shell/modalOpen";
import { clearSessionAfterHandoff, registerSessionSignedOutHook } from "./lib/sessionSignedOut";
import {
  describeAuthFailure, isNativeOpenKeySession, isNativeOpenKeySignIn, isNativeStorageError, logNativeOpenKeyError,
  restoreNativeAtBoot, nativeRenewalServices, type NativeActivation, secretsAvailable, nativeSignOutPending, loadOpenKeySocialProviders,
  setNativeSessionActive, setNativeSignOutPending, signInNative, signOutNative, type NativeSignInHints, type OpenKeySocialProvider,
  type NativeSignInConfig,
  NATIVE_SIGN_OUT_WARNING,
} from "./lib/openkeyNative";
import { NativeRenewal, guardNativeTinyCloudCalls, NATIVE_SESSION_ENDED_MESSAGE, NATIVE_STORAGE_MESSAGE } from "./lib/openkeyNativeRenewal";
import { isAuthSettledSignedOut } from "./lib/authRouting";
import { clearSendIntentsForOwner } from "./chat/notetakerSendIntents";
import { DeadlineExceededError, readUntilCancelled, withDeadline } from "./lib/abortTimeout";
import { browserIsOffline, RESTORE_SESSION_DEADLINE_MS, restorePersistedSession, restoreUnavailableMessage } from "./lib/sessionRestore";
import { useSessionEndedNotice } from "./lib/useSessionEndedNotice";
import { applyManifestRevisionGate, browserRevisionStore, createResignPromptGuard, MANIFEST_RESIGN_NOTICE, recordManifestRevisionIfSigned } from "./lib/manifestRevision";
import { clearTranscriptDelegationSchedule, ensureTranscriptWriterDelegation } from "./lib/transcriptDelegation";
import { onAgentPaywallError, onAgentModelSelectionError } from "./lib/agentChatApi";
import { useLocalCanvasStorage } from "./lib/conversationCanvasStore";
import type { AppState } from "./lib/appState";
import { BootSurface } from "./shell/BootSurface";
import { SignedOutSurface } from "./shell/SignedOutSurface";
import { APP_NAME } from "./lib/homeSite";
import { setSignedIn } from "./lib/signedIn";
import { useNativeSignIn } from "./shell/useNativeSignIn";
import { lazyTab } from "./shell/lazyTab";
import { scheduleLazyScreenPreload } from "./shell/preloadScreens";
import { isSensitiveScreen, REPORT_BUG_ENABLED } from "./lib/reportBug/config";
import { setTinyCloudWebMcpFeedLoader, tinyCloudWebMcpFeedEnabled } from "./lib/webMcp";
import { closeAllEmbeds } from "./apps/liveEmbeds";

// Every screen but Feed loads from its own chunk (TC-2882): the entry chunk carries boot and Feed only.
const ChatWorkspace = lazyTab("Chat", () => import("./chat/ChatWorkspace").then((m) => m.ChatWorkspace));
const CaptureSurface = lazyTab("Recording", () => import("./capture/CaptureSurface").then((m) => m.CaptureSurface));
// W5 — the cohort meetings view. It renders NOTHING unless the backend's read
// API answers for this address (dark flag / non-cohort = 404 = invisible), and
// it needs neither the vault nor a connector key: a session is the whole
// requirement, which is what makes the meetings readable on a device that has
// never opened the app.
const MeetingsSection = lazyTab("Meetings", () => import("./chat/MeetingsSection").then((m) => m.MeetingsSection));
const ConnectorsPage = lazyTab("Connectors", () => import("./chat/ConnectorsPage").then((m) => m.ConnectorsPage));
const AppsPage = lazyTab("Apps", () => import("./home/AppsPage").then((m) => m.AppsPage));
// One Apps: on only when VITE_ONE_APPS is exactly "true"; off is exactly the old Apps page.
const ONE_APPS_ENABLED = import.meta.env.VITE_ONE_APPS === "true";
const FramedAppScreen = lazyTab("Apps", () => import("./apps/FramedAppScreen").then((m) => m.FramedAppScreen));
const OneAppScreen = lazyTab("Apps", () => import("./apps/FramedAppScreen").then((m) => m.OneAppScreen));
const OpenSitePage = lazyTab("Apps", () => import("./apps/OpenSitePage").then((m) => m.OpenSitePage));
const AddAppPage = lazyTab("Apps", () => import("./apps/AddAppPage").then((m) => m.AddAppPage));
const SettingsPage = lazyTab("Settings", () => import("./chat/SettingsPage").then((m) => m.SettingsPage));
const AboutPage = lazyTab("How it works", () => import("./chat/AboutPage").then((m) => m.AboutPage));
// TC-3716 Report a bug: off unless VITE_REPORT_BUG is "true"; its chunk loads only then.
const ReportBugHost = REPORT_BUG_ENABLED ? lazy(() => import("./shell/ReportBugHost")) : null;
const LAZY_SCREENS = [ChatWorkspace, CaptureSurface, MeetingsSection, ConnectorsPage, AppsPage, SettingsPage, AboutPage];
// The signed-out recorder's screens: only the phone and desktop apps show them, so the web never fetches them.
const DeviceCaptureSurface = lazyTab("Recording", () => import("./capture/DeviceCaptureSurface").then((m) => m.DeviceCaptureSurface));
const DeviceCaptureSettings = lazyTab("Settings", () => import("./capture/DeviceCaptureSurface").then((m) => m.DeviceCaptureSettings));
const ActiveRecordingSignOutDialog = lazy(() =>
  import("./capture/recorder/ActiveRecordingSignOutDialog").then((m) => ({ default: m.ActiveRecordingSignOutDialog })),
);
const RatesDialog = lazy(() => import("./chat/RatesDialog").then((m) => ({ default: m.RatesDialog })));
const PricingDialog = lazy(() => import("./chat/PricingDialog").then((m) => ({ default: m.PricingDialog })));
const StorageFullDialog = lazy(() => import("./chat/StorageFullDialog").then((m) => ({ default: m.StorageFullDialog })));
const ShareLinkSurface = lazy(() => import("./capture/share/ShareLinkSurface").then((m) => ({ default: m.ShareLinkSurface })));
const SignOutReviewDialog = lazy(() =>
  import("./chat/SignOutConfirmDialog").then((m) => ({ default: m.SignOutConfirmDialog })),
);
const PendingVoiceNotesSaver = lazy(() =>
  import("./chat/PendingVoiceNotesSaver").then((m) => ({ default: m.PendingVoiceNotesSaver })),
);
const RecordingOverlay = lazy(() => import("./capture/recorder/RecordingOverlay").then((m) => ({ default: m.RecordingOverlay })));
const MicDeniedRecovery = lazy(() => import("./capture/recorder/MicDeniedRecovery").then((m) => ({ default: m.MicDeniedRecovery })));
const NativeSignIn = lazy(() => import("./shell/NativeSignIn").then((m) => ({ default: m.NativeSignIn })));
const LegacyConnectorKeys = lazy(() => import("./shell/LegacyConnectorKeys").then((m) => ({ default: m.LegacyConnectorKeys })));
const ModelPicker = lazy(() => import("./chat/ModelPicker").then((m) => ({ default: m.ModelPicker })));
const UsageIndicator = lazy(() => import("./chat/UsageIndicator").then((m) => ({ default: m.UsageIndicator })));
// The desktop app's menu bar (lib/desktopMenu.ts); its chunk loads in the desktop app only.
const DesktopMenuHost = lazy(() => import("./components/DesktopMenuHost").then((m) => ({ default: m.DesktopMenuHost })));
const SharedThreadSurface = lazy(() => import("./chat/SharedThreadSurface").then((m) => ({ default: m.SharedThreadSurface })));
const BackgroundDrainer = lazy(() => import("./chat/useBackgroundDrain").then((m) => ({ default: m.BackgroundDrainer })));
const GmeetSessionSync = lazy(() => import("./chat/useGmeetSessionSync").then((m) => ({ default: m.GmeetSessionSync })));
const BackendReconciler = lazy(() => import("./chat/BackendReconciler").then((m) => ({ default: m.BackendReconciler })));
const UploadResumer = lazy(() => import("./capture/upload/UploadResumer").then((m) => ({ default: m.UploadResumer })));

// AppState and stateLabel live in lib/appState; re-exported for imports from App.
export { stateLabel, type AppState } from "./lib/appState";

const OPENKEY_SIGN_OUT_UNPROVEN_NOTE =
  "You're signed out of TinyCloud One, but still signed in to OpenKey on this device. To use another account, sign out at openkey.so first.";
const WEB_SIGN_OUT_RECOVERY_WARNING =
  "You're signed out of TinyCloud One, but this device didn't finish clearing your session. Sign in again, then sign out.";
const WEB_SIGN_OUT_ABORT_WARNING =
  "You're still signed in on this tab. If you reload or close it, you'll need to sign in again.";
const OPENKEY_HOST = import.meta.env.VITE_OPENKEY_HOST || "https://openkey.so";
const LOCAL_VALIDATION = resolveLocalValidation(import.meta.env, globalThis.location?.hostname);
const BACKEND_URL =
  import.meta.env.VITE_BACKEND_URL ||
  `${globalThis.location?.protocol ?? "http:"}//localhost:3014`;
const TINYCLOUD_HOSTS = import.meta.env.VITE_TINYCLOUD_HOST
  ? [import.meta.env.VITE_TINYCLOUD_HOST]
  : undefined;

export function sessionNeedsRenewalReceipt(
  bearerAddress: string | null,
  sessionStore: { hasSession(): boolean; isExpired(): boolean },
): boolean {
  if (!bearerAddress || !sessionStore.hasSession() || sessionStore.isExpired()) return true;
  try {
    const raw = globalThis.localStorage?.getItem(`tinycloud:session:${bearerAddress.toLowerCase()}`);
    if (!raw) return true;
    const parsed = JSON.parse(raw) as { expiresAt?: unknown };
    return !(typeof parsed?.expiresAt === "string" && Date.parse(parsed.expiresAt) > Date.now() + 60_000);
  } catch {
    return true;
  }
}

export function App() {
  const platform = useContext(PlatformContext);
  const mobileRetentionUnsupported = platform === "ios" || platform === "android";
  // Track the visible viewport so the shell shrinks above the soft keyboard
  // instead of letting it cover the composer (iOS Safari `100dvh` does not).
  useVisualViewportFit();
  const initialShareToken = useMemo(() => readShareTokenFromLocation(), []);
  const sessionStoreRef = useRef(getAppSessionStore());
  const openkeyRef = useRef<OpenKey | null>(null);
  const signOutInFlightRef = useRef(false);
  const signOutInspectionRef = useRef<AbortController | null>(null);
  const finishSettingsSignOutWork = useRef<(() => void | Promise<void>) | null>(null);
  const pendingTerminalSignOut = useRef<{ terminal: string; revokeNative?: boolean } | null>(null);
  useEffect(() => () => signOutInspectionRef.current?.abort(), []);
  const restoredRef = useRef(false);
  const restoreInFlightRef = useRef(false);
  // One forced re-sign prompt per page session (App mounts once per page), even if the revision record never sticks.
  const resignPromptGuardRef = useRef(createResignPromptGuard());
  const restoreRetryAfterRef = useRef(0);
  const restoreRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nativeRenewalRef = useRef<NativeRenewal | null>(null);
  const signOutRef = useRef<(options?: { terminal?: string; revokeNative?: boolean }) => Promise<void>>(undefined);
  const selectionControllerRef = useRef<ModelSelectionController | null>(null);
  // Live ref the runtime reads at model-context request time. Initialized to
  // null and reconciled by useChatRuntime + MemoryPanel from the per-space
  // memory row. Held at App level (above useChatRuntime) so the MemoryPanel
  // and runtime share one source of truth.
  const memoryRef = useRef<string | null>(null);

  const [state, setState] = useState<AppState>("booting");
  const [classicChatActive, setClassicChatActive] = useState(LOCAL_VALIDATION);
  const [address, setAddress] = useState<string | null>(null);
  const [did, setDid] = useState<string | null>(null);
  const [spaceId, setSpaceId] = useState<string | null>(null);
  const [tcw, setTcw] = useState<TinyCloudWeb | null>(null);
  useBotHistoryDescriptorRenewal(state === "ready" && !LOCAL_VALIDATION ? tcw : null);
  useEffect(() => {
    if (!tinyCloudWebMcpFeedEnabled()) return;
    setTinyCloudWebMcpFeedLoader(
      tcw ? () => homeFeedSourceFor(tcw).load(undefined, { feed: true }) : null,
    );
    return () => setTinyCloudWebMcpFeedLoader(null);
  }, [tcw]);
  const [captureFailClosed, setCaptureFailClosed] = useState(false);
  const [captureReadyTcw, setCaptureReadyTcw] = useState<TinyCloudWeb | null>(null);
  const voiceNotePipeline = useMemo(() => tcw ? createVoiceNotePipeline(tcw) : null, [tcw]);
  useAudioCacheBoot(LOCAL_VALIDATION ? null : tcw);
  // Connectors on the web asks for its storage in place when an older session lacks it (shell/homeFeatureAccess.tsx);
  // its keys are never in a sign-in and are asked for on use (TC-4601, connectors/connectorSecrets.ts). Asking signs
  // in again on a separate instance, which replaces the session here only once it covers what was asked, is verified,
  // and the owner is still signed in with nothing running; anything else leaves this session, the feed, chat and
  // Recording exactly as they are. The phone and desktop apps never ask: their sign-ins are unchanged.
  const connectorsAsk = !LOCAL_VALIDATION && appPlatform() === "web";
  const homeFeatureStore = useMemo(() => browserRevisionStore(), []);
  // Advanced by every sign-in and local sign-out: work started under one session is never committed under another.
  const sessionEpochRef = useRef(0);
  const featureInFlightRef = useRef<InFlightWork>(null);
  // One ask at a time: a second Continue while OpenKey is open joins the first instead of starting another sign-in.
  const featureAskRef = useRef<Promise<FeatureAccessOutcome> | null>(null);
  const askForFeature = useCallback(async (feature: HomeFeature): Promise<FeatureAccessOutcome> => {
    const current = tcw;
    if (!connectorsAsk || state !== "ready" || !current || !address) return "failed";
    // Busy: work a swap would cut off, as the prompt sees it and as the work boundary counts it at this moment.
    const busy = () => featureInFlightRef.current !== null || homeWorkBusyNow();
    if (busy()) return "busy";
    const epoch = sessionEpochRef.current;
    const signedOut = () => signOutInFlightRef.current || sessionEpochRef.current !== epoch;
    const { webSignInRenewal } = await import("./lib/renewalReceipt");
    const result = await reauthorizeHome({
      connect: () => connectWallet({ appName: APP_NAME, host: OPENKEY_HOST }),
      prefetch: createWebSignInPrefetch(BACKEND_URL, { requestNonce }),
      createTcw: createTinyCloudWeb,
      renewalSignIn: webSignInRenewal,
      verify: (siwe, signature) => verifySession(BACKEND_URL, siwe, signature),
    }, {
      address,
      // Everything the session has or this device used stays in the new grant, so allowing one never drops another.
      features: homeFeaturesToRequest(homeFeatureStore, current, address, feature),
      config: {
        autoCreateSpace: true, includeAccountRegistryPermissions: false, tinycloudHosts: TINYCLOUD_HOSTS, uiPlatform: sdkUiPlatform(),
        ...(LOCAL_VALIDATION ? {} : await replicationConfigPatch(replicationPrincipalFor(address))),
        ...registryPublishConfig(),
      },
      // Checked before and after the snapshot of what is saved, immediately before the new session is written.
      canCommit: () => (signedOut() ? "signed-out" : busy() ? "busy" : null),
    });
    if (result.outcome !== "granted") return result.outcome;
    // Checked again just before the app takes it (token, session, revision): saving it is not a reason to keep it.
    if (signedOut()) {
      clearPersistedSession(address);
      result.tcw.cleanup();
      return "signed-out";
    }
    if (busy()) {
      // Work started while the new session was being saved: put the previous one back and keep this session.
      await result.rollback();
      result.tcw.cleanup();
      return "busy";
    }
    sessionStoreRef.current.setSession(result.verified.token, result.verified.expiresIn, address);
    recordManifestRevisionIfSigned(homeFeatureStore, address, result.manifest);
    // Same account and space: the new instance joins the current storage session instead of opening a new one.
    const scope = storageScopeFor(current);
    if (scope) associateStorageAccountClient(result.tcw, scope);
    openkeyRef.current = result.openkey;
    rememberReplicationPrincipal(result.tcw);
    startReplicationFill(result.tcw);
    setTcw(result.tcw);
    stopReplicationFill(current);
    current.cleanup();
    return "granted";
  }, [connectorsAsk, tcw, state, address, homeFeatureStore]);
  const requestFeatureAccess = useCallback<RequestFeatureAccess>((feature) => {
    if (featureAskRef.current) return featureAskRef.current;
    // OpenKey is open and the session is about to be swapped: a held tinycloud.chat tab must not move under it.
    const releaseOriginMove = deferOriginMove();
    const ask = askForFeature(feature).finally(() => { featureAskRef.current = null; releaseOriginMove(); });
    featureAskRef.current = ask;
    return ask;
  }, [askForFeature]);
  const featureInFlight = useInFlightWork(connectorsAsk && state === "ready");
  useEffect(() => { featureInFlightRef.current = featureInFlight; }, [featureInFlight]);
  useEffect(() => { if (tcw) markBoot("tc:tcw_ready"); }, [tcw]);
  useEffect(() => {
    if (state !== "booting") markExo("exo:session-settled", { state });
  }, [state]);
  // A returning session: the Feed's ask box chunk loads while the session restores (code only, FeedView.tsx).
  useEffect(() => { if (sessionStoreRef.current.hasSession()) preloadHomeAskBox().catch(() => {}); }, []);
  const featureAccess = useHomeFeatureAccessState({
    enabled: connectorsAsk,
    tcw: state === "ready" ? tcw : null,
    address,
    store: homeFeatureStore,
    requestFeatureAccess,
    inFlight: featureInFlight,
  });
  useEffect(() => {
    if (!(connectorsAsk && state === "ready" && tcw && address)) return;
    // Device knowledge recovered from the connectors database: not the Feed's, so after its first load.
    let current = true;
    void afterFeedFirst(async () => {
      if (!current) return;
      const { rememberExistingWebConnectors } = await import("./lib/rememberWebConnectors");
      if (current) await rememberExistingWebConnectors(homeFeatureStore, tcw, address);
    }).catch(() => {});
    return () => { current = false; };
  }, [connectorsAsk, state, tcw, address, homeFeatureStore]);
  const captureHandoffInFlight = useRef<{ task: Promise<boolean>; scope: SignOutScope } | null>(null);
  const performCaptureHandoff = useCallback(async (scope: SignOutScope) => {
    if (LOCAL_VALIDATION) return true;
    try {
      const revoked = scope === "credentials";
      const storedAddress = sessionStoreRef.current.getAddress();
      const signingOutDid = tcw?.did ?? did ?? (storedAddress ? `did:pkh:eip155:1:${storedAddress}` : null);
      const clearLocalResults = async () => {
        await Promise.all([
          clearSignedOutHeldResults(scope, signingOutDid, undefined, { runBackstop: false }),
          clearPlaybackCacheForSignOut(),
        ]);
      };
      // The shell paints before the engine install finishes (CaptureEngineGate): read the engine once it has.
      await withCaptureDeadline(captureEngineSettled());
      if (!captureEngineAvailable()) {
        if (signingOutDid) {
          await withCaptureDeadline((async () => {
            const { openWebStore, memoryLocks } = await import("./lib/voiceNotes/web/webStore");
            const local = await openWebStore({ locks: memoryLocks(), decodeCheck: null });
            try {
              const defaults = await local.getCaptureDefaults();
              if (defaults.accountDid?.toLowerCase() === signingOutDid.toLowerCase()) {
                await local.setAccountState({ status: "signed_out", accountDid: null,
                  transitionGen: nextTransitionGen(defaults.transitionGen), ...(revoked ? { revoked: true } : {}) });
              } else {
                if (revoked) await local.markAccountRevoked(signingOutDid);
                await local.sweepTombstones();
              }
            } finally { local.close(); }
          })());
        }
        await withCaptureDeadline(clearLocalResults());
        return true;
      }
      const native = await withCaptureDeadline(VoiceNotes.getCaptureDefaults());
      if (native.status === "signed_out") {
        await withCaptureDeadline(VoiceNotes.setAccountState({
          status: "signed_out",
          accountDid: null,
          transitionGen: native.transitionGen,
          ...(revoked ? { revoked: true } : {}),
        }));
        if (voiceNotePipeline?.isAccepting()) { advanceAccountGeneration(); voiceNotePipeline.cancelAll(); }
        await withCaptureDeadline(clearLocalResults());
        return true;
      }
      const accountDid = did ?? native.accountDid ?? (native.status === "transitioning" && storedAddress
        ? `did:pkh:eip155:1:${storedAddress}` : null);
      if (!accountDid && native.status === "transitioning") {
        await withCaptureDeadline(VoiceNotes.setAccountState({
          status: "signed_out",
          accountDid: null,
          transitionGen: nextTransitionGen(native.transitionGen),
          ...(revoked ? { revoked: true } : {}),
        }));
        await withCaptureDeadline(clearLocalResults());
        return true;
      }
      const result = await handoffBeforeCredentialClear(accountDid, voiceNotePipeline, undefined, { revoked });
      if (!result.ok) {
        setError(result.message);
        setCaptureFailClosed(result.failClosed);
        if (!result.failClosed && voiceNotePipeline && !voiceNotePipeline.isAccepting()) {
          voiceNotePipeline.resume();
          if (tcw?.did && tcw.spaceId) {
            const generation = advanceAccountGeneration();
            void voiceNotePipeline.reconcileAll({ did: tcw.did, spaceId: tcw.spaceId, generation })
              .catch((caught: unknown) => console.warn("[VoiceNotes] Could not resume saving after failed sign-out", caught));
          }
        }
        return false;
      }
      await withCaptureDeadline(clearLocalResults());
      setCaptureFailClosed(false);
      return true;
    } catch {
      setError("Couldn't stop voice recording for this account on this phone, so you're still signed in. Try again.");
      return false;
    }
  }, [did, tcw, voiceNotePipeline]);
  /** "credentials" (an expired or refused session) keeps the account's held transcripts; "everything" removes them. */
  const captureHandoff = useCallback((scope: SignOutScope = "everything"): Promise<boolean> => {
    const inFlight = captureHandoffInFlight.current;
    if (inFlight) {
      if (inFlight.scope === scope || inFlight.scope === "everything") return inFlight.task;
      // Joining a handoff that keeps held transcripts: once it is done, this one's removal runs.
      return inFlight.task.then((ok) => ok && performCaptureHandoff(scope));
    }
    const task = performCaptureHandoff(scope);
    const entry = { task, scope };
    captureHandoffInFlight.current = entry;
    void task.finally(() => { if (captureHandoffInFlight.current === entry) captureHandoffInFlight.current = null; })
      .catch(() => undefined);
    return task;
  }, [performCaptureHandoff]);
  // `scope` "credentials": an expired or refused session. Credentials and caches go; the account's unsent work stays.
  const completeLocalSignOut = useCallback((warning: string | null, terminal = false, webFenceToken?: string, addressOverride?: string | null,
    scope: SignOutScope = "everything") => {
    pendingTerminalSignOut.current = null;
    signOutInspectionRef.current?.abort();
    sessionEpochRef.current += 1;
    nativeRenewalRef.current?.stop();
    nativeRenewalRef.current = null;
    const storedAddress = addressOverride ?? sessionStoreRef.current.getAddress() ?? address;
    const fenceToken = webFenceToken ?? (storedAddress && !isNativeOpenKeySession()
      ? setWebSignOutPending(storedAddress, scope === "credentials") ?? undefined
      : undefined);
    const accountDid = tcw?.did ?? did ?? (storedAddress ? `did:pkh:eip155:1:${storedAddress}` : null);
    if (tcw && clientHasReplication(tcw)) stopReplicationFill(tcw);
    historyPrefetch.clear();
    resetEarlierHistory();
    clearBackgroundDrainRecord();
    void import("./lib/audioUpload").then(({ uploadRunner }) => uploadRunner.reset()).catch(() => undefined);
    voiceNotePipeline?.cancelAll();
    endStorageAccountSession();
    clearThreadStoreMemoryCaches();
    clearSignedOutAccountStorage(scope, { space: tcw?.spaceId ?? spaceId, did: accountDid, address: storedAddress });
    if (scope === "everything") {
      void clearWebSignOutBackstop({ backendUrl: BACKEND_URL }).catch(() => undefined);
    }
    // TC-2862: the phone app's native local copy goes with the account, whether or not this build uses it.
    void wipeNativeReplicaOnSignOut(accountDid).then((result) => {
      if (!result.ok) console.warn("[Replica] Could not delete the native local copy at sign-out", result.code);
    });
    sessionStoreRef.current.clear();
    if (storedAddress) clearSendIntentsForOwner(storedAddress);
    clearTranscriptDelegationSchedule(storedAddress);
    clearAgentSessionCache();
    clearVaultSecretCache();
    resetNavigationMemory();
    openkeyRef.current = null;
    setNativeSessionActive(false);
    setPendingVoiceNoteSignOut(null);
    setActiveRecordingSignOutOpen(false);
    // The Home features flag stays: it holds no secrets and lets the next sign-in ask for those sets.
    if (tcw) {
      const cleanup = () => { try { tcw.cleanup(); } catch { /* Continue local cleanup. */ } };
      const localSignOut = signOutReplicaAware(tcw);
      // Binding paused: this client never bound the saved copy, so its signOut cannot erase it. Erase it
      // now instead of at the next page load (replicationOffPurge.ts); a failure warns like a bound
      // sign-out's and leaves the retry markers for the next load.
      if (!clientHasReplication(tcw) && isReplicationBindPaused() && replicationCopyMayExist()) {
        void removeLocalCopyNow(tcw, undefined).then((outcome) => {
          if (outcome.status === "failed") setError((current) => (current?.includes(REPLICA_PURGE_FAILED_WARNING) ? current : REPLICA_PURGE_FAILED_WARNING));
        });
      }
      void localSignOut
        .then((result) => {
          if (result && !result.ok) setError((current) => (current?.includes(result.message) ? current : result.message));
          else if (storedAddress && fenceToken && !clearWebSignOutPending(storedAddress, fenceToken)) {
            setError(WEB_SIGN_OUT_RECOVERY_WARNING);
          }
        }, (caught: unknown) => {
          logNativeOpenKeyError("TinyCloud sign-out cleanup", caught);
          setError(WEB_SIGN_OUT_RECOVERY_WARNING);
        })
        .finally(cleanup);
    }
    selectionControllerRef.current = null;
    memoryRef.current = null;
    setSelectionView((view) => ({ ...view, threadId: null, model: null, canSend: false, canPick: false }));
    setTcw(null);
    setCaptureReadyTcw(null);
    setAddress(null);
    setDid(null);
    setSpaceId(null);
    setModels(OFFERED_CHAT_MODELS.map(({ id, contextTokens }) => ({ id, contextLength: contextTokens })));
    setBillingStatus(null);
    reportStoragePlanTier(null);
    setPricingOpen(false);
    setError(warning);
    setState(terminal ? "unauthenticated" : warning ? "recoverableError" : "unauthenticated");
  }, [address, did, tcw, voiceNotePipeline, spaceId]);
  // An expired or refused session (a first-party 401, or the bearer's own expiry): one bounded try to send held answers,
  // then a sign-out that keeps the account's unsent work. Model selection first tries one native renewal at once
  // (`renewNow`, nothing inside OpenKey's minimum renewal interval); the web has no renewal in session.
  const expiredSessionHandoff = useCallback(async () => {
    if (!await captureHandoff("credentials")) return false;
    if (tcw) {
      try { await settleHeldAnswersForSignOut(tcw, SIGN_OUT_FLUSH_MS, { keepUnsent: true }); }
      catch { /* Kept for the next launch. */ }
    }
    return true;
  }, [captureHandoff, tcw]);
  const renewExpiredSession = useCallback(async () => {
    await nativeRenewalRef.current?.renewNow();
  }, []);
  useEffect(() => registerSessionSignedOutHook(sessionStoreRef.current, expiredSessionHandoff,
    () => completeLocalSignOut(null, false, undefined, undefined, "credentials"), renewExpiredSession),
  [expiredSessionHandoff, completeLocalSignOut, renewExpiredSession]);
  const [models, setModels] = useState<ModelOption[]>(() =>
    OFFERED_CHAT_MODELS.map(({ id, contextTokens }) => ({ id, contextLength: contextTokens })),
  );
  const [selectionView, setSelectionView] = useState<SelectionView>({
    threadId: null,
    phase: "choosing",
    model: null,
    revision: 0,
    saving: false,
    saveFailed: false,
    canSend: false,
    canPick: false,
  });
  const [error, setError] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutReading, setSignOutReading] = useState<"checking" | "slow" | null>(null);
  const [pendingVoiceNoteSignOut, setPendingVoiceNoteSignOut] = useState<{
    ids?: readonly string[]; error: string | null; inventory?: SignOutUnsentInventory | null;
    sendStatus?: SignOutSaveStatus | null; tapGuard?: boolean; notesBlocked?: boolean;
  } | null>(null);
  const signOutOnline = useSignOutOnline(pendingVoiceNoteSignOut !== null);
  const [activeRecordingSignOutOpen, setActiveRecordingSignOutOpen] = useState(false);
  const recorderSignOutRef = useRef<{ active: boolean; openSheet: () => void; discard: () => void }>({
    active: false,
    openSheet: () => {},
    discard: () => {},
  });

  // ── Billing / paywall state ──────────────────────────────────────
  // config is fetched once on load (public, cached); status is fetched after
  // sign-in and refreshed on dialog-open. Checkout + subscription management
  // live in the account app now (opened in a new tab from the pricing dialog).
  // All paywall UI is gated on `billingConfig?.paywallEnabled` — when the backend
  // reports the paywall off (or before config loads) nothing renders.
  const billingRef = useRef<BillingClient>(
    createBillingClient(BACKEND_URL, sessionStoreRef.current),
  );
  // TC-4461: Home's notice for a failed calendar recording reads the same status as Settings.
  const calendarRef = useRef(createCalendarAutojoinClient(BACKEND_URL, sessionStoreRef.current));
  const [billingConfig, setBillingConfig] = useState<BillingConfig | null>(null);
  const [billingStatus, setBillingStatus] = useState<BillingStatus | null>(null);
  // A1 — refs mirror the config-fetch policy inputs so the trigger callbacks
  // (settings entry / 402 / focus) read the live state without stale closures.
  const billingConfigRef = useRef<BillingConfig | null>(null);
  const initialFetchFailedRef = useRef(false);
  // Guards against overlapping config requests (initial retry + a trigger, or
  // two triggers) — bounded + only-when-null already, this makes it storm-proof.
  const configFetchInFlightRef = useRef(false);
  const [pricingOpen, setPricingOpen] = useState(false);
  const [storageDialogOpen, setStorageDialogOpen] = useState(false);
  const storageReadOnly = useSyncExternalStore(subscribeStorageReadOnly, isStorageReadOnly, () => false);
  useEffect(() => subscribeStorageScopeRetired(() => setStorageDialogOpen(false)), []);
  const [ratesOpen, setRatesOpen] = useState(false);
  const [ratesMounted, setRatesMounted] = useState(false);
  const [billingNotice, setBillingNotice] = useState<string | null>(null);
  const [shareToken, setShareToken] = useState<string | null>(initialShareToken);
  const paywallEnabled = billingConfig?.paywallEnabled === true;
  // TC-4416: the server runs the account erase. Unknown (config not loaded) reads as off.
  const accountEraseEnabled = billingConfig?.accountEraseEnabled === true;
  const markSessionEnded = useSessionEndedNotice({ signedOut: state === "unauthenticated", enabled: accountEraseEnabled, show: setError });
  const canUpgrade = useStorageFreePlan() && paywallEnabled;
  // The iOS and Android apps open no purchase page: no pricing dialog, Manage storage or Upgrade (App Store 3.1.1, Play Payments).
  const billingLinks = billingLinksAllowed(platform);
  const billingTierName = billingConfig?.tiers.find(
    (tier) => tier.id === billingStatus?.tier,
  )?.name ?? (billingStatus
    ? billingStatus.tier.charAt(0).toUpperCase() + billingStatus.tier.slice(1)
    : null);
  const openRates = useCallback(() => {
    setRatesMounted(true);
    setRatesOpen(true);
  }, []);

  const refreshBillingStatus = useCallback(async () => {
    try {
      const scope = tcw ? storageScopeFor(tcw) : null;
      const status = await billingRef.current.getStatus();
      if (!isStorageAccountScopeCurrent(scope)) return;
      setBillingStatus(status);
      reportStoragePlanTier(status.tier, scope);
    } catch {
      // status is optional UI; a failure just leaves the indicator unpopulated.
    }
  }, [tcw]);
  // Soft refresh after an import: bumping this key remounts the inner runtime
  // tree so useChatRuntime re-runs listThreads() cold. The dialog already
  // clears the index cache, so this avoids window.location.reload while still
  // surfacing imported rows. The model picker, the memory popover and the auth
  // session survive the bump because they live above ChatWorkspace; the Chats
  // sheet, inside it, comes back closed.
  const [importRefreshKey, setImportRefreshKey] = useState(0);
  const onImported = useCallback(() => {
    setImportRefreshKey((k) => k + 1);
  }, []);
  const onMemoryUpdated = useCallback((_doc: string | null) => {}, []);

  const pickModel = useCallback((next: string) => {
    selectionControllerRef.current?.pick(next);
  }, []);

  // Context window (tokens) for a model id, read from the live offered catalog
  // (§D.4). Stable callback over a ref so it can be threaded into the runtime
  // deps without re-memoizing on every model-list change. Falls back to
  // DEFAULT_CONTEXT_TOKENS when the model carries no contextLength.
  const contextTokensFor = useCallback((modelId: string): number => {
    return offeredChatModelContextTokens(modelId) ?? DEFAULT_CONTEXT_TOKENS;
  }, []);

  const remediateUnavailableModel = useCallback(() => {
    setBillingNotice("That model is not available.");
  }, []);

  // Seed memoryRef from the localStorage cache as soon as we have a tcw —
  // before the first chat turn — so the very first injection paints from
  // cache and the runtime's SQL reconcile updates it asynchronously.
  useEffect(() => {
    if (!tcw) return;
    const cached = readMemoryCache(tcw);
    if (cached !== null && memoryRef.current === null) {
      memoryRef.current = cached;
      return;
    }
    let cancelled = false;
    void hydrateMemoryCache(tcw).then((hydrated) => {
      if (!cancelled && hydrated !== null && memoryRef.current === null) {
        memoryRef.current = hydrated;
      }
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [tcw]);

  const nativeConfig: NativeSignInConfig = {
    backendUrl: BACKEND_URL,
    tinycloudHost: TINYCLOUD_HOSTS?.[0] ?? "https://tee.node.tinycloud.xyz",
    tinycloudHosts: TINYCLOUD_HOSTS,
  };

  const startNativeRenewal = (
    rawTcw: TinyCloudWeb, session: NativeSession, openkey: OpenKeyNative, renewAt?: number, activate?: NativeActivation,
  ): TinyCloudWeb => {
    nativeRenewalRef.current?.stop();
    const services = nativeRenewalServices(nativeConfig, openkey);
    const renewal = new NativeRenewal({
      openkey, tcw: rawTcw, session, sessionStore: sessionStoreRef.current,
      ...services, activate,
      onTerminal: (message, revokeNative) => { void signOutRef.current?.({ terminal: message, revokeNative }); },
      onStorage: () => { setError(NATIVE_STORAGE_MESSAGE); setBillingNotice(NATIVE_STORAGE_MESSAGE); },
      onUnavailable: (message) => { setError(message); setBillingNotice(message); },
    });
    nativeRenewalRef.current = renewal;
    renewal.start(renewAt);
    const client = guardNativeTinyCloudCalls(rawTcw, renewal);
    const snapshots = nativeProjectionStoreFor(rawTcw);
    if (snapshots) bindNativeProjectionStore(client, snapshots);
    return client;
  };

  // Dev-only probe seam. The browser-e2e lane (test/connectors/browser-lane.ts)
  // asserts against REAL space storage — SQL rows, KV bodies, secrets — through
  // this handle, because a UI-only assertion cannot tell "synced" from "looks
  // synced". `import.meta.env.DEV` is statically false in a production build, so
  // the whole effect is dropped from the shipped bundle. Cleared on sign-out
  // (tcw flips to null) so a signed-out page never hands out a live session.
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const w = window as unknown as { __tcw?: TinyCloudWeb | null };
    w.__tcw = tcw;
    return () => {
      w.__tcw = null;
    };
  }, [tcw]);

  // Restore an existing session on boot (both Bearer token AND tcw for KV).
  //
  // A callable rather than effect-only: the `offline` state's "Try again" and
  // the browser's `online` event re-run exactly this (TC-514). What a failure
  // MEANS lives in lib/sessionRestore: only a verdict about the session itself
  // (expired / corrupt / missing …) clears it and signs out. Failing to REACH
  // the manifest or a host keeps both the Bearer session and the persisted
  // TinyCloud session and lands in `offline` — launching on a phone with no
  // signal used to sign the user out here.
  const restoreSession = useCallback(async () => {
    if (restoreInFlightRef.current) return;
    if (signOutInFlightRef.current) return;
    const restoreEpoch = sessionEpochRef.current;
    const mayCommitRestore = () => !signOutInFlightRef.current && sessionEpochRef.current === restoreEpoch;
    if (!sessionStoreRef.current.isHydrated()) {
      const hydrated = await sessionStoreRef.current.hydrate();
      if (!mayCommitRestore()) return;
      if (hydrated === "unavailable") {
        logSession("restore", "failed");
        setError(NATIVE_STORAGE_MESSAGE);
        setState("recoverableError");
        return;
      }
    }
    // Replication OFF for the stored account + a leftover local copy (or a pending wipe): shred its
    // keys, then erase it (once per page load, not awaited, no-op without a marker). An ON sign-in or
    // restore waits for it before building a replica. See lib/replication/replicationOffPurge.ts.
    const storedAccount = sessionStoreRef.current.getAddress();
    if (hasWebSignOutPending(storedAccount ?? undefined)) {
      logSession("restore", "signed_out");
      completeLocalSignOut(
        WEB_SIGN_OUT_RECOVERY_WARNING,
        false,
        undefined,
        webSignOutPendingAddress() ?? storedAccount,
        webSignOutPendingKeepsUnsentWork() ? "credentials" : "everything",
      );
      return;
    }
    void purgeReplicaCopyWhenOffOnce(storedAccount ? replicationPrincipalFor(storedAccount) : undefined);
    logSession("restore", "start");
    restoreInFlightRef.current = true;
    setError(null);
    setState("booting");
    try {
      if (isNativeOpenKeySignIn()) {
        // iOS/Android take only the native restore path. There is no widget
        // fallback here: a persisted widget session from a pre-native-only
        // build is a one-time cleanup below, not something to restore.
        const store = sessionStoreRef.current;
        const boot = await restoreNativeAtBoot(nativeConfig,
          (owner) => store.getAddress()?.toLowerCase() === owner.toLowerCase() && store.hasSession() && !store.isExpired(),
          undefined, async () => {
            if (!mayCommitRestore()) return false;
            const lock = appLock();
            setNativeSessionActive(true, true);
            await lock.start();
            await lock.unlocked();
            return mayCommitRestore() && nativeSignOutPending() === false;
          });
        if (!mayCommitRestore()) {
          if (boot.kind === "restored") boot.tcw.cleanup();
          return;
        }
        if (boot.kind === "restored") {
          logSession("restore", "done");
          restoreRetryAfterRef.current = 0;
          if (store.getAddress()?.toLowerCase() !== boot.address.toLowerCase()) store.clear();
          if (boot.verified) store.setSession(boot.verified.token, boot.verified.expiresIn, boot.verified.address);
          const nativeTcw = startNativeRenewal(boot.tcw, boot.session, boot.openkey, boot.renewAt, boot.activate);
          const accountDid = boot.tcw.did ?? `did:pkh:eip155:${boot.session.delegation.chainId}:${boot.address.toLowerCase()}`;
          beginStorageAccountSession(nativeTcw, accountDid, nativeTcw.spaceId ?? null);
          associateStorageAccountClient(boot.tcw, storageScopeFor(nativeTcw)!);
          setTcw(nativeTcw);
          setAddress(boot.address);
          setDid(accountDid);
          setSpaceId(nativeTcw.spaceId ?? null);
          setState("ready");
          void ensureTranscriptWriterDelegation({ tcw: nativeTcw, backendUrl: BACKEND_URL, sessionStore: sessionStoreRef.current });
          return;
        }
        if (boot.kind === "signOutPending") {
          logSession("restore", "failed");
          setError(NATIVE_SIGN_OUT_WARNING);
          setState("recoverableError");
          return;
        }
        if (boot.kind === "storage") {
          logSession("restore", "failed");
          setError(NATIVE_STORAGE_MESSAGE);
          setState("recoverableError");
          return;
        }
        if (boot.kind === "unavailable") {
          logSession("restore", "unavailable");
          restoreRetryAfterRef.current = Date.now() + 15_000;
          setError(`${APP_NAME} can't connect right now. Your recordings stay on this phone.`);
          setState("offline");
          return;
        }
        if (boot.kind === "failed") {
          logSession("restore", "failed");
          restoreRetryAfterRef.current = Date.now() + 15_000;
          setError("Couldn't restore your session. Sign in again to continue syncing.");
          setState("recoverableError");
          return;
        }
        if (boot.kind === "configuration") {
          logSession("restore", "failed");
          setError("Native sign-in is not configured in this build.");
          setState("recoverableError");
          return;
        }
        // A missing, ended or superseded native grant re-signs only after
        // capture handoff. The upgrade outcome leaves secure storage intact until here.
        if (!await captureHandoff()) { setState("recoverableError"); return; }
        const storedAddress = sessionStoreRef.current.getAddress();
        if (storedAddress) clearPersistedSession(storedAddress);
        if (boot.kind === "terminal" || boot.kind === "upgrade") {
          try {
            await boot.revoke();
          } catch (caught) {
            logNativeOpenKeyError("boot sign-out revoke", caught);
            if (isNativeStorageError(caught)) {
              setError(NATIVE_STORAGE_MESSAGE);
              setState("recoverableError");
              return;
            }
          }
        }
        const wiped = await wipeNativeReplicaOnSignOut(null);
        if (!wiped.ok) console.warn("[Replica] Could not delete the native local copy at sign-out", wiped.code);
        if (!mayCommitRestore()) return;
        sessionStoreRef.current.clear();
        endStorageAccountSession();
        setNativeSessionActive(false);
        if (boot.kind === "terminal") setError(NATIVE_SESSION_ENDED_MESSAGE);
        if (boot.kind === "upgrade") setError(MANIFEST_RESIGN_NOTICE);
        setState("unauthenticated");
        return;
      }
      // Past the saved session's signed end, its own verified renewal receipt carries it. With the
      // bearer gone too, the receipt's account is the one restored, and the backend reissues the bearer from it.
      const platform = appPlatform();
      const bearerAddress = sessionStoreRef.current.getAddress();
      const needsRenewalReceipt = !LOCAL_VALIDATION && (platform === "web" || platform === "tauri")
        && sessionNeedsRenewalReceipt(bearerAddress, sessionStoreRef.current)
        && (bearerAddress === null || loadRenewalReceipt(bearerAddress) !== null);
      const renewalRestore = needsRenewalReceipt
        ? await withDeadline(
            RESTORE_SESSION_DEADLINE_MS,
            () => import("./lib/renewalReceipt").then((m) => m.renewalRestoreFor(bearerAddress)),
          )
        : null;
      if (!mayCommitRestore()) return;
      const restoreTargetAddress = sessionStoreRef.current.getAddress() ?? renewalRestore?.address ?? null;
      // Start local-copy setup in parallel with the revision gate so it overlaps instead of adding boot latency.
      const prefetchedReplicationPatch = restoreTargetAddress && !LOCAL_VALIDATION
        ? replicationRestorePatch(restoreTargetAddress, undefined, 1_500)
        : null;
      prefetchedReplicationPatch?.catch(() => {});
      // Stale sessions need explicit consent for this client's grants. Complete
      // capture handoff before clearing; no Home storage starts under old grants.
      const revisionGate = await applyManifestRevisionGate({
        store: browserRevisionStore(),
        address: restoreTargetAddress,
        isOffline: browserIsOffline,
        servedManifestCarriesBundle: async () => manifestCarriesBundle(WEB_APP_MANIFEST),
        handoff: captureHandoff,
        clearSession: (address) => {
          if (!mayCommitRestore()) return;
          clearPersistedSession(address);
          sessionStoreRef.current.clear();
          endStorageAccountSession();
        },
        promptGuard: resignPromptGuardRef.current,
      });
      if (!mayCommitRestore()) return;
      if (revisionGate === "handoff_failed") { setState("recoverableError"); return; }
      if (revisionGate === "cleared") {
        setError(MANIFEST_RESIGN_NOTICE);
        setState("unauthenticated");
        logSession("restore", "manifest_revision");
        return;
      }
      const hadSession = sessionStoreRef.current.hasSession();
      const restored = await restorePersistedSession(sessionStoreRef.current, {
        beforeClear: async () => {
          if (!mayCommitRestore()) return;
          if (!await captureHandoff()) throw new UserFacingError("Couldn't stop voice recording for this account on this phone, so you're still signed in. Try again.");
        },
        isOffline: browserIsOffline,
        loadManifest: async () => WEB_APP_MANIFEST,
        cleanupLateRestore: (client) => client.cleanup(),
        restore: async (storedAddress, manifest) =>
          restoreTinyCloudWebSession(storedAddress, {
            autoCreateSpace: false,
            includeAccountRegistryPermissions: false,
            tinycloudHosts: TINYCLOUD_HOSTS,
            uiPlatform: sdkUiPlatform(),
            // Restore with the minimal web base request so older persisted sessions without newer grants still restore.
            manifest: appPlatform() === "web" ? webRestoreManifest(manifest) : manifest,
            // A restored session needs a signer for `tcw.session()` to exist (Main's history and the transcript
            // writer read it); this one answers the stored account and never signs. Details: TC-3019
            provider: readOnlyAccountProvider(storedAddress),
            // Local copy ON adds the replication option (and the same provider). See replicationRestore.ts.
            ...(LOCAL_VALIDATION ? {} : await (
              prefetchedReplicationPatch && restoreTargetAddress?.toLowerCase() === storedAddress.toLowerCase()
                ? prefetchedReplicationPatch
                : replicationRestorePatch(storedAddress, undefined, 1_500)
            )),
            ...registryPublishConfig(),
            ...(renewalRestore ? { renewalLeaseAuthorization: renewalRestore.leaseAuthorization } : {}),
          }),
        ...(renewalRestore ? {
          renewalVerification: {
            // One live read: the node must accept the renewed session before anything is shown.
            read: async (client: TinyCloudWeb) => {
              const listed = await client.kv.list({ path: `${CONNECTORS_KV_PREFIX}/`, source: "network" });
              if (!listed.ok) throw listed.error;
            },
            signOut: async (client: TinyCloudWeb) => {
              clearPersistedSession(renewalRestore.address);
              await client.signOut();
            },
            cleanup: (client: TinyCloudWeb) => client.cleanup(),
            reissue: {
              address: renewalRestore.address,
              prefetchNonce: (signal: AbortSignal) => requestNonce(BACKEND_URL, renewalRestore.address, { signal }),
              // The deadline's signal (sessionRestore.ts) cancels a hung nonce or verify-renewal request.
              bearer: async (client: TinyCloudWeb, signal: AbortSignal, prefetchedNonce?: Promise<string>) => {
                const nonce = prefetchedNonce
                  ? await prefetchedNonce
                  : await requestNonce(BACKEND_URL, renewalRestore.address, { signal });
                const proof = await renewalVerifyProof({
                  tcw: client, backendOrigin: new URL(BACKEND_URL).origin, address: renewalRestore.address, nonce,
                });
                const verified = await verifyRenewedSession(BACKEND_URL, {
                  ...proof, address: renewalRestore.address, nonce, leaseAuthorization: renewalRestore.leaseAuthorization,
                }, { signal });
                if (!mayCommitRestore()) throw new Error("Restore superseded");
                sessionStoreRef.current.setSession(verified.token, verified.expiresIn, renewalRestore.address);
              },
            },
          },
        } : {}),
      });
      if (!mayCommitRestore()) {
        if (restored.kind === "restored") restored.tcw.cleanup();
        return;
      }
      switch (restored.kind) {
        case "restored": {
          logSession("restore", "done");
          rememberReplicationPrincipal(restored.tcw);
          // Nothing else starts the first sync (our transcript reads are network reads); ON only.
          startReplicationFill(restored.tcw);
          const restoredTcw = LOCAL_VALIDATION ? useLocalCanvasStorage(useLocalThreadStorage(restored.tcw)) : restored.tcw;
          // Its wallet cannot sign; the finish-setup publish brings OpenKey's signer for its one message (registryConsent/ownerSigner.ts).
          markReadOnlySession(restored.tcw);
          markReadOnlySession(restoredTcw);
          const accountDid = restored.tcw.did ?? `did:pkh:eip155:1:${restored.address}`;
          beginStorageAccountSession(restoredTcw, accountDid, restored.tcw.spaceId ?? null);
          associateStorageAccountClient(restored.tcw, storageScopeFor(restoredTcw)!);
          setTcw(restoredTcw);
          setAddress(restored.address);
          setDid(accountDid);
          setSpaceId(restored.tcw.spaceId ?? null);
          setState("ready");
          void ensureTranscriptWriterDelegation({ tcw: restored.tcw, backendUrl: BACKEND_URL, sessionStore: sessionStoreRef.current });
          return;
        }
        case "unavailable":
          setError(restored.message);
          setState("offline");
          logSession("restore", "unavailable");
          return;
        case "signedOut":
          if (!mayCommitRestore()) return;
          if (!await captureHandoff()) { setState("recoverableError"); return; }
          endStorageAccountSession();
          // A first visit has no session to explain; a refused or lapsed one is told so.
          if (hadSession) markSessionEnded();
          setState("unauthenticated");
          logSession("restore", "signed_out");
          return;
        case "failed":
          setError(restored.message);
          setState("recoverableError");
          logSession("restore", "failed");
          return;
      }
    } catch (caught) {
      if (!mayCommitRestore()) return;
      if (caught instanceof DeadlineExceededError) {
        setError(restoreUnavailableMessage(browserIsOffline()));
        setState("offline");
        logSession("restore", "unavailable");
        return;
      }
      logSession("restore", "failed", caught);
      setError(describeAuthFailure(caught));
      setState("recoverableError");
    } finally {
      restoreInFlightRef.current = false;
    }
  }, [captureHandoff, completeLocalSignOut]);

  useEffect(() => {
    if (restoredRef.current) return;
    restoredRef.current = true;
    void restoreSession();
  }, [restoreSession]);

  // A failed restore retries on a real lifecycle event, with a minimum gap.
  useEffect(() => {
    if (state !== "offline" && state !== "recoverableError") return;
    const onOnline = () => {
      if (restoreRetryTimerRef.current) return;
      const remaining = restoreRetryAfterRef.current - Date.now();
      if (remaining > 0) {
        restoreRetryTimerRef.current = setTimeout(() => {
          restoreRetryTimerRef.current = null;
          if (navigator.onLine !== false) void restoreSession();
        }, remaining);
      } else if (navigator.onLine !== false) void restoreSession();
    };
    const onVisible = () => { if (document.visibilityState === "visible") onOnline(); };
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisible);
      if (restoreRetryTimerRef.current) clearTimeout(restoreRetryTimerRef.current);
      restoreRetryTimerRef.current = null;
    };
  }, [state, restoreSession]);

  useEffect(() => {
    if (state !== "ready" || !isNativeOpenKeySignIn() || !nativeRenewalRef.current) return;
    let disposed = false;
    let listener: { remove: () => Promise<void> } | undefined;
    void import("@capacitor/app").then(async ({ App: CapacitorApp }) => {
      const handle = await CapacitorApp.addListener("appStateChange", ({ isActive }) => {
        if (isActive) void nativeRenewalRef.current?.check(true).catch(() => {});
      });
      if (disposed) void handle.remove();
      else listener = handle;
    });
    const online = () => void nativeRenewalRef.current?.check(true).catch(() => {});
    window.addEventListener("online", online);
    return () => {
      disposed = true;
      window.removeEventListener("online", online);
      if (listener) void listener.remove();
    };
  }, [state]);

  useEffect(() => {
    if (state !== "ready" || !tcw || LOCAL_VALIDATION) return;
    const recheck = () => void ensureTranscriptWriterDelegation({
      tcw, backendUrl: BACKEND_URL, sessionStore: sessionStoreRef.current,
    });
    const visible = () => { if (document.visibilityState === "visible") recheck(); };
    window.addEventListener("focus", recheck);
    document.addEventListener("visibilitychange", visible);
    return () => {
      window.removeEventListener("focus", recheck);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [state, tcw]);

  // A1 — keep the policy-input refs in sync with render state.
  useEffect(() => {
    billingConfigRef.current = billingConfig;
  }, [billingConfig]);

  // What a turn that got no reply for lack of credits says about the plan and
  // the reset time. Read at turn end, so it holds the latest billing status.
  const creditLimitContextRef = useRef<CreditLimitContext>({ tierName: null, resetsAt: null });
  useEffect(() => {
    creditLimitContextRef.current = {
      tierName: billingTierName,
      resetsAt: billingStatus?.usage.resetsAt ?? null,
    };
  }, [billingTierName, billingStatus]);
  const getCreditLimitContext = useCallback(() => creditLimitContextRef.current, []);

  // Re-request the config for a trigger, but ONLY while it is still null
  // (shouldRefetch). A held config is never re-fetched — no polling, no focus
  // storms. Each trigger refetch is a single attempt (the trigger IS the
  // retry); the initial mount fetch does the bounded backoff. Storm-guarded so
  // overlapping triggers can't fan out concurrent requests.
  const refetchConfigOnTrigger = useCallback((trigger: RefetchTrigger) => {
    if (
      !shouldRefetch(
        {
          config: billingConfigRef.current,
          initialFetchFailed: initialFetchFailedRef.current,
        },
        trigger,
      )
    ) {
      return;
    }
    if (configFetchInFlightRef.current) return;
    configFetchInFlightRef.current = true;
    void (async () => {
      try {
        const cfg = await fetchConfigWithRetry(
          () => billingRef.current.getConfig(),
          { maxAttempts: 1 },
        );
        // Only adopt it if we still hold nothing (avoid clobbering a config that
        // landed meanwhile).
        if (cfg && billingConfigRef.current === null) setBillingConfig(cfg);
      } finally {
        configFetchInFlightRef.current = false;
      }
    })();
  }, []);

  // Fetch the billing config on load (public, no auth) with a bounded, backed-off
  // retry so a single transient failure can't darken monetization for the whole
  // session. Cached on success. If every attempt still fails we record that and
  // keep the current "treat the paywall as off" behavior — the trigger refetches
  // (settings entry / 402 / focus) below can still recover it later.
  // The first screen does not need it, so it waits until that screen has painted.
  useEffect(() => {
    let cancelled = false;
    configFetchInFlightRef.current = true;
    const cancelWait = afterFirstPaint(() => {
      void (async () => {
        const cfg = await fetchConfigWithRetry(() => billingRef.current.getConfig());
        configFetchInFlightRef.current = false;
        if (cancelled) return;
        if (cfg) {
          setBillingConfig(cfg);
        } else {
          initialFetchFailedRef.current = true;
        }
      })();
    });
    return () => {
      cancelled = true;
      cancelWait();
      configFetchInFlightRef.current = false;
    };
  }, []);

  // A1 trigger (c): window regains focus after a failed initial fetch. Gated by
  // shouldRefetch to null + initialFetchFailed, so a held config is never
  // re-fetched here. Event-driven (no interval) — nothing is left polling.
  useEffect(() => {
    const onFocus = () => refetchConfigOnTrigger("window-focus");
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refetchConfigOnTrigger]);

  // Fetch billing status after sign-in (only when the paywall is on).
  useEffect(() => {
    if (state !== "ready" || !paywallEnabled) return;
    void refreshBillingStatus();
  }, [state, paywallEnabled, refreshBillingStatus]);

  // Optimistically bump the usage chip when a receipt event fires — avoids
  // a per-message status refetch. Real reconciliation happens on dialog-open
  // and 402. Skips silently before status loads.
  useEffect(() => {
    return onBillingEvent((event) => {
      if (event.type !== "receipt") return;
      setBillingStatus((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          usage: { ...prev.usage, used: prev.usage.used + event.credits },
        };
      });
    });
  }, []);

  // Listen for paywall (402) errors thrown from the chat stream. The human
  // message still renders in-chat via ErrorPrimitive; here we additionally
  // refresh status and auto-open the pricing dialog so there's a clear upgrade
  // path. Active regardless of `paywallEnabled` — a 402 only fires when the
  // backend is enforcing the paywall.
  useEffect(() => {
    return onPaywallError((payload) => {
      if (payload.error === "STORAGE_QUOTA_EXCEEDED" || payload.error === "STORAGE_LIMIT_REACHED") {
        setStorageDialogOpen(true);
        return;
      }
      // A1 trigger (b): a 402 means the backend is enforcing the paywall — if a
      // transient failure left us config-null, recover it now so the pricing
      // dialog can actually mount (no-op when a config is already held).
      refetchConfigOnTrigger("paywall-402");
      // ST3 — branch on the error so we only open the pricing dialog when an
      // upgrade can actually resolve the 402. `credit_budget_exceeded` and a
      // `model_not_allowed` carrying a higher `requiredTier` are upgrade-fixable.
      const actionable = isPaywallActionable(payload, billingConfigRef.current);
      if (actionable) {
        void refreshBillingStatus();
        setPricingOpen(true);
        return;
      }
      // Out of credits on the top tier: no upgrade exists, so the in-chat
      // message stands alone and the dialog stays closed.
      if (payload.error === "credit_budget_exceeded") {
        void refreshBillingStatus();
        return;
      }
      // A `model_not_allowed` with no actionable requiredTier cannot be fixed by
      // upgrading (every tier shares the phala/* namespace). Reset to a
      // verifiable model and surface a brief notice instead of an un-fixable dialog.
      remediateUnavailableModel();
    });
  }, [refreshBillingStatus, remediateUnavailableModel, refetchConfigOnTrigger]);

  useEffect(() => {
    return onModelSelectionError(() => {
      remediateUnavailableModel();
    });
  }, [remediateUnavailableModel]);

  // Mirror the paywall + model-selection subscriptions for the agent path.
  // agentChatApi.ts emits these because chatApi.ts's emitters are module-private.
  useEffect(() => {
    return onAgentPaywallError((payload) => {
      // A1 trigger (b): recover a config-null session on a 402 (see above).
      refetchConfigOnTrigger("paywall-402");
      const actionable = isPaywallActionable(payload, billingConfigRef.current);
      if (actionable) {
        void refreshBillingStatus();
        setPricingOpen(true);
        return;
      }
      // Out of credits on the top tier: no upgrade exists, so the in-chat
      // message stands alone and the dialog stays closed.
      if (payload.error === "credit_budget_exceeded") {
        void refreshBillingStatus();
        return;
      }
      remediateUnavailableModel();
    });
  }, [refreshBillingStatus, remediateUnavailableModel, refetchConfigOnTrigger]);

  useEffect(() => {
    return onAgentModelSelectionError(() => {
      remediateUnavailableModel();
    });
  }, [remediateUnavailableModel]);

  // Auto-dismiss the success notice.
  useEffect(() => {
    if (!billingNotice) return;
    const t = window.setTimeout(() => setBillingNotice(null), 5000);
    return () => window.clearTimeout(t);
  }, [billingNotice]);

  const openPricing = useCallback(() => {
    void refreshBillingStatus();
    setPricingOpen(true);
  }, [refreshBillingStatus]);

  const navigate = useNavigate();
  const location = useLocation();
  // Which screen the address shows (shell/routes.ts). The App stays mounted at
  // /chat/*: the shell toggles surfaces, so the chat runtime, drafts and
  // streams survive every move between them.
  const screen = useMemo(() => screenFor(location.pathname), [location.pathname]);
  // An open that lands on the Feed holds startup reads until the Feed's first
  // network load renders; any other screen releases them (requestLanes.ts, Feed first).
  const onFeed = !LOCAL_VALIDATION && !shareToken && screen.destination === "feed";
  useEffect(() => { noteScreen(onFeed); }, [onFeed]);
  const [chatSlotMounted, setChatSlotMounted] = useState(() => !onFeed);
  const showChatSlot = chatSlotMounted || screen.destination === "chat";
  useEffect(() => {
    if (screen.destination === "chat" && !chatSlotMounted) setChatSlotMounted(true);
  }, [screen.destination, chatSlotMounted]);
  useEffect(() => {
    if (state !== "ready" && onFeed && chatSlotMounted) setChatSlotMounted(false);
  }, [state, onFeed, chatSlotMounted]);

  // Load the model list once we have a backend token (deferred past Feed first load).
  useEffect(() => {
    if (state !== "ready") return;
    const api = createApiClient(BACKEND_URL, { sessionStore: sessionStoreRef.current });
    const token = sessionStoreRef.current.getToken();
    let cancelled = false;
    (async () => {
      try {
        const nextModels = await fetchEnrichedChatModels({
          backendUrl: BACKEND_URL,
          token,
          api,
          isCancelled: () => cancelled,
        });
        if (cancelled || !nextModels) return;
        setModels(nextModels);
      } catch {
        // Models endpoint optional for chatting; default model still works.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [state]);

  const signIn = useCallback(async (hints?: NativeSignInHints, afterSignIn?: (client: TinyCloudWeb) => void) => {
    if (isNativeOpenKeySignIn() && nativeSignOutPending() !== false) {
      setError(NATIVE_SIGN_OUT_WARNING);
      setState("recoverableError");
      return;
    }
    let prefetch: WebSignInPrefetch | undefined;
    let earlyVerify: EarlyVerify | undefined;
    signOutInspectionRef.current?.abort();
    sessionEpochRef.current += 1;
    setError(null);
    // Each tab's remembered place belongs to the account that left it.
    resetNavigationMemory();
    // OpenKey is open and the sign-in is being verified: a held tinycloud.chat tab must not move under it.
    const releaseOriginMove = deferOriginMove();
    try {
      setState("connecting");
      if (isNativeOpenKeySignIn()) {
        // TC-775 E1: OpenKey delegation sign-in in the system browser. The SDK
        // keeps the session key in the device secure store; nothing wallet-shaped
        // signs in the WebView. Throws a user-facing message on cancel/deny.
        const native = await signInNative(nativeConfig, hints);
        setAddress(native.verified.address);
        sessionStoreRef.current.setSession(
          native.verified.token,
          native.verified.expiresIn,
          native.verified.address,
        );
        setNativeSessionActive(true);
        const nativeTcw = native.tcw as TinyCloudWeb;
        const readyTcw = startNativeRenewal(nativeTcw, native.session, native.openkey);
        const accountDid = nativeTcw.did ?? `did:pkh:eip155:1:${native.verified.address}`;
        beginStorageAccountSession(readyTcw, accountDid, readyTcw.spaceId ?? null);
        associateStorageAccountClient(nativeTcw, storageScopeFor(readyTcw)!);
        afterSignIn?.(readyTcw);
        setTcw(readyTcw);
        setDid(accountDid);
        setSpaceId(readyTcw.spaceId ?? null);
        void ensureTranscriptWriterDelegation({ tcw: readyTcw, backendUrl: BACKEND_URL, sessionStore: sessionStoreRef.current });
        setState("ready");
        return;
      }
      prefetch = createWebSignInPrefetch(BACKEND_URL, { requestNonce });
      const { address: connectedAddress, openkey, web3Provider } = await connectWallet({
        appName: APP_NAME,
        host: OPENKEY_HOST,
      });
      openkeyRef.current = openkey;
      setAddress(connectedAddress);

      const manifest = await prefetch.manifest();

      setState("signing");
      // setupSpaceSession + ensureSpaceExists happen inside the SDK when
      // autoCreateSpace is true; the manifest grants tinycloud.kv on the space.
      const platform = appPlatform();
      const signInConfig = {
        address: connectedAddress,
        autoCreateSpace: !LOCAL_VALIDATION,
        includeAccountRegistryPermissions: false as const,
        ...registryPublishConfig(),
        tinycloudHosts: TINYCLOUD_HOSTS,
        uiPlatform: sdkUiPlatform(),
        // Sign-in excludes secret decryption. Chat requests its own history key on first use.
        manifest: platform === "web"
          ? webSignInManifest(manifest, readHomeFeatures(browserRevisionStore(), connectedAddress), connectedAddress)
          : baseSignInManifest(manifest, connectedAddress),
        // The dev WebView runs at localhost:5186, whose port the SDK signs into
        // SIWE's domain. Production accepts the fixed Tauri hostname instead.
        ...(import.meta.env.DEV && "__TAURI_INTERNALS__" in globalThis ? { domain: "localhost" } : {}),
        // Flag OFF: {} (config unchanged). ON: the SDK adds kv/sync beside kv/get for the
        // replica prefixes at this sign-in; see lib/replication/replicationClient.ts.
        ...(LOCAL_VALIDATION ? {} : await replicationConfigPatch(replicationPrincipalFor(connectedAddress))),
      };
      // The nonce is single-use and short-lived, and the SDK signs it into the SIWE: fetched last, so the steps above
      // (OpenKey connect, manifest, replication config) cannot age it.
      const nonce = await prefetch.nonceForSigning(connectedAddress);
      // After the signature the SDK can run past the nonce's life; the signed bytes are verified once, in time (lib/webSignInEarlyVerify.ts).
      earlyVerify = createEarlyVerify(
        { verify: (message, signature) => verifySession(BACKEND_URL, message, signature) },
        prefetch.nonceIssuedAt?.() ?? Date.now(),
      );
      // OpenKey offers renewal alongside sign-in on web and desktop.
      const renewalModule = !LOCAL_VALIDATION && (platform === "web" || platform === "tauri")
        ? await import("./lib/renewalReceipt")
        : undefined;
      const renewal = renewalModule
        ? renewalModule.webSignInRenewal(openkey, signInConfig.manifest, platform === "web" ? earlyVerify.observe : undefined)
        : undefined;
      const signingProvider = prefetch.guardSigning(web3Provider);
      const { tcw: signedTcw, session } = LOCAL_VALIDATION
        ? await (async () => {
            const localTcw = createTinyCloudWeb(signingProvider, { ...signInConfig, nonce, siweConfig: { nonce } });
            await prepareLocalSignIn(localTcw);
            await localTcw.clearPersistedSession(connectedAddress);
            return { tcw: localTcw, session: await localTcw.signIn({ nonce }) };
          })()
        : platform === "tauri" && renewal && renewalModule
          ? await renewalModule.desktopSignInWithRenewal(renewal.config, async (config) => {
              if (config) return createAndSignIn(signingProvider, { ...signInConfig, nonce, ...config });
              prefetch?.cancel();
              prefetch = createWebSignInPrefetch(BACKEND_URL, {
                requestNonce: (url) => requestNonce(url, connectedAddress),
              });
              const retryNonce = await prefetch.nonceForSigning(connectedAddress);
              return createAndSignIn(prefetch.guardSigning(web3Provider), { ...signInConfig, nonce: retryNonce });
            })
          : await createAndSignIn(signingProvider, { ...signInConfig, nonce, ...renewal?.config });

      rememberReplicationPrincipal(signedTcw);
      // Exchange the SIWE message for a backend Bearer token (for /api/chat).
      const verified = await earlyVerify.settle(session, () => verifySession(BACKEND_URL, session.siwe, session.signature));
      if (!clearWebSignOutPending(connectedAddress)) {
        throw new UserFacingError("Sign-out didn't finish on this device. Sign in again, then sign out.");
      }
      sessionStoreRef.current.setSession(verified.token, verified.expiresIn, connectedAddress);
      // OpenKey signed and recorded the lease but doesn't send it to the node: the session's node admits it here,
      // within a minute of its arrival, else this sign-in runs to its signed end without renewal (lib/renewalReceipt.ts).
      await renewal?.admit(signedTcw, connectedAddress);
      // Marked current only if the manifest this sign-in used carries the bundle (an older served manifest does not).
      recordManifestRevisionIfSigned(browserRevisionStore(), connectedAddress, manifest);
      // The SDK keeps this provider for later user-authorized operations;
      // only the verified login's signatures use the prefetched nonce guard.
      prefetch.complete();
      // The sign-in is verified: start the first sync (ON only; nothing else starts it).
      startReplicationFill(signedTcw);

      const signedInTcw = LOCAL_VALIDATION ? useLocalCanvasStorage(useLocalThreadStorage(signedTcw)) : signedTcw;
      beginStorageAccountSession(signedInTcw, signedTcw.did ?? null, signedTcw.spaceId ?? null);
      associateStorageAccountClient(signedTcw, storageScopeFor(signedInTcw)!);
      afterSignIn?.(signedInTcw);
      setTcw(signedInTcw);
      setDid(signedTcw.did ?? null);
      setSpaceId(signedTcw.spaceId ?? null);
      void ensureTranscriptWriterDelegation({ tcw: signedTcw, backendUrl: BACKEND_URL, sessionStore: sessionStoreRef.current });
      setState("ready");
    } catch (caught) {
      // The SDK's own code for a sign-in that ends with the account setup declined or closed (it is rethrown as is).
      // Native sign-in words its own account refusal, so only the web path reads it here.
      if (!isNativeOpenKeySignIn() && isAccountSetupRequired(caught)) {
        setError(ACCOUNT_SETUP_DECLINED_MESSAGE);
        setState("recoverableError");
        return;
      }
      if (isSignInCancelled(caught)) {
        setError(null);
        setState("unauthenticated");
        return;
      }
      setError(describeAuthFailure(caught));
      setState("recoverableError");
    } finally {
      releaseOriginMove();
      earlyVerify?.dispose();
      prefetch?.cancel();
    }
  }, []);

  const signOut = useCallback(async (options: {
    terminal?: string;
    revokeNative?: boolean;
    pendingChoice?: "keep" | "save";
    approvedRecordingIds?: readonly string[];
    inventory?: SignOutUnsentInventory | null;
    reviewOnly?: boolean;
    retryRecordingNotes?: boolean;
    confirmActiveRecording?: boolean;
    inspection?: { controller: AbortController; onDone: () => void };
  } = {}) => {
    if (signOutInFlightRef.current || options.inspection?.controller.signal.aborted) {
      if (options.terminal) {
        pendingTerminalSignOut.current ??= { terminal: options.terminal, revokeNative: options.revokeNative };
        signOutInspectionRef.current?.abort();
      }
      options.inspection?.onDone();
      return;
    }
    if (!options.terminal && options.pendingChoice !== "save" && !options.reviewOnly &&
      !options.confirmActiveRecording && recorderSignOutRef.current.active) {
      options.inspection?.onDone();
      setActiveRecordingSignOutOpen(true);
      return;
    }
    signOutInFlightRef.current = true;
    setSigningOut(true);
    setError(null);
    try {
      if (!options.terminal && options.pendingChoice === "save") {
        if (!tcw?.did || !options.inventory) return;
        const before = options.inventory;
        const epoch = sessionEpochRef.current;
        const check = new AbortController();
        const { signal } = check;
        const stillSaving = () => !signal.aborted && epoch === sessionEpochRef.current && !pendingTerminalSignOut.current;
        const showResult = (inventory: SignOutUnsentInventory, hadError: boolean) => {
          const saved = { ids: inventory.voiceRecordingIds, inventory, error: null, tapGuard: true,
            sendStatus: signOutSaveStatus(before, inventory, !mobileRetentionUnsupported, hadError) };
          setPendingVoiceNoteSignOut(saved);
          setTimeout(() => setPendingVoiceNoteSignOut((current) => current === saved ? { ...saved, tapGuard: false } : current), 500);
        };
        // This is a save, not a credential transition. Never arm a durable sign-out fence here.
        signOutInspectionRef.current = check;
        try {
          const { collectSignOutUnsentInventory, drainSendableWorkForSignOut } = await import("./lib/signOutUnsentInventory");
          if (!stillSaving()) return;
          const { hadError } = await drainSendableWorkForSignOut({
            tcw, did: tcw.did, spaceId: tcw.spaceId ?? null, inventory: before,
            keepRecordings: !mobileRetentionUnsupported, signal, onSending: () => { signOutInspectionRef.current = null; },
          });
          if (!stillSaving()) return;
          signOutInspectionRef.current = check;
          const remaining = await readUntilCancelled(signal, () => withVoiceNoteReadDeadline("check work after saving", () =>
            collectSignOutUnsentInventory({ did: tcw.did, spaceId: tcw.spaceId ?? null, platform, signal })));
          if (stillSaving()) showResult(remaining, hadError);
        } catch {
          if (stillSaving()) showResult({ ...before, indeterminate: true }, true);
        } finally {
          signOutInspectionRef.current = null;
          if (!pendingTerminalSignOut.current) void nativeRenewalRef.current?.resume();
        }
        return;
      }
      if (options.terminal && finishSettingsSignOutWork.current) await finishSettingsSignOutWork.current();
      const nativeSession = isNativeOpenKeySession();
      const revokeNative = nativeSession && (!options.terminal || options.revokeNative);
      const signOutAddress = sessionStoreRef.current.getAddress() ?? address;
      let webFenceToken: string | undefined;
      let nativeFenceStored = true;
      let fenceInstalled = false;
      const installSignOutFence = () => {
        if (fenceInstalled) return true;
        if (revokeNative) {
          nativeFenceStored = setNativeSignOutPending(true);
          if (!nativeFenceStored) return false;
        } else if (!nativeSession && signOutAddress) {
          webFenceToken = setWebSignOutPending(signOutAddress) ?? undefined;
          if (!webFenceToken) return false;
        }
        sessionEpochRef.current += 1;
        fenceInstalled = true;
        return true;
      };
      const releaseSignOutFence = () => {
        if (revokeNative) return setNativeSignOutPending(false);
        return !webFenceToken || !signOutAddress || clearWebSignOutPending(signOutAddress, webFenceToken);
      };
      const stopForFenceFailure = () => {
        setError(nativeSession ? NATIVE_SIGN_OUT_WARNING
          : "Couldn't sign you out on this device. You're still signed in. Try again.");
        void nativeRenewalRef.current?.resume();
      };
      if (!options.terminal && tcw?.did) {
        const checkEpoch = sessionEpochRef.current;
        const check = options.inspection?.controller ?? new AbortController();
        const { signal } = check;
        signOutInspectionRef.current = check;
        // A progress threshold, not a deadline: the result belongs to this live attempt.
        let progress: ReturnType<typeof setTimeout> | undefined;
        if (!options.inspection) {
          setSignOutReading("checking");
          progress = setTimeout(() => setSignOutReading("slow"), 5_000);
        }
        const checkIsCurrent = () => !signal.aborted && sessionEpochRef.current === checkEpoch;
        let unsaved: VoiceNoteRecording[] = [];
        let needsApproval = false;
        let openingNotes = false;
        let checkedIds: readonly string[] | undefined;
        try {
          await readUntilCancelled(signal, async () => {
            await captureEngineSettled();
            if (!signal.aborted && !captureEngineAvailable()) await enableWebCaptureEngine();
          });
          if (!checkIsCurrent()) return;
          if (options.reviewOnly) {
            const inventory = await readUntilCancelled(signal, async () => {
              const { collectSignOutUnsentInventory } = await import("./lib/signOutUnsentInventory");
              if (signal.aborted) throw signal.reason;
              return collectSignOutUnsentInventory({ did: tcw.did, spaceId: tcw.spaceId ?? null, platform, signal });
            });
            if (!checkIsCurrent()) return;
            checkedIds = inventory.voiceRecordingIds;
            if (!checkedIds) throw new Error(SIGN_OUT_WORDS.recordingCheckFailed);
            if (options.retryRecordingNotes && checkedIds.length > 0) {
              openingNotes = true;
              await readUntilCancelled(signal, prepareRecordingNoteStorage);
            }
            if (checkIsCurrent()) setPendingVoiceNoteSignOut({ ids: checkedIds, inventory, error: null });
            return;
          }
          unsaved = await readUntilCancelled(signal, async () => {
            if (!captureEngineAvailable()) {
              const { readAccountLocalRecordingInventory } = await import("./lib/originMove");
              const local = await readAccountLocalRecordingInventory({ did: tcw.did });
              if (local.recordingIds.length > 0) throw new Error(SIGN_OUT_WORDS.recordingCheckFailed);
              return [];
            }
            return (await VoiceNotes.listPending()).recordings.filter((note) =>
              (note.owner?.toLowerCase() === tcw.did.toLowerCase() || (mobileRetentionUnsupported && !note.owner)) &&
                (mobileRetentionUnsupported ? note.ledger?.audio.state !== "saved" : !hasVerifiedSpaceCopy(note)));
          });
          if (!checkIsCurrent()) return;
          checkedIds = unsaved.map(({ id }) => id);
          if (checkedIds.some((id) => !id) || new Set(checkedIds).size !== checkedIds.length)
            throw new Error(SIGN_OUT_WORDS.recordingCheckFailed);
          if (unsaved.length > 0 && !options.pendingChoice) {
            const approved = new Set(options.approvedRecordingIds);
            needsApproval = unsaved.some(({ id }) => !id || !approved.has(id));
            if (!needsApproval) {
              openingNotes = true;
              await readUntilCancelled(signal, prepareRecordingNoteStorage);
            }
          }
        } catch {
          if (!checkIsCurrent()) return;
          const notesBlocked = openingNotes || Boolean(options.retryRecordingNotes);
          const message = openingNotes ? SIGN_OUT_WORDS.recordingNotesBlocked : SIGN_OUT_WORDS.recordingCheckFailed;
          setError(message);
          setPendingVoiceNoteSignOut({ ids: openingNotes ? checkedIds : undefined, inventory: options.inventory, notesBlocked, error: message });
          void nativeRenewalRef.current?.resume();
          return;
        } finally {
          clearTimeout(progress);
          signOutInspectionRef.current = null;
          setSignOutReading(null);
          options.inspection?.onDone();
          if (options.confirmActiveRecording) setActiveRecordingSignOutOpen(false);
        }
        if (!checkIsCurrent()) return;
        if (options.confirmActiveRecording) recorderSignOutRef.current.discard();
        if (needsApproval) {
          setPendingVoiceNoteSignOut({ ids: checkedIds, inventory: options.inventory, error: null });
          return;
        }
        if (!installSignOutFence()) {
          stopForFenceFailure();
          return;
        }
        if (unsaved.length > 0 && options.approvedRecordingIds) {
          try {
            await deletePendingRecordings(unsaved);
          } catch {
            // A retry rechecks live IDs before deleting anything. Don't wait on another read to show this error.
            setPendingVoiceNoteSignOut({
              ids: checkedIds,
              inventory: options.inventory,
              error: "Couldn't delete all your voice notes, so you're still signed in. Try again.",
            });
            if (!releaseSignOutFence()) setError(WEB_SIGN_OUT_ABORT_WARNING);
            void nativeRenewalRef.current?.resume();
            return;
          }
        }
        if (pendingTerminalSignOut.current) { releaseSignOutFence(); return; }
      } else {
        options.inspection?.onDone();
      }
      if (!installSignOutFence()) {
        stopForFenceFailure();
        return;
      }
      if (!await captureHandoff()) {
        if (!releaseSignOutFence()) setError(WEB_SIGN_OUT_ABORT_WARNING);
        if (!options.terminal) void nativeRenewalRef.current?.resume();
        return;
      }
      // Home answers held from a closed page get one bounded try while the session still works.
      if (tcw) await settleHeldAnswersForSignOut(tcw);
      // Framed apps' grants are revoked while One's session can still sign the revocations (bounded).
      if (ONE_APPS_ENABLED) await closeAllEmbeds();
      const openKeyClient = !nativeSession && !options.terminal ? openkeyRef.current : null;
      const terminal = pendingTerminalSignOut.current?.terminal ?? options.terminal;
      const shouldRevoke = pendingTerminalSignOut.current ? pendingTerminalSignOut.current.revokeNative : revokeNative;
      if (revokeNative && !shouldRevoke) releaseSignOutFence();
      completeLocalSignOut(nativeFenceStored ? terminal ?? null : NATIVE_SIGN_OUT_WARNING,
        Boolean(terminal), webFenceToken);
      setPendingVoiceNoteSignOut(null);
      const epoch = sessionEpochRef.current;
      if (shouldRevoke) {
        void withCaptureDeadline(signOutNative()).then(() => {
          if (sessionEpochRef.current === epoch && !sessionStoreRef.current.hasSession()
            && !setNativeSignOutPending(false)) setError(NATIVE_SIGN_OUT_WARNING);
        }).catch((caught: unknown) => {
          logNativeOpenKeyError("sign-out revoke", caught);
          if (sessionEpochRef.current === epoch && !sessionStoreRef.current.hasSession()) {
            setError(NATIVE_SIGN_OUT_WARNING);
          }
        });
      }
      if (!nativeSession && !options.terminal) {
        void signOutOpenKeySession(openKeyClient, () => new OpenKey({
          appName: APP_NAME,
          host: OPENKEY_HOST,
        })).then((outcome) => {
          if (sessionEpochRef.current !== epoch || sessionStoreRef.current.hasSession()) return;
          if (outcome.status === "cancelled" || outcome.status === "unverified" || outcome.status === "remote-unavailable") {
            setError(OPENKEY_SIGN_OUT_UNPROVEN_NOTE);
          }
        }, (caught: unknown) => logNativeOpenKeyError("OpenKey sign-out", caught));
      }
    } finally {
      signOutInFlightRef.current = false;
      setSigningOut(false);
      const terminal = pendingTerminalSignOut.current;
      pendingTerminalSignOut.current = null;
      if (terminal) void signOutRef.current?.(terminal);
    }
  }, [address, captureHandoff, completeLocalSignOut, tcw, mobileRetentionUnsupported, platform]);

  useEffect(() => { signOutRef.current = signOut; }, [signOut]);

  const canCancelSignOut = () => {
    const inspection = signOutInspectionRef.current;
    if (!inspection) return !signOutInFlightRef.current;
    inspection.abort();
    return true;
  };

  const isReady = state === "ready" && tcw !== null;
  useEffect(() => { setSignedIn(isReady); }, [isReady]);
  // The share stores are not the Feed's: a Feed landing binds them after its first load (src/lib/shareStoresBinding.ts).
  useEffect(() => bindShareStores(isReady && !LOCAL_VALIDATION ? tcw : null), [isReady, tcw]);
  // Preload the remaining screens' chunks once Feed's first load and initial paint settle
  // (during browser idle, unless Data Saver is on), so secondary navigation opens promptly without
  // competing against Feed's first load (src/shell/lazyTab.tsx).
  useEffect(() => {
    if (!isReady) return;
    return scheduleLazyScreenPreload(LAZY_SCREENS);
  }, [isReady]);
  // Keep ChatSlot unmounted on Feed-only landings until the user actually opens Chat
  // (or triggers File > New Chat), preventing hidden Chat runtime mounts and 30-thread
  // history prefetches while on Feed. When Feed's first load settles (or the user moves to
  // another non-Chat screen, or `tcw` is swapped) with Chat still unmounted, settle the
  // replication first-load gate so active KV prefixes can sync without waiting for the deadline.
  useEffect(() => {
    if (!isReady || chatSlotMounted) return;
    let cancelled = false;
    void afterFeedFirst(() => {
      if (!cancelled) markAppFirstLoadSettled();
      return Promise.resolve();
    });
    return () => {
      cancelled = true;
    };
  }, [isReady, chatSlotMounted, tcw]);
  // The offline state still HOLDS a session, so its "Try again" re-runs the
  // restore. Only a settled signed-out state (no restorable session) starts the
  // full OpenKey sign-in.
  // On iOS and Android signing in opens Exo's own sign-in screen, which then
  // runs `signIn` with the hints it collected. The screen is also asked for
  // by the signed-out local home and the recorder.
  const nativeSignIn = isNativeOpenKeySignIn();
  // Authentication has answered, and the answer is "not signed in" — the
  // only condition under which a private surface may be redirected away.
  const authSettledSignedOut = isAuthSettledSignedOut(state);

  const openSavedNote = useOpenSavedNote(tcw);
  const showRecordingNote = useShowRecordingNote();
  const loadFirstScreen = useCallback(() => readFirstScreen(tcw!, did), [tcw, did]);
  const cachedFirstScreen = useCallback(() => readCachedFirstScreen(did), [did]);
  const { size } = useSizeClass();
  const showSettings = !LOCAL_VALIDATION && screen.id === "settings";
  // Retired addresses (/chat/meetings, /chat/connectors/library) still resolve:
  // they are replaced with their new home below.
  const legacy = legacyRedirectFor(location.pathname);

  // Voice notes exist inside the Exo mobile app only. Once ready, the one
  // recorder (RecorderProvider, below) serves every view of it; a recording
  // still running from the offline screen is picked up there, never restarted.
  const voiceNotesInApp = useSyncExternalStore(subscribeCaptureCapabilities, captureEngineAvailable);

  const capabilities = captureCapabilities();
  const deviceCapture = voiceNotesInApp && capabilities.offlineRecorder && !LOCAL_VALIDATION &&
    (state === "offline" || state === "unauthenticated" || state === "recoverableError");
  useEffect(() => {
    if (deviceCapture) for (const screen of [DeviceCaptureSurface, DeviceCaptureSettings]) screen.preload().catch(() => {});
  }, [deviceCapture]);
  useEffect(() => {
    if (voiceNotesInApp && (isReady || deviceCapture)) {
      importPhoneRecorder().catch(() => {});
    }
  }, [voiceNotesInApp, isReady, deviceCapture]);
  const settleSignedOut = useCallback(() => {
    setError(null);
    setState("unauthenticated");
  }, []);
  const nativeSignInFlow = useNativeSignIn({
    native: nativeSignIn, state, localHome: deviceCapture && state !== "recoverableError", signIn, restoreSession, settleSignedOut,
  });
  const authAction = nativeSignInFlow.authAction;
  // Which desktop menu items lead somewhere on the screen now (lib/desktopMenu.ts).
  const desktopMenuState = computeDesktopMenuState({
    isReady, deviceCapture, nativeSignInScreenShown: nativeSignInFlow.screenShown, voiceNotesInApp,
    shareLinkActive: Boolean(shareToken) || (isShareLinkPath(location.pathname) && !nativeSignInFlow.screenShown),
    localValidation: LOCAL_VALIDATION,
  });
  const openSettingsFromMenu = useCallback(() => navigate(PATHS.settings), [navigate]);
  // File > New Chat: the Chat screen (not Home, which is the Feed), then a new chat there.
  const openNewChatFromMenu = useCallback(() => {
    setChatSlotMounted(true);
    navigate(PATHS.chat);
    requestNewChat();
  }, [navigate]);
  const openHelpFromMenu = useCallback(() => navigate(PATHS.about), [navigate]);
  // Which social buttons the native sign-in screen may offer; Apple appears only once OpenKey lists it.
  const [socialProviders, setSocialProviders] = useState<OpenKeySocialProvider[]>([]);
  useEffect(() => {
    if (!nativeSignInFlow.screenShown) return;
    let live = true;
    void loadOpenKeySocialProviders(OPENKEY_HOST).then((loaded) => { if (live) setSocialProviders(loaded); });
    return () => { live = false; };
  }, [nativeSignInFlow.screenShown]);

  // The pending-count badge follows the drain record's store directly — no
  // polling, no second count, no state of its own. Whichever path settles the
  // queue next (the headless drainer or a Connectors sync) publishes into the
  // same store, so the count clears without a reload. The record is null while
  // signed out (cleared in `signOut`) and the helper is silent on dark, so
  // this is a no-op for every user on today's default deployment.
  const drainRecord = useSyncExternalStore(
    subscribeBackgroundDrainRecord,
    readBackgroundDrainRecord,
    readBackgroundDrainRecord,
  );
  // Hidden on the connectors route: the detailed queue state is visible there.
  const pendingMeetings = screen.destination === "connectors" ? 0 : badgePendingCount(drainRecord);

  // Belt-and-suspenders guard: if the user lands on (or is on) Settings or
  // Connectors while signed out (post-signOut flip, deep link, etc.), send them
  // home. These pages only render inside the isReady branch below, so this is
  // the sole place the URL gets normalized. Capture never redirects: the
  // sign-in surface renders in place (shell/routes.ts).
  //
  // Keyed on the SETTLED signed-out states, not on `!isReady`: a cold reload of
  // a private surface starts in `booting` and stays there until the persisted
  // session finishes restoring, and throwing the pathname away in that window
  // breaks the share/bookmark/reload contract these routes exist for. While
  // authentication is still deciding the address is held and BootSurface shows.
  useEffect(() => {
    if (authSettledSignedOut && (screen.destination === "connectors" || (!deviceCapture && redirectsWhenSignedOut(screen)))) {
      navigate(HOME_PATH, { replace: true });
    }
  }, [authSettledSignedOut, deviceCapture, screen, navigate]);

  // Forward a retired address (LEGACY_REDIRECTS) to its canonical home.
  // `replace` keeps the dead route out of history, so Back does not bounce
  // through it. Signed out, it goes home instead: Library is only reachable ready.
  useEffect(() => {
    if (!legacy) return;
    // Same rule as the guard above: mid-restore is not an answer. Hold the
    // legacy address until authentication settles, or the cold forward lands
    // home instead of Library.
    if (!isReady && !authSettledSignedOut) return;
    navigate(isReady ? legacy.to : HOME_PATH, { replace: true });
  }, [legacy, isReady, authSettledSignedOut, navigate]);

  // A1 trigger (a): entering the settings page recovers a config-null session
  // (the Plan & Usage card lives there). No-op when a config is already held.
  useEffect(() => {
    if (showSettings) refetchConfigOnTrigger("settings-entry");
  }, [showSettings, refetchConfigOnTrigger]);

  // Settings' Back: history-back, so wherever the user came from restores its
  // scroll and focus naturally; home when there's no in-app history (deep link
  // or refresh on /chat/settings). react-router v7 stamps `idx` on history state.
  const onBack = useCallback(() => {
    const idx = (window.history.state as { idx?: number } | null)?.idx;
    if (typeof idx === "number" && idx > 0) {
      navigate(-1);
    } else {
      navigate(HOME_PATH, { replace: true });
    }
  }, [navigate]);

  // Extract speaker embeddings locally; only OpenKey can compare them with enrolled peers.
  const [liveVoiceprintMatcher, setLiveVoiceprintMatcher] = useState<VoiceprintMatcher | undefined>(undefined);
  useEffect(() => {
    if (!tcw || LOCAL_VALIDATION || !voiceprintNamingEnabled()) {
      setLiveVoiceprintMatcher(undefined);
      return;
    }
    let alive = true;
    let poll: (() => void) | undefined;
    void Promise.all([
      import("./lib/speakerNaming/voiceprintDelegationStore"),
      import("./lib/speakerNaming/voiceprintLiveMatcher"),
    ]).then(([store, matcher]) => {
      if (!alive) return;
      const openkeyApiUrl = store.resolveOpenKeyApiOrigin(OPENKEY_HOST);
      setLiveVoiceprintMatcher(() => matcher.createLiveVoiceprintMatcher({ tcw, openkeyApiUrl }));
      poll = () => { void store.pollPendingVoiceprintInvites({ tcw, openkeyApiUrl }).catch(() => undefined); };
      poll();
      window.addEventListener("focus", poll);
    }).catch(() => undefined);
    return () => {
      alive = false;
      if (poll) window.removeEventListener("focus", poll);
    };
  }, [tcw]);

  const onSelectionAuthFailure = useCallback(() => {
    void (async () => {
      try { await clearSessionAfterHandoff(sessionStoreRef.current); }
      catch { return; }
      setError("Your session expired. Sign in again to continue.");
      setState("recoverableError");
    })();
  }, []);

  // The composer's toolbar: the model chip (a sheet on phones) and, with the
  // paywall on, the usage chip. App owns both, so they survive ChatWorkspace's
  // import-refresh remount.
  const composerToolbar = isReady ? (
    <Suspense fallback={null}>
      <ModelPicker
        model={selectionView.model}
        models={models}
        disabled={!selectionView.canPick}
        status={selectionView.message}
        onPick={pickModel}
        presentation={size === "compact" ? "sheet" : "popover"}
      />
      {paywallEnabled && (
        <UsageIndicator
          status={billingStatus}
          tierName={billingTierName}
          onClick={billingLinks ? openPricing : undefined}
          onOpenRates={openRates}
        />
      )}
    </Suspense>
  ) : null;

  const signedInShellMounted =
    !shareToken
    && !(isShareLinkPath(location.pathname) && !nativeSignInFlow.screenShown)
    && isReady
    && Boolean(tcw);
  useEffect(() => {
    if (!signedInShellMounted) return;
    return afterPaintFrames(() => {
      markExo("exo:shell-paint", { from: "session" });
    });
  }, [signedInShellMounted]);

  const feedAccount = tcw ? JSON.stringify([tcw.did, tcw.spaceId]) : null;
  return (
    <HomeFeatureAccessContext.Provider value={featureAccess}>
    <FeedCommentDraftScope account={feedAccount}>
    <RecorderProvider
      tcw={isReady ? tcw : null}
      backendUrl={BACKEND_URL}
      sessionStore={sessionStoreRef.current}
      enabled={voiceNotesInApp && !LOCAL_VALIDATION}
      onAccountReady={setCaptureReadyTcw}
      pipeline={voiceNotePipeline}
      signedOut={state === "unauthenticated" && !sessionStoreRef.current.hasSession()}
      onSignedOut={captureHandoff}
      onSignIn={authAction}
      minimiseOnSignIn={nativeSignIn}
      onShowNote={showRecordingNote}
    >
    <ActiveRecordingSignOutBridge onState={(next) => { recorderSignOutRef.current = next; }} />
    <div
      className="tc-app-viewport flex flex-col bg-background text-foreground"
      style={{ height: "var(--tc-app-height, 100dvh)" }}
    >
      {LOCAL_VALIDATION && (
        <div role="status" className="border-b px-4 py-2 text-sm">
          Local validation: chats and memory stay in this tab and reset on reload.
          Existing account memory, settings and connector sync are disabled.
        </div>
      )}

      <div className="min-h-0 flex-1">
        {shareToken ? (
          <main className="h-full pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] pt-[env(safe-area-inset-top)]">
            <Suspense fallback={<div className="p-8 text-sm text-muted-foreground">Loading shared chat...</div>}>
              <SharedThreadSurface
                token={shareToken}
                onClose={() => {
                  setShareToken(null);
                  if (window.location.hash.startsWith("#share=")) {
                    window.history.replaceState(null, "", window.location.pathname + window.location.search);
                  }
                }}
              />
            </Suspense>
          </main>
        ) : isShareLinkPath(location.pathname) && !nativeSignInFlow.screenShown ? (
          // A share link (TC-3195): who shared what, sign-in, then the recording in your Library.
          <Suspense fallback={null}>
            <ShareLinkSurface tcw={isReady ? tcw : null} state={state} error={error} onSignIn={authAction} />
          </Suspense>
        ) : isReady && tcw ? (
          <AgentAccessProvider tcw={tcw} sessionStore={sessionStoreRef.current} backendUrl={BACKEND_URL}
            appName={APP_NAME} openkeyHost={OPENKEY_HOST} tinycloudHosts={tcw.hosts}
            active={screen.id === "settings" || (screen.destination === "chat" && classicChatActive)}>
            <TranscriberLibrarySyncProvider enabled={!LOCAL_VALIDATION} tcw={tcw} backendUrl={BACKEND_URL} sessionStore={sessionStoreRef.current}>
            {/* The shell keeps ChatWorkspace mounted while another surface is
                shown — a visibility toggle (not a <Routes> swap) preserves the
                assistant runtime, the active thread, and composer state across
                navigation. */}
            <HomeEntryGate load={loadFirstScreen} cached={cachedFirstScreen}>
            <RecorderShell
              onOpenNote={openSavedNote}
              screen={screen}
              platform={platform}
              pendingMeetings={pendingMeetings}
              accountDid={did}
              chat={
                showChatSlot ? (
                  <ChatSlot account={LOCAL_VALIDATION ? null : did} tcw={tcw} active={screen.destination === "chat"} onReconnect={(resume) => void signIn(undefined, resume)} onClassicActiveChange={setClassicChatActive} classic={
                  <ChatWorkspace
                    key={importRefreshKey}
                    tcw={tcw}
                    sessionStore={sessionStoreRef.current}
                    backendUrl={BACKEND_URL}
                    selectionControllerRef={selectionControllerRef}
                    selectionView={selectionView}
                    memoryRef={memoryRef}
                    onSelectionView={setSelectionView}
                    onSelectionAuthFailure={onSelectionAuthFailure}
                    onMemoryUpdated={onMemoryUpdated}
                    contextTokensFor={contextTokensFor}
                    onBackgroundUsageSettled={refreshBillingStatus}
                    composerToolbar={composerToolbar}
                    // Keep live-recording status without the header microphone button.
                    headerRecorder={<HeaderLiveChip />}
                    settings={!LOCAL_VALIDATION}
                    billingStatus={billingStatus}
                    getCreditLimitContext={getCreditLimitContext}
                    prefetchActive={screen.destination === "chat" && classicChatActive}
                  />
                  } />
                ) : null
              }
              capture={LOCAL_VALIDATION ? null : <CaptureSurface
                tcw={tcw}
                backendUrl={BACKEND_URL}
                sessionStore={sessionStoreRef.current}
                active={screen.destination === "capture"}
                onSummarySettled={refreshBillingStatus}
                matchVoiceprints={liveVoiceprintMatcher}
                openkeyHost={OPENKEY_HOST}
                screen={screen}
                meetingsSlot={
                  <MeetingsSection
                    backendUrl={BACKEND_URL}
                    sessionStore={sessionStoreRef.current}
                  />
                }
              />}
              connectors={LOCAL_VALIDATION ? null : <HomeFeatureGate feature="connectors">
                <div className="flex h-full min-h-0 flex-col">
                  {tcw && address ? <Suspense fallback={null}><LegacyConnectorKeys tcw={tcw} address={address} /></Suspense> : null}
                  <div className="min-h-0 flex-1">
                    <ConnectorsPage
                      tcw={tcw}
                      backendUrl={BACKEND_URL}
                      sessionStore={sessionStoreRef.current}
                    />
                  </div>
                </div>
              </HomeFeatureGate>}
              feed={LOCAL_VALIDATION ? null : <FeedView tcw={tcw} backendUrl={BACKEND_URL} sessionStore={sessionStoreRef.current} onReconnect={authAction} calendar={calendarRef.current} />}
              apps={LOCAL_VALIDATION ? null : ONE_ADD_APP_ENABLED && screen.id === "addApp"
                ? <AddAppPage />
                : screen.id === "sites"
                ? <OpenSitePage tcw={tcw} />
                : ONE_NAV_ENABLED && screen.appId
                ? <OneAppScreen appId={screen.appId} tcw={tcw} accountDid={did} fallback={<AppsPage accountDid={did} pendingMeetings={pendingMeetings} tcw={tcw} />} />
                : ONE_APPS_ENABLED && screen.appId
                ? <FramedAppScreen appId={screen.appId} tcw={tcw} fallback={<AppsPage accountDid={did} pendingMeetings={pendingMeetings} tcw={tcw} />} />
                : <AppsPage accountDid={did} pendingMeetings={pendingMeetings} tcw={tcw} />}
              settings={LOCAL_VALIDATION ? null : <SettingsPage
                address={address}
                did={did}
                spaceId={spaceId}
                state={state}
                error={error}
                onSignOut={(opts) => void signOut(opts)}
                recordingRead={signOutReading}
                onCancelRecordingRead={() => {
                  if (canCancelSignOut()) {
                    setPendingVoiceNoteSignOut(null);
                    setActiveRecordingSignOutOpen(false);
                  }
                }}
                finishSignOutWork={finishSettingsSignOutWork}
                isRecordingActive={() => recorderSignOutRef.current.active}
                signingOut={signingOut}
                paywallEnabled={paywallEnabled}
                accountEraseEnabled={accountEraseEnabled}
                onBack={onBack}
                tcw={tcw}
                memoryRef={memoryRef}
                onMemoryUpdated={onMemoryUpdated}
                onImported={onImported}
                billingStatus={billingStatus}
                billingTierName={billingTierName}
                onManagePlan={openPricing}
                onOpenRates={openRates}
                backendUrl={BACKEND_URL}
                sessionStore={sessionStoreRef.current}
                openkey={openkeyRef.current}
                openkeyHost={OPENKEY_HOST}
              />}
              about={<AboutPage onBack={onBack} />}
            />
            </HomeEntryGate>
            </TranscriberLibrarySyncProvider>
          </AgentAccessProvider>
        ) : deviceCapture && !nativeSignInFlow.screenShown ? (
          <RecorderShell
            screen={screen}
            platform={platform}
            pendingMeetings={0}
            chat={<BootSurface state={state} error={error} onAction={authAction} />}
            // Feed is the first screen: signed out it asks to sign in in place, under the Feed tab.
            feed={<BootSurface state={state} error={error} onAction={authAction} />}
            capture={<DeviceCaptureSurface did={did} offline={state === "offline"} error={error}
              resign={state === "unauthenticated" && error === MANIFEST_RESIGN_NOTICE}
              onSignIn={authAction} onRetry={() => void restoreSession()} screen={screen} />}
            connectors={null}
            settings={<DeviceCaptureSettings onBack={onBack} onSignIn={authAction} offline={state === "offline"} />}
            about={null}
          />
        ) : (
          <SignedOutSurface platform={platform} state={state} error={error} onAction={authAction}
            native={nativeSignInFlow.screenShown
              ? <Suspense fallback={null}><NativeSignIn state={state} error={error} onSignIn={(hints) => void signIn(hints)}
                onClose={nativeSignInFlow.onClose} socialProviders={socialProviders} /></Suspense>
              : undefined} />
        )}
      </div>
      <Suspense fallback={null}>
        {shouldMountRecordingOverlay({ voiceNotesInApp, isReady, deviceCapture,
          nativeSignInScreenShown: nativeSignInFlow.screenShown, shareTokenPresent: !!shareToken }) && <RecordingOverlay />}
      </Suspense>
      {platform === "tauri" && (
        <Suspense fallback={null}>
          <DesktopMenuHost menuState={desktopMenuState} onOpenSettings={openSettingsFromMenu}
            onOpenNewChat={openNewChatFromMenu} onOpenHelpInApp={openHelpFromMenu} />
        </Suspense>
      )}
      {/* Face ID / passcode covers the phone app on cold launch and when it re-locks. */}
      <AppLockGate />
      {ReportBugHost && !LOCAL_VALIDATION && (
        <Suspense fallback={null}>
          <ReportBugHost tcw={isReady ? tcw : null} screenId={screen.id} sensitive={isSensitiveScreen(screen, location.pathname, shareToken)} />
        </Suspense>
      )}
      {captureFailClosed && <div role="alert" className="fixed inset-x-4 bottom-[calc(var(--tc-bottom-chrome)+1rem)] z-[60] rounded-xl border bg-card p-4 shadow-lg">
        {signOutReading === "slow" ? SIGN_OUT_CHECK_SLOW : signOutReading ? "Checking voice recordings…" :
          "Recordings are being kept unassigned until TinyCloud One can update this phone."}
        <button type="button" className="ml-3 inline-flex min-h-11 items-center underline fine:min-h-0"
          disabled={signingOut && !signOutReading}
          onClick={() => { if (signOutReading) signOutInspectionRef.current?.abort(); else void signOut(); }}>
          {signOutReading ? "Stay signed in" : "Retry"}
        </button>
      </div>}
      {platform === "android" && voiceNotesInApp && capabilities.micDeniedPresentation && !LOCAL_VALIDATION && (authSettledSignedOut || state === "offline") && (
        <Suspense fallback={null}>
          <MicDeniedRecovery enabled onContinue={nativeSignInFlow.micRecoveryContinue} />
        </Suspense>
      )}
      {storageReadOnly && screen.id !== "settings" && (
        <div data-testid="app-storage-read-only-notice" role="region" aria-label="Storage full" aria-live="polite" className="border-t border-border bg-muted px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] text-sm">
          <strong>Storage full</strong>{" "}
          {STORAGE_READ_ONLY_NOTICE}{" "}
          {billingLinks ? (
            <>
              <button type="button" className="inline-flex min-h-11 items-center font-medium underline underline-offset-2 fine:min-h-0" onClick={() => void openManageStorage()}>
                Manage storage
              </button>
              {canUpgrade && (
                <button type="button" className="ml-3 inline-flex min-h-11 items-center font-medium underline underline-offset-2 fine:min-h-0" onClick={() => void openManageStorage()}>
                  Upgrade
                </button>
              )}
            </>
          ) : NATIVE_PLAN_NOTE}
        </div>
      )}

      {pricingOpen && billingLinks && paywallEnabled && billingConfig && (
        <Suspense fallback={null}>
          <PricingDialog
            open={pricingOpen}
            onOpenChange={setPricingOpen}
            config={billingConfig}
            status={billingStatus}
            onOpenRates={openRates}
          />
        </Suspense>
      )}
      {storageDialogOpen && (
        <Suspense fallback={null}>
          <StorageFullDialog open={storageDialogOpen} onOpenChange={setStorageDialogOpen} paywallEnabled={paywallEnabled} />
        </Suspense>
      )}
      <RoutedFinishSetupLinkHost tcw={tcw} ready={state === "ready"}
        blocked={appDialogOpen({ storageFull: storageDialogOpen, pendingVoiceNoteSignOut: pendingVoiceNoteSignOut !== null, pricing: pricingOpen, rates: ratesOpen })} />
      {pendingVoiceNoteSignOut !== null && !signOutReading && (
        <Suspense fallback={null}>
          <SignOutReviewDialog open testId="pending-voice-note-signout" platform={platform}
            inventory={recordingReviewInventory(pendingVoiceNoteSignOut)}
            error={pendingVoiceNoteSignOut.error}
            online={signOutOnline} sending={signingOut || Boolean(pendingVoiceNoteSignOut.tapGuard)}
            sendStatus={pendingVoiceNoteSignOut.sendStatus ?? null}
            onSendFirst={() => { void signOut({ pendingChoice: "save", inventory: recordingReviewInventory(pendingVoiceNoteSignOut) }); }}
            onRetry={() => { void signOut({ reviewOnly: true, inventory: pendingVoiceNoteSignOut.inventory,
              retryRecordingNotes: pendingVoiceNoteSignOut.notesBlocked }); }}
            onConfirmSignOut={(choice) => {
              void signOut({ inventory: pendingVoiceNoteSignOut.inventory,
                ...(choice === "keep" ? { pendingChoice: "keep" as const }
                  : { approvedRecordingIds: pendingVoiceNoteSignOut.ids }),
              });
            }}
            onCancel={() => { if (canCancelSignOut()) setPendingVoiceNoteSignOut(null); }}
          />
        </Suspense>
      )}
      {activeRecordingSignOutOpen && !signOutReading && (
        <Suspense fallback={null}>
          <ActiveRecordingSignOutDialog
            open={activeRecordingSignOutOpen}
            busy={signingOut}
            checking={signOutReading}
            onOpenRecorder={() => {
              setActiveRecordingSignOutOpen(false);
              recorderSignOutRef.current.openSheet();
            }}
            onDiscardAndSignOut={() => { void signOut({ confirmActiveRecording: true }); }}
            onCancel={() => {
              if (canCancelSignOut()) setActiveRecordingSignOutOpen(false);
            }}
          />
        </Suspense>
      )}
      {ratesMounted && (
        <Suspense fallback={null}>
          <RatesDialog
            open={ratesOpen}
            onOpenChange={setRatesOpen}
            billing={billingRef.current}
          />
        </Suspense>
      )}

      {/* The once-per-session headless webhook-queue drain (Option C's "next
          visit"). Same gate as the authenticated surfaces; renders nothing in
          every state, coordinates with Settings on a shared lane, and never
          unlocks — see useBackgroundDrain.ts. */}
      {!LOCAL_VALIDATION && featureAccess.covered("connectors") && state === "ready" && tcw && secretsAvailable() && (
        <Suspense fallback={null}>
          <BackgroundDrainer
            tcw={tcw}
            sessionStore={sessionStoreRef.current}
            backendUrl={BACKEND_URL}
          />
        </Suspense>
      )}

      {/* TC-515: voice notes left on the phone (recorded offline, or a save that
          failed) are saved once the session is ready, without opening
          Capture. The Voice notes card's own single-flight retry. */}
      {voiceNotesInApp && !LOCAL_VALIDATION && state === "ready" && tcw && captureReadyTcw === tcw && voiceNotePipeline && (
        <Suspense fallback={null}>
          <PendingVoiceNotesSaver
            tcw={tcw}
            pipeline={voiceNotePipeline}
            backendUrl={BACKEND_URL}
            sessionStore={sessionStoreRef.current}
          />
        </Suspense>
      )}

      {/* The once-per-session Google Meet sync — a SEPARATE lane from the
          drainer above (gmeet has no webhook queue). Same ready gate; renders
          nothing, defers silently while the vault is locked, and is a no-op for
          every user while the registry row is coming-soon. */}
      {!LOCAL_VALIDATION && featureAccess.covered("connectors") && state === "ready" && tcw && secretsAvailable() && (
        <Suspense fallback={null}>
          <GmeetSessionSync
            tcw={tcw}
            sessionStore={sessionStoreRef.current}
            backendUrl={BACKEND_URL}
          />
        </Suspense>
      )}

      {/* W6's browser reconcile: with an unlocked vault, copy the meetings the
          backend already holds into the user's OWN space (KV only), then stamp
          them. Renders nothing, queues on the drain's lane so the one space has
          a single writer, and is a no-op for every address outside the dark
          cohort — see BackendReconciler.tsx. */}
      {!LOCAL_VALIDATION && featureAccess.covered("connectors") && state === "ready" && tcw && secretsAvailable() && (
        <Suspense fallback={null}>
          <BackendReconciler
            tcw={tcw}
            sessionStore={sessionStoreRef.current}
            backendUrl={BACKEND_URL}
          />
        </Suspense>
      )}

      {/* TC-761: an upload a reload interrupted picks up at launch, without
          opening the Upload sheet. Same ready gate; renders nothing, and never
          unlocks: an own-key AssemblyAI upload with the vault locked waits as
          "Upload paused" until the user taps Continue — see UploadResumer.tsx. */}
      {!LOCAL_VALIDATION && state === "ready" && tcw && (
        <Suspense fallback={null}>
          <UploadResumer
            tcw={tcw}
            sessionStore={sessionStoreRef.current}
            backendUrl={BACKEND_URL}
          />
        </Suspense>
      )}

      {/* TC-2130: the SDK's floating button is hidden by default; this applies the Settings > TinyCloud choice. Renders nothing. */}
      {state === "ready" && tcw && <TinyCloudButtonSync tcw={tcw} />}
      {!LOCAL_VALIDATION && <WordFixesSync tcw={state === "ready" ? tcw ?? null : null} />}

      {billingNotice && <AppNotice>{billingNotice}</AppNotice>}
    </div>
    <LocalModelOfferPill
      enabled={voiceNotesInApp && !LOCAL_VALIDATION}
      signedOut={!isReady}
      onRecordingPage={screen.id === "capture" && !shareToken && !isShareLinkPath(location.pathname) && !nativeSignInFlow.screenShown}
    />
    </RecorderProvider>
    </FeedCommentDraftScope>
    </HomeFeatureAccessContext.Provider>
  );
}

function ActiveRecordingSignOutBridge({
  onState,
}: {
  onState: (state: { active: boolean; openSheet: () => void; discard: () => void }) => void;
}) {
  const recorder = useOptionalRecorder();
  const active = recorder !== null && recorderActive(recorder) && recorder.outcome === null;
  const openSheet = recorder?.openSheet;
  const discard = recorder?.discard;
  const latest = useRef(onState);
  latest.current = onState;
  useEffect(() => {
    latest.current({
      active,
      openSheet: openSheet ?? (() => {}),
      discard: discard ?? (() => {}),
    });
  }, [active, openSheet, discard]);
  return null;
}
