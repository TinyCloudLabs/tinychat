import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { AgentSetupCard } from "./AgentSetupCard";
import { agentAccessStatusLabel, useAgentAccess } from "./useAgentEnablement";
import { AgentAccessControls } from "./AgentEnablementBanner";
import {
  AudioLinesIcon,
  BookOpenIcon,
  BrainIcon,
  ChevronRightIcon,
  CreditCardIcon,
  DatabaseIcon,
  DownloadIcon,
  HardDriveIcon,
  HelpCircleIcon,
  LayoutGridIcon,
  LockIcon,
  LogOutIcon,
  MicIcon,
  RefreshCwIcon,
  ServerIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  SpellCheckIcon,
  SunIcon,
  UserIcon,
  WrenchIcon,
  type LucideIcon,
} from "lucide-react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { StorageFullMessage } from "./StorageFullDialog";
import { billingLinksAllowed, openManageStorage } from "@/lib/openManageStorage";
import { NATIVE_PLAN_NOTE } from "@/lib/storageStatus";
import { requestDesktopUpdateCheck } from "@/lib/desktopMenu";
import { PlatformContext } from "@/lib/platform";
import { DeleteOpenKeyAccountButton } from "./DeleteOpenKeyAccountButton";
import { EraseAccountButton } from "./EraseAccountButton";
import { DeleteRecordingsStep } from "./DeleteRecordingsStep";
import { useStorageReadOnly } from "@/lib/useStorageReadOnly";
import { useStorageFreePlan } from "@/lib/useStorageFreePlan";
import type { SessionStore } from "@tinyboilerplate/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { Button } from "@/components/ui/button";
import { SettingsBuildFooter } from "@/components/PlaybackDiagnosticsSection";
import { HowItWorksLink } from "@/components/ui/how-it-works-link";
import { InfoTip } from "@/components/ui/info-tip";
import { PrivacyPolicyLink } from "@/components/ui/privacy-policy-link";
import { SectionCard } from "@/components/ui/section-card";
import { MemoryPanel } from "@/components/MemoryPanel";
import { AppearanceControl } from "./AppearanceControl";
import { ImportDialog } from "./ImportDialog";
import { stateLabel, type AppState } from "../lib/appState";
import { formatCredits, type BillingStatus } from "../lib/billingApi";
import { useBackendAttestation } from "../lib/useBackendAttestation";
import { BackendAttestationDetails } from "./BackendAttestationDetails";
import { useConversationCanvasFeature } from "./useExperimentalFeatures";
import { TranscriptionSettings } from "./TranscriptionSettings";
import { VoiceNotesTranscriberSettings } from "./VoiceNotesTranscriberSettings";
import { AutomaticSummariesSettings } from "./AutomaticSummariesSettings";
import { SuggestSpeakerNamesSettings } from "./SuggestSpeakerNamesSettings";
import { speakerNameSuggestionsEnabled } from "../lib/speakerNaming/namingFeature";
import { WordFixesSettings } from "./WordFixesSettings";
import { DebugLogRow } from "./DebugLogRow";
import { AudioCacheSettings } from "@/capture/AudioCacheSettings";
import { ReplicationSettings } from "../lib/replication/ReplicationSettings";
import { nativeVoiceNotesAvailable } from "../lib/voiceNotes/nativeVoiceNotes";
import { signOutSaveStatus, useSignOutOnline, type SignOutSaveStatus, type SignOutUnsentInventory } from "@/lib/signOutInventorySummary";
import { SignOutConfirmDialog, type SignOutChoice } from "./SignOutConfirmDialog";
import { SIGN_OUT_WORDS } from "./shortWindowCopy";
import { readUntilCancelled } from "@/lib/abortTimeout";
import { appPlatform } from "../lib/platform";
import { useSizeClass } from "../lib/sizeClass";
import { PageHeader } from "../shell/PageHeader";
import { ONE_NAV_ENABLED } from "../shell/navPins";
import { PATHS, settingsSectionPath } from "../shell/routes";
import { FirstScreenControl } from "../home/FirstScreenControl";
import { ChatViewSetting } from "../bots/ChatViewControl";
import { TinyCloudSettings } from "./TinyCloudSettings";
import { RegistrySection } from "./RegistrySection";
import type { RegistryChangeClientLike } from "@/lib/registryEditor/adapter";
import { AppLockSettings } from "./AppLockSettings";
import { LegacyDataLinks } from "./LegacyDataLinks";
import { CardMdSettings } from "@/feed/CardMdSettings";
import { adaptiveFeedEnabled, FeedPolicySettings } from "@/feed/adaptive";
import { ReportBugSettings } from "./ReportBugSettings";
import { useAppLock } from "@/lib/appLock";
import { readDefaultUploadEngine } from "@/lib/audioUpload";
import { TRANSCRIBER_NAME } from "@/capture/recorder/final/finalCopy";
import { useWordFixes } from "@/lib/wordFixes/wordFixesStore";
import { readMemoryCache } from "@/lib/threadStore";

/** An InfoTip beside a card title: a 44 px target on touch that doesn't push the title row taller. */
const TITLE_TIP = "-my-3 -ml-2 fine:-my-1 fine:-ml-1";

export type SettingsSection =
  | "app-lock"
  | "plan"
  | "recording"
  | "summaries"
  | "word-fixes"
  | "agents"
  | "memory"
  | "feed"
  | "privacy"
  | "account"
  | "advanced";

const VALID_SECTIONS: ReadonlySet<string> = new Set<SettingsSection>([
  "app-lock",
  "plan",
  "recording",
  "summaries",
  "word-fixes",
  "agents",
  "memory",
  "feed",
  "privacy",
  "account",
  "advanced",
]);

const HASH_SECTION: Readonly<Record<string, SettingsSection>> = {
  "#agent-access": "agents",
  "#registry": "privacy",
  "#audio-storage": "privacy",
  "#import-data": "privacy",
};

const SUBSCREEN_TITLE: Readonly<Record<SettingsSection, string>> = {
  "app-lock": "App lock",
  plan: "Plan & Credits",
  recording: "Transcription & Audio",
  summaries: "Summaries & Speaker Names",
  "word-fixes": "Word Fixes",
  agents: "Agent Access & Setup",
  memory: "Assistant Memory",
  feed: "Feed Preferences",
  privacy: "Privacy & Data",
  account: "Account & Deletion",
  advanced: "Advanced & Developer",
};

const COLUMN_CLASS = "mx-auto w-full max-w-2xl px-4 sm:px-6";
const CONTENT_CLASS =
  "mx-auto w-full max-w-2xl px-4 pb-[calc(max(1.5rem,env(safe-area-inset-bottom))+var(--tc-prompt-clearance,0px))] pt-2 [html[data-pill]_&]:pb-[calc(var(--tc-bottom-chrome)+1.5rem)] sm:px-6";

/** Resolves the active Settings sub-screen from the pathname and deep-link hash; null means the Settings root. */
export function resolveSettingsSection(pathname: string, hash: string): SettingsSection | null {
  const path = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  if (path.startsWith(`${PATHS.settings}/`)) {
    const raw = path.slice(PATHS.settings.length + 1).split("/")[0] ?? "";
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      decoded = raw;
    }
    if (VALID_SECTIONS.has(decoded)) return decoded as SettingsSection;
  }
  const fromHash = HASH_SECTION[hash];
  if (fromHash) return fromHash;
  return null;
}

interface SettingsPageProps {
  address: string | null;
  did: string | null;
  spaceId: string | null;
  state: AppState;
  error: string | null;
  onSignOut: (options?: {
    approvedRecordingIds?: readonly string[];
    pendingChoice?: "keep";
    inventory?: SignOutUnsentInventory | null;
    inspection?: { controller: AbortController; onDone: () => void };
  }) => void;
  recordingRead?: "checking" | "slow" | null;
  onCancelRecordingRead?: () => void;
  finishSignOutWork?: React.RefObject<(() => void | Promise<void>) | null>;
  isRecordingActive?: () => boolean;
  signingOut: boolean;
  paywallEnabled: boolean;
  /** The server runs the account erase (`GET /api/billing/config`). Off or unknown keeps the earlier delete flow. */
  accountEraseEnabled?: boolean;
  onBack: () => void;
  tcw: TinyCloudWeb;
  memoryRef: React.MutableRefObject<string | null>;
  onMemoryUpdated: (doc: string | null) => void;
  onImported: () => void;
  billingStatus: BillingStatus | null;
  billingTierName: string | null;
  onManagePlan: () => void;
  onOpenRates: () => void;
  backendUrl: string;
  sessionStore: SessionStore;
  openkey?: RegistryChangeClientLike | null;
  openkeyHost?: string;
}

export function SettingsPage({
  address,
  did,
  spaceId,
  state,
  error,
  onSignOut,
  recordingRead,
  onCancelRecordingRead,
  finishSignOutWork,
  isRecordingActive,
  signingOut,
  paywallEnabled,
  accountEraseEnabled = false,
  onBack,
  tcw,
  memoryRef,
  onMemoryUpdated,
  onImported,
  billingStatus,
  billingTierName,
  onManagePlan,
  onOpenRates,
  backendUrl,
  sessionStore,
  openkey,
  openkeyHost,
}: SettingsPageProps) {
  const { pathname, hash, state: locationState } = useLocation();
  const navigate = useNavigate();
  const scrollRef = useRef<HTMLDivElement>(null);
  const previousSectionRef = useRef<SettingsSection | null | undefined>(undefined);
  const activeSection = resolveSettingsSection(pathname, hash);
  const fromSettingsRoot =
    typeof locationState === "object" &&
    locationState !== null &&
    (locationState as { fromSettingsRoot?: boolean }).fromSettingsRoot === true;
  const backToSettingsRoot = () => {
    if (fromSettingsRoot) navigate(-1);
    else navigate(PATHS.settings, { replace: true });
  };

  const agentAccess = useAgentAccess();
  const appLockState = useAppLock();
  const wordFixes = useWordFixes();
  const compact = useSizeClass().size === "compact";
  const usage = billingStatus?.usage;
  const hasLimit = !!usage && usage.limit > 0;
  const pct = hasLimit
    ? Math.min(100, Math.round((usage.used / usage.limit) * 100))
    : 0;
  const near = pct >= 90;
  const storageFull = useStorageReadOnly();
  const canUpgrade = useStorageFreePlan() && paywallEnabled;
  // The iOS and Android apps show usage only: no Manage storage, Upgrade or Manage plan (App Store 3.1.1, Play Payments).
  const platform = useContext(PlatformContext);
  const billingLinks = billingLinksAllowed(platform);
  const resetsLabel = usage?.resetsAt ? formatResetsAt(usage.resetsAt) : null;
  const showVoiceNotes = nativeVoiceNotesAvailable() || appPlatform() === "web" || appPlatform() === "tauri";

  // Deep-link hash redirect: `/chat/settings#agent-access` -> `/chat/settings/agents#agent-access`,
  // `/chat/settings#registry` -> `/chat/settings/privacy#registry`. Rendering already picks the
  // right sub-screen synchronously; replacing the URL keeps Back/Android hardware back consistent.
  useEffect(() => {
    const trimmed = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
    const hashTarget = HASH_SECTION[hash];
    if (trimmed === PATHS.settings && hashTarget) {
      navigate(`${settingsSectionPath(hashTarget)}${hash}`, { replace: true });
    }
  }, [pathname, hash, navigate]);

  // Focus & scroll management: deep-link hashes scroll to and focus their section heading;
  // regular sub-screen transitions reset scroll to top and focus the page title.
  useEffect(() => {
    const previous = previousSectionRef.current;
    previousSectionRef.current = activeSection;

    if (hash && HASH_SECTION[hash]) {
      const card = document.getElementById(hash.slice(1));
      const heading = card?.querySelector("h2");
      if (card && heading) {
        const scroller = scrollRef.current;
        const header = scroller?.querySelector<HTMLElement>(":scope > header");
        const cardRect = card.getBoundingClientRect();
        const headingRect = heading.getBoundingClientRect();
        const headerBottom = header?.getBoundingClientRect().bottom ?? 0;
        const clearOfHeader = headingRect.top >= headerBottom + 8;
        const inViewport = cardRect.top >= headerBottom && cardRect.bottom <= window.innerHeight;
        if (!clearOfHeader || !inViewport) {
          if (scroller && header) {
            const nextTop = Math.max(0, scroller.scrollTop + (cardRect.top - headerBottom - 16));
            scroller.scrollTo({ top: nextTop });
          } else {
            card.scrollIntoView({ block: "start" });
          }
        }
        heading.focus({ preventScroll: true });
        return;
      }
    }

    if (previous !== undefined && previous !== activeSection) {
      scrollRef.current?.scrollTo({ top: 0 });
      const titleHeading = scrollRef.current?.querySelector<HTMLElement>("h1");
      titleHeading?.focus({ preventScroll: true });
    }
  }, [activeSection, hash]);

  const statusTone =
    state === "ready"
      ? "bg-green-500"
      : state === "recoverableError"
        ? "bg-destructive"
        : "bg-muted-foreground";

  const agentConnected = agentAccess.capability === "enabled";
  const agentDotTone = agentConnected
    ? "bg-green-500"
    : agentAccess.capability === "unavailable" && agentAccess.probeFailed
      ? "bg-destructive"
      : "bg-muted-foreground";
  const agentStatusText = agentAccessStatusLabel(agentAccess);

  const defaultUploadEngine = readDefaultUploadEngine();
  const transcriptionSummary = TRANSCRIBER_NAME[defaultUploadEngine];
  const wordFixesSummary =
    wordFixes.length === 0 ? "None" : wordFixes.length === 1 ? "1 rule" : `${wordFixes.length} rules`;
  const cachedMemory = memoryRef.current ?? readMemoryCache(tcw);
  const memorySummary =
    cachedMemory && cachedMemory.trim().length > 0
      ? `${cachedMemory.length.toLocaleString()} chars`
      : "Empty";
  const appLockEnabled = appLockState.device?.deviceSecure === true && appLockState.prefs.enabled === true;

  const [signOutConfirmOpen, setSignOutConfirmOpen] = useState(false);
  const [signOutInventory, setSignOutInventory] = useState<SignOutUnsentInventory | null>(null);
  const [signOutChecking, setSignOutChecking] = useState(false);
  const [signOutCheckSlow, setSignOutCheckSlow] = useState(false);
  const signOutCheck = useRef<AbortController | null>(null);
  const [signOutSending, setSignOutSending] = useState(false);
  const [signOutSendStatus, setSignOutSendStatus] = useState<SignOutSaveStatus | null>(null);
  const signOutSaveGuard = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const isOnline = useSignOutOnline(signOutConfirmOpen);

  useEffect(() => {
    setSignOutConfirmOpen(false);
    setSignOutInventory(null);
    setSignOutChecking(false);
    setSignOutSending(false);
    return () => {
      signOutCheck.current?.abort();
      signOutCheck.current = null;
      clearTimeout(signOutSaveGuard.current);
      signOutSaveGuard.current = undefined;
      if (finishSignOutWork) finishSignOutWork.current = null;
    };
  }, [tcw, did, spaceId, finishSignOutWork]);

  useEffect(() => {
    if (!signOutChecking) return;
    const timer = setTimeout(() => setSignOutCheckSlow(true), 5_000);
    return () => clearTimeout(timer);
  }, [signOutChecking]);

  const startSignOutCheck = () => {
    const check = new AbortController();
    signOutCheck.current = check;
    if (finishSignOutWork) finishSignOutWork.current = () => check.abort();
    setSignOutCheckSlow(false);
    setSignOutChecking(true);
    return check;
  };

  const finishSignOutCheck = (check: AbortController) => {
    if (signOutCheck.current !== check) return false;
    signOutCheck.current = null;
    if (finishSignOutWork) finishSignOutWork.current = null;
    setSignOutChecking(false);
    return true;
  };

  const readSignOutInventory = async (check: AbortController) => {
    const { signal } = check;
    const next = await readUntilCancelled(signal, async () => {
      // Keep the inventory code off the Settings entry path.
      const { collectSignOutUnsentInventory } = await import("@/lib/signOutUnsentInventory");
      if (signal.aborted) throw signal.reason;
      return collectSignOutUnsentInventory({ spaceId, did, signal, platform });
    }).catch(() => null);
    if (signal.aborted || signOutCheck.current !== check) return undefined;
    setSignOutInventory(next);
    return next;
  };

  const refreshSignOutInventory = async () => {
    if (signOutCheck.current || signOutSending) return;
    const check = startSignOutCheck();
    try {
      await readSignOutInventory(check);
    } finally {
      finishSignOutCheck(check);
    }
  };

  const handleRequestSignOut = () => {
    if (isRecordingActive?.()) {
      onSignOut();
      return;
    }
    setSignOutSendStatus(null);
    setSignOutInventory(null);
    setSignOutConfirmOpen(true);
    void refreshSignOutInventory();
  };

  const keepsRecordings = platform === "web" || platform === "tauri";
  const handleSendFirst = async () => {
    if (!signOutInventory || signOutCheck.current || signOutSending || !isOnline) return;
    const check = startSignOutCheck();
    const { signal } = check;
    const ownsCheck = () => signOutCheck.current === check;
    setSignOutSending(true);
    setSignOutSendStatus(null);
    let guarded = false;
    try {
      const { drainSendableWorkForSignOut } = await import("@/lib/signOutUnsentInventory");
      if (signal.aborted) return;
      const write = drainSendableWorkForSignOut({
        tcw, did, spaceId, inventory: signOutInventory, signal, keepRecordings: keepsRecordings,
        onSending: () => {
          if (finishSignOutWork) finishSignOutWork.current =
            () => write.catch(() => {}).then(() => check.abort());
          setSignOutChecking(false);
        },
      });
      const { hadError } = await write.catch(() => ({ hadError: true }));
      if (signal.aborted || !ownsCheck()) return;
      // The write has settled. A terminal handoff can now cancel the recheck.
      if (finishSignOutWork) finishSignOutWork.current = () => check.abort();
      const updated = await readSignOutInventory(check);
      if (updated === undefined) return;
      setSignOutSendStatus(signOutSaveStatus(signOutInventory, updated, keepsRecordings, hadError));
      // A follow-up action must come from a fresh tap, not a double tap on Save first.
      guarded = true;
      signOutSaveGuard.current = setTimeout(() => {
        signOutSaveGuard.current = undefined;
        setSignOutSending(false);
      }, 500);
    } catch {
      if (!signal.aborted && ownsCheck()) setSignOutSendStatus("failed");
    } finally {
      if (finishSignOutCheck(check) && !guarded) setSignOutSending(false);
    }
  };

  const handleConfirmSignOut = (choice: SignOutChoice) => {
    if (signOutCheck.current || signOutChecking || signOutSending) return;
    const check = startSignOutCheck();
    onSignOut({
      inventory: signOutInventory,
      ...(choice === "keep" ? { pendingChoice: "keep" as const } : {}),
      ...(!signOutInventory?.indeterminate && signOutInventory?.voiceRecordingIds &&
        (choice === "delete-recordings" || (!keepsRecordings && choice === "sign-out"))
        ? { approvedRecordingIds: signOutInventory.voiceRecordingIds } : {}),
      inspection: {
        controller: check,
        onDone: () => { if (finishSignOutCheck(check)) setSignOutConfirmOpen(false); },
      },
    });
  };

  const cancelSignOut = () => {
    if (signOutSending) return;
    const check = signOutCheck.current;
    if (check) {
      check.abort();
      finishSignOutCheck(check);
    } else if (recordingRead) {
      onCancelRecordingRead?.();
    }
    setSignOutConfirmOpen(false);
  };
  const checkingInRow = !signOutSending && (signOutChecking || Boolean(recordingRead));
  const accountStatus = checkingInRow
    ? signOutCheckSlow || recordingRead === "slow" ? SIGN_OUT_WORDS.slow : SIGN_OUT_WORDS.check
    : stateLabel(state);
  const accountAction = (
    <Button variant="outline" size="sm" onClick={checkingInRow ? cancelSignOut : handleRequestSignOut}
      disabled={signOutSending || (signingOut && !checkingInRow)} className="min-w-[7rem] gap-1.5">
      <LogOutIcon aria-hidden className="size-4" />
      {checkingInRow ? SIGN_OUT_WORDS.cancel : signingOut ? SIGN_OUT_WORDS.signingOut : SIGN_OUT_WORDS.signOut}
    </Button>
  );

  const signOutConfirmModal = signOutConfirmOpen && (!signOutChecking || signOutSending) ? (
    <SignOutConfirmDialog open inventory={signOutInventory} platform={platform} online={isOnline}
      sending={signOutSending} sendStatus={signOutSendStatus} onSendFirst={() => void handleSendFirst()}
      onRetry={() => void refreshSignOutInventory()} onConfirmSignOut={handleConfirmSignOut} onCancel={cancelSignOut} />
  ) : null;

  if (activeSection !== null) {
    return (
      <div ref={scrollRef} className="relative h-full overflow-y-auto" data-scroll-root data-bottom-chrome="self">
        <PageHeader
          title={SUBSCREEN_TITLE[activeSection]}
          back={backToSettingsRoot}
          className={COLUMN_CLASS}
        />
        <div className={CONTENT_CLASS}>
          <div className="flex flex-col gap-4">
            {activeSection === "app-lock" && <AppLockSettings />}

            {activeSection === "plan" && (
              <SectionCard icon={CreditCardIcon} title="Plan & Usage">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                  <span className="text-xs text-muted-foreground">Current plan</span>
                  <span className="text-sm font-medium">{billingTierName ?? "—"}</span>
                </div>
                {hasLimit && (
                  <div className="mt-3">
                    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-xs">
                      <span className="text-muted-foreground">Usage</span>
                      <span className="tabular-nums">
                        {usage.used.toLocaleString()} / {formatCredits(usage.limit)}
                      </span>
                    </div>
                    <span
                      className="mt-1.5 block h-1.5 w-full overflow-hidden rounded-full bg-muted"
                      aria-hidden
                    >
                      <span
                        className={`block h-full rounded-full ${near ? "bg-destructive" : "bg-primary"}`}
                        style={{ width: `${pct}%` }}
                      />
                    </span>
                    {resetsLabel && (
                      <p className="mt-1.5 text-xs text-muted-foreground">Resets {resetsLabel}</p>
                    )}
                  </div>
                )}
                {!billingLinks && (
                  <p className="mt-3 text-xs text-muted-foreground">{NATIVE_PLAN_NOTE}</p>
                )}
                <div className="mt-4 flex flex-wrap items-center gap-2">
                  {billingLinks && (
                    <Button
                      variant="default"
                      size="sm"
                      onClick={onManagePlan}
                      aria-haspopup="dialog"
                    >
                      Manage plan
                    </Button>
                  )}
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={onOpenRates}
                    aria-haspopup="dialog"
                  >
                    How credits work
                  </Button>
                </div>
              </SectionCard>
            )}

            {activeSection === "recording" && (
              <>
                <TranscriptionSettings tcw={tcw} />
                {showVoiceNotes && (
                  <SectionCard icon={MicIcon} title="Voice notes">
                    <VoiceNotesTranscriberSettings />
                  </SectionCard>
                )}
              </>
            )}

            {activeSection === "summaries" && (
              <>
                <SectionCard icon={BookOpenIcon} title="Meeting summaries">
                  <AutomaticSummariesSettings tcw={tcw} />
                </SectionCard>
                {showVoiceNotes && speakerNameSuggestionsEnabled() && (
                  <SectionCard icon={MicIcon} title="Speaker names">
                    <SuggestSpeakerNamesSettings tcw={tcw} openkeyHost={openkeyHost} />
                  </SectionCard>
                )}
              </>
            )}

            {activeSection === "word-fixes" && <WordFixesSettings tcw={tcw} />}

            {activeSection === "agents" && (
              <>
                <SectionCard
                  id="agent-access"
                  icon={ShieldCheckIcon}
                  title="Agent access"
                  aside={
                    <InfoTip label="About agent access" className={TITLE_TIP}>
                      Lets the agent read your meeting transcripts and remember things between chats. Public web search works without it.
                    </InfoTip>
                  }
                >
                  <AgentAccessControls {...agentAccess} />
                </SectionCard>
                <AgentSetupCard />
              </>
            )}

            {activeSection === "memory" && (
              <SectionCard icon={BrainIcon} title="Memory">
                <MemoryPanel
                  variant="inline"
                  tcw={tcw}
                  memoryRef={memoryRef}
                  onMemoryUpdated={onMemoryUpdated}
                />
              </SectionCard>
            )}

            {activeSection === "feed" && adaptiveFeedEnabled() && <FeedPolicySettings tcw={tcw} />}

            {activeSection === "privacy" && (
              <>
                <SectionCard id="audio-storage" icon={HardDriveIcon} title="Audio storage">
                  <AudioCacheSettings />
                </SectionCard>
                <RegistrySection did={did} openkey={openkey} openkeyHost={openkeyHost} />
                <SectionCard id="import-data" icon={DatabaseIcon} title="Data">
                  <p className="text-xs text-muted-foreground">
                    Bring your Claude conversation history into this space.
                  </p>
                  <div className="mt-3">
                    <ImportDialog tcw={tcw} onImported={onImported} />
                  </div>
                  <LegacyDataLinks />
                </SectionCard>
              </>
            )}

            {activeSection === "account" && (
              <SectionCard icon={UserIcon} title="Account">
                <div className="flex items-center gap-2 text-xs">
                  <span
                    role="img"
                    aria-hidden
                    className={`size-1.5 rounded-full ${statusTone}`}
                  />
                  <span role="status" className="text-muted-foreground">{accountStatus}</span>
                </div>
                <details className="group mt-3">
                  <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-md text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                    <ChevronRightIcon aria-hidden className="size-4 text-muted-foreground transition-transform group-open:rotate-90 motion-reduce:transition-none" />
                    Account identifiers
                  </summary>
                  <div className="flex flex-col gap-2 pb-2 pl-6 text-xs">
                    <AccountRow label="Address" value={address ?? "none"} />
                    <AccountRow label="DID" value={did ?? "none"} />
                    <AccountRow label="Space" value={spaceId ?? "none"} />
                  </div>
                </details>
                {error && <p className="mt-2 text-xs text-destructive">{error}</p>}
                <div className="mt-4">
                  {accountAction}
                </div>
                {/* App Store 5.1.1(v): the account lives on OpenKey, so deletion opens OpenKey's own
                    deletion page, which asks for a fresh passkey or email code. Desktop has no
                    fixed-URL opener for it yet, so the row is phone and web only. */}
                {appPlatform() !== "tauri" && (
                  <div className="mt-4 border-t border-border pt-4">
                    <div className="mb-4">
                      <DeleteRecordingsStep backendUrl={backendUrl} sessionStore={sessionStore} />
                    </div>
                    {accountEraseEnabled ? (
                      <EraseAccountButton backendUrl={backendUrl} sessionStore={sessionStore} tcw={tcw} />
                    ) : (
                      <>
                        <DeleteOpenKeyAccountButton backendUrl={backendUrl} sessionStore={sessionStore} tcw={tcw} />
                        <p className="mt-2 text-xs text-muted-foreground">
                          Permanently deletes your OpenKey account and destroys its keys. You'll confirm on openkey.so.
                        </p>
                      </>
                    )}
                  </div>
                )}
                <div className="mt-4 border-t border-border pt-3 fine:pt-4">
                  <PrivacyPolicyLink />
                  <ReportBugSettings />
                </div>
              </SectionCard>
            )}

            {activeSection === "advanced" && (
              <AdvancedSettingsContent
                did={did}
                tcw={tcw}
                billingStatus={billingStatus}
                backendUrl={backendUrl}
                sessionStore={sessionStore}
              />
            )}
          </div>
        </div>
        {signOutConfirmModal}
      </div>
    );
  }

  return (
    // `relative`: the containing block for sr-only/absolute descendants, so they
    // scroll and clip with this pane instead of stretching the document (see
    // ConnectorsPage).
    <div ref={scrollRef} className="relative h-full overflow-y-auto" data-scroll-root data-bottom-chrome="self">
      {/* Pushed over the app on a phone (Back, no tab bar); a pane beside the
          navigation on wider screens, so no Back there. One Apps: You's tab on
          a phone (the pill shows), so no Back either. */}
      <PageHeader title="Settings" back={compact && !ONE_NAV_ENABLED ? onBack : undefined} className={COLUMN_CLASS} />
      <div className={CONTENT_CLASS}>
        {storageFull && (
          <div role="region" aria-label="Storage full" className="mb-5 rounded-xl border border-border bg-muted p-4 text-sm">
            <p>
              <strong>Storage full</strong> <StorageFullMessage detail />
            </p>
            {billingLinks ? (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <Button type="button" variant="outline" size="sm" onClick={() => void openManageStorage()}>
                  Manage storage
                </Button>
                {canUpgrade && (
                  <Button type="button" variant="outline" size="sm" onClick={() => void openManageStorage()}>
                    Upgrade
                  </Button>
                )}
              </div>
            ) : (
              <p className="mt-3 text-muted-foreground">{NATIVE_PLAN_NOTE}</p>
            )}
          </div>
        )}

        <div className="flex flex-col gap-6">
          {/* Compact Account & Plan header card */}
          <section
            aria-label="Account and plan"
            data-testid="settings-account-card"
            className="rounded-xl border border-border bg-card p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2.5">
                <span
                  role="img"
                  aria-hidden
                  className={`size-2 shrink-0 rounded-full ${statusTone}`}
                />
                <div className="min-w-0">
                  <p className="text-sm font-semibold tracking-tight text-foreground">Account</p>
                  <p role="status" className="text-xs text-muted-foreground">{accountStatus}</p>
                </div>
              </div>
              {accountAction}
            </div>
            {error && <p className="mt-2.5 text-xs text-destructive">{error}</p>}
            {paywallEnabled && (
              <div className="mt-3 border-t border-border pt-3">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                  <span className="text-xs text-muted-foreground">Current plan</span>
                  <span className="text-sm font-medium">{billingTierName ?? "—"}</span>
                </div>
                {hasLimit && (
                  <div className="mt-2.5">
                    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-xs">
                      <span className="text-muted-foreground">Usage</span>
                      <span className="tabular-nums">
                        {usage.used.toLocaleString()} / {formatCredits(usage.limit)}
                      </span>
                    </div>
                    <span
                      className="mt-1.5 block h-1.5 w-full overflow-hidden rounded-full bg-muted"
                      aria-hidden
                    >
                      <span
                        className={`block h-full rounded-full ${near ? "bg-destructive" : "bg-primary"}`}
                        style={{ width: `${pct}%` }}
                      />
                    </span>
                    {resetsLabel && (
                      <p className="mt-1.5 text-xs text-muted-foreground">Resets {resetsLabel}</p>
                    )}
                  </div>
                )}
                {!billingLinks && (
                  <p className="mt-2.5 text-xs text-muted-foreground">{NATIVE_PLAN_NOTE}</p>
                )}
              </div>
            )}
          </section>

          {/* Group 1 — Preferences */}
          <SettingsGroup title="Preferences" testId="settings-group-preferences">
            <div className="px-4 py-3.5" data-testid="settings-appearance">
              <div className="mb-2.5 flex items-center gap-2.5">
                <SunIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                <span className="text-sm font-medium text-foreground">Appearance</span>
              </div>
              <AppearanceControl />
            </div>
            {appLockState.supported && (
              <SettingsLinkRow
                to={settingsSectionPath("app-lock")}
                icon={LockIcon}
                label="App Lock"
                summary={appLockEnabled ? "On" : "Off"}
              />
            )}
            {paywallEnabled && billingLinks && (
              <SettingsButtonRow
                icon={CreditCardIcon}
                label="Manage plan"
                onClick={onManagePlan}
                ariaHasPopup="dialog"
              />
            )}
            {paywallEnabled && (
              <SettingsButtonRow
                icon={HelpCircleIcon}
                label="How credits work"
                onClick={onOpenRates}
                ariaHasPopup="dialog"
              />
            )}
          </SettingsGroup>

          {/* Group 2 — Recording & Meetings */}
          <SettingsGroup title="Recording & Meetings" testId="settings-group-recording">
            <SettingsLinkRow
              to={settingsSectionPath("recording")}
              icon={AudioLinesIcon}
              label="Transcription & Audio"
              summary={transcriptionSummary}
            />
            <SettingsLinkRow
              to={settingsSectionPath("summaries")}
              icon={SparklesIcon}
              label="Summaries & Speaker Names"
            />
            <SettingsLinkRow
              to={settingsSectionPath("word-fixes")}
              icon={SpellCheckIcon}
              label="Word Fixes"
              summary={wordFixesSummary}
            />
          </SettingsGroup>

          {/* Group 3 — Agents & Feed */}
          <SettingsGroup title="Agents & Feed" testId="settings-group-agents">
            <SettingsLinkRow
              to={settingsSectionPath("agents")}
              icon={ShieldCheckIcon}
              label="Agent Access & Setup"
              summary={
                <span className="inline-flex items-center gap-1.5">
                  <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${agentDotTone}`} />
                  <span>{agentStatusText}</span>
                </span>
              }
            />
            <SettingsLinkRow
              to={settingsSectionPath("memory")}
              icon={BrainIcon}
              label="Assistant Memory"
              summary={memorySummary}
            />
            {adaptiveFeedEnabled() && (
              <SettingsLinkRow
                to={settingsSectionPath("feed")}
                icon={SlidersHorizontalIcon}
                label="Feed Preferences"
              />
            )}
          </SettingsGroup>

          {/* Group 4 — Privacy & Data */}
          <SettingsGroup title="Privacy & Data" testId="settings-group-privacy">
            <SettingsLinkRow
              to={`${settingsSectionPath("privacy")}#audio-storage`}
              icon={HardDriveIcon}
              label="Storage & Audio Cache"
            />
            <SettingsLinkRow
              to={`${settingsSectionPath("privacy")}#registry`}
              icon={ServerIcon}
              label="Where Your Data Lives"
            />
            <SettingsLinkRow
              to={`${settingsSectionPath("privacy")}#import-data`}
              icon={DownloadIcon}
              label="Import History & Legacy Data"
            />
            <SettingsLinkRow
              to={settingsSectionPath("account")}
              icon={UserIcon}
              label="Account, Privacy & Deletion"
            />
            <SettingsLinkRow
              to={PATHS.about}
              icon={BookOpenIcon}
              label="How TinyCloud One Works"
            />
          </SettingsGroup>

          {/* Collapsed row — Advanced & Developer */}
          <div className="divide-y divide-border rounded-xl border border-border bg-card" data-testid="settings-advanced-link">
            {platform === "tauri" && (
              <SettingsButtonRow
                label="Check for Updates"
                icon={RefreshCwIcon}
                summary="Mac app"
                ariaHasPopup="dialog"
                onClick={requestDesktopUpdateCheck}
              />
            )}
            <SettingsLinkRow
              to={settingsSectionPath("advanced")}
              icon={WrenchIcon}
              label="Advanced & Developer"
            />
          </div>
        </div>
      </div>
      {signOutConfirmModal}
    </div>
  );
}

function SettingsGroup(props: { title: string; testId?: string; children: ReactNode }) {
  const headingId = props.testId ? `${props.testId}-heading` : undefined;
  return (
    <section aria-labelledby={headingId} data-testid={props.testId}>
      <h2
        id={headingId}
        className="px-1 pb-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground"
      >
        {props.title}
      </h2>
      <div className="divide-y divide-border rounded-xl border border-border bg-card">
        {props.children}
      </div>
    </section>
  );
}

const ROW_BASE =
  "tap-transparent flex min-h-11 w-full items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-surface-2/70 active:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring first:rounded-t-xl last:rounded-b-xl motion-reduce:transition-none fine:min-h-10";

function SettingsRowInner(props: { icon: LucideIcon; label: string; summary?: ReactNode }) {
  const Icon = props.icon;
  return (
    <>
      <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span className="flex min-w-0 flex-1 flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <span className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">{props.label}</span>
        {props.summary !== undefined && (
          <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{props.summary}</span>
        )}
      </span>
      <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
    </>
  );
}

function SettingsLinkRow(props: { to: string; icon: LucideIcon; label: string; summary?: ReactNode; fromSettingsRoot?: boolean }) {
  const isSettingsSubroute = props.fromSettingsRoot ?? props.to.startsWith(`${PATHS.settings}/`);
  return (
    <Link to={props.to} state={isSettingsSubroute ? { fromSettingsRoot: true } : undefined} className={ROW_BASE}>
      <SettingsRowInner icon={props.icon} label={props.label} summary={props.summary} />
    </Link>
  );
}

function SettingsButtonRow(props: {
  icon: LucideIcon;
  label: string;
  summary?: ReactNode;
  onClick: () => void;
  ariaHasPopup?: "dialog";
}) {
  return (
    <button type="button" onClick={props.onClick} aria-haspopup={props.ariaHasPopup} className={ROW_BASE}>
      <SettingsRowInner icon={props.icon} label={props.label} summary={props.summary} />
    </button>
  );
}

function AdvancedSettingsContent({
  did,
  tcw,
  billingStatus,
  backendUrl,
  sessionStore,
}: {
  did: string | null;
  tcw: TinyCloudWeb;
  billingStatus: BillingStatus | null;
  backendUrl: string;
  sessionStore: SessionStore;
}) {
  const conversationCanvas = useConversationCanvasFeature(tcw, billingStatus);
  return (
    <>
      <SectionCard icon={ShieldCheckIcon} title="Infrastructure">
        <BackendAttestationPanel backendUrl={backendUrl} sessionStore={sessionStore} />
      </SectionCard>
      <CardMdSettings tcw={tcw} />
      <ReplicationSettings tcw={tcw} />
      <SectionCard icon={LayoutGridIcon} title="Start screen">
        <FirstScreenControl tcw={tcw} did={did} />
      </SectionCard>
      <ChatViewSetting account={did} />
      <TinyCloudSettings tcw={tcw} />
      {conversationCanvas.eligible && (
        <SectionCard icon={DatabaseIcon} title="Experimental Features">
          <div data-testid="canvas-setting-row" className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 flex-1 items-center">
              <p className="text-sm font-medium">Conversation Canvas</p>
              <InfoTip label="About Conversation Canvas" className="-my-3 fine:-my-1">
                Explore branches and pin immutable Markdown context in a visual chat.
              </InfoTip>
            </div>
            {/* A 44 px target on touch around the 44x24 track. */}
            <button
              type="button"
              role="switch"
              aria-checked={conversationCanvas.enabled}
              aria-label="Enable Conversation Canvas"
              disabled={conversationCanvas.loading}
              onClick={() => void conversationCanvas.setEnabled(!conversationCanvas.enabled)}
              className="-my-2.5 flex h-11 w-12 shrink-0 items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 fine:my-0 fine:h-6 fine:w-11"
            >
              <span aria-hidden className={`relative h-6 w-11 shrink-0 rounded-full transition-colors motion-reduce:transition-none ${conversationCanvas.enabled ? "bg-primary" : "bg-muted"}`}>
                <span className={`absolute top-1 size-4 rounded-full bg-background transition-transform motion-reduce:transition-none ${conversationCanvas.enabled ? "left-6" : "left-1"}`} />
              </span>
            </button>
          </div>
          {conversationCanvas.error && <p role="alert" className="mt-2 text-xs text-destructive">{conversationCanvas.error}</p>}
        </SectionCard>
      )}
      <DebugLogRow />
      {/* The build line and 7-tap playback diagnostics (TC-840, TC-2857). */}
      <SettingsBuildFooter />
    </>
  );
}

function BackendAttestationPanel(props: {
  backendUrl: string;
  sessionStore: SessionStore;
}) {
  // serverInfoDid is intentionally NOT passed: the hook fetches the backend's
  // published DID from /api/server-info itself, so the binding leg cross-checks
  // the attested signing key — never the caller's own session DID.
  const { status, verdict, attestation, message, reverify } =
    useBackendAttestation({
      backendUrl: props.backendUrl,
      sessionStore: props.sessionStore,
    });

  const busy = status === "idle" || status === "verifying";
  // Honest status pill: green/teal "Backend attested" ONLY when all three legs
  // pass; amber "Quote issued" once a quote was fetched but verification is
  // incomplete; destructive for auth/error; grey otherwise.
  const label =
    status === "attested"
      ? "Backend attested"
      : status === "unattested"
        ? "Quote issued — verification incomplete"
        : status === "unavailable"
          ? "Not attestable here"
          : status === "unauthenticated"
            ? "Sign in required"
            : status === "error"
              ? "Check failed"
              : "Checking";
  const tone =
    status === "attested"
      ? "bg-emerald-500"
      : status === "unattested"
        ? "bg-amber-500"
        : status === "error" || status === "unauthenticated"
          ? "bg-destructive"
          : "bg-muted-foreground";

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-xs">
          <span role="img" aria-label={label} className={`size-1.5 rounded-full ${tone}`} />
          <span className="text-muted-foreground">{label}</span>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={reverify}
          disabled={busy}
          aria-label="Recheck backend attestation"
          className="gap-1.5 px-2"
        >
          <RefreshCwIcon className={`size-4 ${busy ? "animate-spin" : ""}`} />
          <span>{busy ? "Checking" : "Recheck"}</span>
        </Button>
      </div>
      {/* What the three legs check, and why it reads Quote issued today: How it
          works → verification, linked from the details (or here, until they show). */}
      {verdict ? (
        <BackendAttestationDetails verdict={verdict} attestation={attestation} />
      ) : (
        <>
          <p className="text-xs text-muted-foreground">{message || "Waiting for the backend quote check."}</p>
          <HowItWorksLink section="verification">What verification checks</HowItWorksLink>
        </>
      )}
    </div>
  );
}

// The whole value, wrapped: an address or DID cut off with an ellipsis can't be checked or copied.
function AccountRow(props: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-muted-foreground">{props.label}</span>
      <span className="select-text break-all font-mono">{props.value}</span>
    </div>
  );
}

function formatResetsAt(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  try {
    return d.toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
    });
  } catch {
    return d.toDateString();
  }
}
