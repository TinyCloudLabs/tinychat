// Capture (TC-761): the first of Exo's three destinations, and the phone app's
// landing. It gathers the capture tools that used to live in Connectors:
//
//   In progress: the upload, the notetaker sessions still moving, and the
//     voice notes still only on this phone (or stopped at the limit);
//   Recent (a phone): the last five captures, with See all;
//   the actions: Upload and Meeting open their sheets; Record goes through
//     the one recorder (RecorderProvider). The notetaker's state
//     comes from one useMeetingBot, here, for both the sheet and the rows; its
//     reads and polling run only while the home shows;
//   the Library (/chat/capture/library) and a note (/chat/capture/library/:id),
//     read by one useLibrary, here, for Recent, the list and the note.
//
// Fixed tree: [list pane: [home][Library]] [detail pane], always all rendered;
// only classes move. On a phone (compact) one of home, Library or the note
// shows, each its own scroller, so each keeps its scroll. From medium up the
// list pane (home above the Library) sits beside the detail pane. A resize
// never re-parents anything: the cohort archive keeps its place.
import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import type { SessionStore } from "@tinyboilerplate/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import { uploadRunner } from "@/lib/audioUpload";
import { PlatformContext } from "@/lib/platform";
import { billingLinksAllowed, openManageStorage } from "@/lib/openManageStorage";
import { isStorageReadOnly, subscribeStorageReadOnly } from "@/lib/storageStatus";
import { useSizeClass } from "@/lib/sizeClass";
import { cn } from "@/lib/utils";
import { activeMeetings, useMeetingBot } from "@/chat/TranscriberSection";
import { useNavKind } from "@/shell/navItems";
import { ONE_NAV_ENABLED } from "@/shell/navPins";
import { AppsTabContext, goUp } from "@/shell/navigation";
import { PAGE_COLUMN, PageHeader } from "@/shell/PageHeader";
import { PATHS, type Screen } from "@/shell/routes";
import { captureEvents } from "./captureEvents";
import { FirstUse } from "./FirstUse";
import { HOME_COPY } from "./home/homeCopy";
import { SoftActions } from "./home/SoftActions";
import { SoftCaptureHome } from "./home/SoftCaptureHome";
import { captureHomeKind, layoutForNav } from "./home/desktop/captureHomeKind";
import { LazyDesktopCaptureHome } from "./home/desktop/LazyDesktopCaptureHome";
import { SoftHomeProvider } from "./home/softHome";
import { useSoftTheme } from "./home/softTheme";
import { inProgressShown, type InProgressRowsViewProps } from "./InProgressRows";
import { noteBackTarget } from "./library/combine/combinedView";
import { LibraryScreen } from "./library/LibraryScreen";
import { NoteDetail } from "./library/NoteDetail";
import { SharedRecordingDetail } from "./share/SharedRecordingDetail";
import { sharedRecordId } from "@/lib/nativeShares/receivedShares";
import { RecentNotePendingSheet } from "./library/RecentNotePendingSheet";
import { VOICE_NOTE_SOURCE } from "@/lib/voiceNotes/voiceNoteStore";
import { useLibrary } from "./library/useLibrary";
import { chatComplete } from "@/lib/meetingSummary/summaryChat";
import { calendarLinkRunner, MEET_RETENTION_MS } from "@/lib/calendarLink/linkRunner";
import { getGmeetLastRun, onGmeetLastRun } from "@/lib/connectors/gmeetLastRun";
import { createSummaryRunner } from "@/lib/meetingSummary/summaryRunner";
import type { GenerateDeps } from "@/lib/meetingSummary/generateSummary";
import { chatReadings } from "@/lib/speakerNaming/namingChat";
import { speakerNameSuggestionsEnabled } from "@/lib/speakerNaming/namingFeature";
import { createNamingRunner } from "@/lib/speakerNaming/namingRunner";
import type { VoiceprintMatcher } from "@/lib/speakerNaming/voiceprintCascade";
import { voiceprintNamingEnabled } from "@/lib/speakerNaming/voiceprintFeature";
import { VoiceprintInviteButton } from "./library/VoiceprintInviteButton";
import { VoiceprintInviteContext, type VoiceprintInviteActions } from "./library/SpeakerLabel";
import { createPeerVoiceprintInvite, formatVoiceprintShareMessage, resolveOpenKeyApiOrigin } from "@/lib/speakerNaming/voiceprintDelegationStore";
import { readSuggestSpeakerNames } from "@/lib/speakerNaming/suggestSpeakerNames";
import { scheduledSpace } from "@/lib/spaceQueue";
import { combinedModel, useNotePipelines, type NotePipelineView } from "@/lib/voiceNotes/useNotePipeline";
import { listPipelineEntries } from "./listPipelineEntries";
import { pipelineActionPriority, type PipelineActionKind } from "@/lib/voiceNotes/notePipeline";
import { onDeviceSttStore } from "@/lib/voiceNotes/onDeviceSttStore";
import { MeetingSheet } from "./meeting/MeetingSheet";
import { useRecorder } from "./recorder/RecorderProvider";
import { continuePausedUpload, pausedUpload } from "./upload/pausedUpload";
import { UploadSheet } from "./upload/UploadSheet";
import { useUploadDeps } from "./upload/useUploadDeps";
import { ActivityPanel } from "./activity/ActivityPanel";
import { FailureNotificationHost } from "./activity/FailureNotificationHost";
import { PinToast, usePinToast } from "@/apps/PinToast";
import { sidebarActivityStore } from "./activity/sidebarActivityStore";
import type { NotePipelineSource } from "@/lib/voiceNotes/useNotePipeline";
import { RecordingRenameProvider } from "./library/rename/RecordingRename";

export interface CaptureSurfaceProps {
  tcw: TinyCloudWeb;
  backendUrl: string;
  sessionStore: SessionStore;
  /** Capture is the destination on screen (it stays mounted, hidden, otherwise). */
  active: boolean;
  /** Which Capture screen: home, the Library, or a note. */
  screen: Screen;
  /** The cohort meetings section App owns (MeetingsSection), shown in the Library. */
  meetingsSlot?: React.ReactNode;
  /** The model call a combined meeting's summary uses; the chat route unless a harness or test replaces it. */
  summaryComplete?: GenerateDeps["complete"];
  /** Runs after a summary run ends, or a naming run's model calls return, so the parent can re-read billing (both spend credits). */
  onSummarySettled?: () => void;
  /** Optional Track 1 voiceprint matcher (active only when `VITE_BIOMETRICS_VOICEPRINTS === "true"`). */
  matchVoiceprints?: VoiceprintMatcher;
  /** OpenKey web origin for creating/claiming peer voiceprint consent links. */
  openkeyHost?: string;
}

const SCROLLER = "relative h-full overflow-y-auto";
/** The list pane's gutters beside the detail pane. */
const LIST_COLUMN = "w-full px-4";

type Sheet = "upload" | "meeting";

/** Keep progress subscriptions below the surface so capture chrome updates at most four times a second. */
function PipelineBridge({ entries, onViews }: { entries: readonly { id: string; source: NotePipelineSource }[]; onViews: (views: ReadonlyMap<string, NotePipelineView>) => void }) {
  const views = useNotePipelines(entries);
  const latest = useRef(views);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    latest.current = views;
    if (timer.current === null) timer.current = setTimeout(() => { timer.current = null; onViews(latest.current); }, 250);
  }, [views, onViews]);
  useEffect(() => () => { if (timer.current !== null) clearTimeout(timer.current); }, []);
  return null;
}

export function CaptureSurface(props: CaptureSurfaceProps) {
  // A compact width has the Soft home (TC-862); medium and up has the desktop home.
  const size = useSizeClass().size;
  const recorder = useRecorder();
  const kind = captureHomeKind(size);
  const soft = kind === "phone";
  return (
    <SoftHomeProvider enabled={soft} issues={recorder.captureIssues} onDismissIssue={recorder.dismissCaptureIssue}>
      <CaptureSurfaceBody {...props} soft={soft} desktopHome={kind === "desktop"} />
    </SoftHomeProvider>
  );
}

function CaptureSurfaceBody({ tcw, backendUrl, sessionStore, active, screen, meetingsSlot, summaryComplete, onSummarySettled, matchVoiceprints, openkeyHost, soft, desktopHome }: CaptureSurfaceProps & { soft: boolean; desktopHome: boolean }) {
  const navigate = useNavigate();
  // One summary runner per signed-in space: another account (tcw) or unmount stops every run.
  // The settle hook is read through a ref so a new parent callback identity does not rebuild the runner.
  const settledRef = useRef(onSummarySettled);
  settledRef.current = onSummarySettled;
  const summaries = useMemo(
    () => createSummaryRunner({ space: scheduledSpace(tcw), complete: summaryComplete ?? chatComplete(backendUrl, sessionStore), onSettled: () => settledRef.current?.() }),
    [tcw, backendUrl, sessionStore, summaryComplete],
  );
  useEffect(() => () => summaries.cancelAll(), [summaries]);
  // One naming runner per signed-in space, beside the summary runner and stopped with it; none in a build without
  // suggested speaker names. It is asked about a voice note whenever one changes (a transcript landed) and, by the
  // note's page, when one is opened.
  const voiceprintInviteActions = useMemo<VoiceprintInviteActions | undefined>(() => {
    if (!voiceprintNamingEnabled() || !openkeyHost) return undefined;
    const apiOrigin = resolveOpenKeyApiOrigin(openkeyHost);
    return {
      // Load browser OAuth only when the user requests it.
      connect: async () => (await import("@/lib/speakerNaming/voiceprintAuth")).connectVoiceprints(tcw, apiOrigin),
      createInviteForName: async (name: string) => {
        const created = await createPeerVoiceprintInvite({
          tcw,
          openkeyApiUrl: apiOrigin,
          openkeyWebUrl: openkeyHost,
          requesterName: "TinyCloud One",
          recipientHint: name.trim() || undefined,
        });
        return {
          shareUrl: created.shareUrl,
          message: formatVoiceprintShareMessage(created.shareUrl, name),
        };
      },
    };
  }, [tcw, openkeyHost]);
  const naming = useMemo(
    () => speakerNameSuggestionsEnabled()
      ? createNamingRunner({
        tcw,
        read: chatReadings(backendUrl, sessionStore),
        automatic: () => readSuggestSpeakerNames(tcw),
        onSpent: () => settledRef.current?.(),
        matchVoiceprints,
      })
      : undefined,
    [tcw, backendUrl, sessionStore, matchVoiceprints],
  );
  useEffect(() => {
    if (naming === undefined) return;
    const stop = captureEvents.on("library-changed", (detail) => {
      if (detail?.source === VOICE_NOTE_SOURCE) naming.consider(detail.sourceId);
    });
    return () => { stop(); naming.cancelAll(); };
  }, [naming]);
  // The space's calendar link runner, shared with Settings (none in a build without calendar linking). It is asked
  // about a note of any source whenever one changes and, by the note's page, when one is opened. Leaving this
  // surface stops the asking and nothing else: a backfill Settings started goes on.
  const calendarLinks = useMemo(() => calendarLinkRunner({ tcw, backendUrl, sessionStore }), [tcw, backendUrl, sessionStore]);
  useEffect(() => {
    if (calendarLinks === undefined) return;
    return captureEvents.on("library-changed", (detail) => {
      if (detail) calendarLinks.consider(detail.source, detail.sourceId);
    });
  }, [calendarLinks]);
  // A Google Meet sync brings meetings in without a change per row. Each time a run of this account has saved
  // its meetings, and again when its Notes have settled, the notes of the sync's window are linked: one backfill
  // per publication, which costs one settings read while linking is not connected.
  useEffect(() => {
    if (calendarLinks === undefined) return;
    let seen = getGmeetLastRun(tcw);
    return onGmeetLastRun(() => {
      const run = getGmeetLastRun(tcw);
      // Another account's run, or this one's connection cleared: nothing was brought in here.
      if (run === seen) return;
      seen = run;
      if (run !== null) void calendarLinks.backfill({ since: Date.now() - MEET_RETENTION_MS - 24 * 60 * 60_000 });
    });
  }, [calendarLinks, tcw]);
  const openActivityNote = useCallback((id: string) => navigate(PATHS.library + "/" + id), [navigate]);
  const location = useLocation();
  const nav = useNavKind();
  const softTheme = useSoftTheme();
  const platform = useContext(PlatformContext);
  const wide = useSizeClass().size !== "compact";
  const appsActive = useContext(AppsTabContext);
  const libraryScreen = screen.id === "library";
  const noteScreen = screen.id === "note";
  // The desktop home fills the surface on its own; the Library and a note keep the two panes.
  const homeOnly = desktopHome && !libraryScreen && !noteScreen;
  // The home is on screen: always beside the Library (wide); on a phone, only on its own screen.
  const homeShown = active && (wide || (!libraryScreen && !noteScreen));
  const column = wide ? LIST_COLUMN : PAGE_COLUMN;
  const upload = useSyncExternalStore(uploadRunner.subscribe, uploadRunner.snapshot, uploadRunner.snapshot);

  // The notetaker: one per app, for the Meeting sheet and the In progress rows.
  const bot = useMeetingBot({ backendUrl, sessionStore, active: homeShown });
  const paused = useSyncExternalStore(pausedUpload.subscribe, pausedUpload.snapshot, pausedUpload.snapshot);
  const storageFull = useSyncExternalStore(subscribeStorageReadOnly, isStorageReadOnly, () => false);
  const { deps: uploadDeps } = useUploadDeps(tcw, backendUrl, sessionStore);
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [notice, showNotice] = usePinToast();
  const [recentNoteId, setRecentNoteId] = useState<string | null>(null);
  useEffect(() => {
    const fromHistory = (location.state as { recentNoteSheet?: unknown } | null)?.recentNoteSheet;
    setRecentNoteId(typeof fromHistory === "string" ? fromHistory : null);
  }, [location.key, location.state]);
  useEffect(() => {
    if (!active || screen.id !== "capture") setRecentNoteId(null);
  }, [active, screen.id]);
  // A sheet belongs to the home: leaving it (another destination, the
  // Library, a How it works link) closes it.
  useEffect(() => {
    if (!homeShown) setSheet(null);
  }, [homeShown]);
  const sheetChange = (which: Sheet) => (open: boolean) => setSheet(open ? which : null);
  const openRecentNote = (id: string) => {
    setRecentNoteId(id);
    navigate(location.pathname, { state: { recentNoteSheet: id } });
  };
  const closeRecentNote = () => {
    if ((location.state as { recentNoteSheet?: unknown } | null)?.recentNoteSheet === recentNoteId) navigate(-1);
    else setRecentNoteId(null);
  };
  // The phone app's recorder: notes still on this phone and a stop at the limit are In progress rows.
  const recorder = useRecorder();
  // Static screen fixtures predate account-scoped pending snapshots; the live store always sets this field.
  const pendingVisible = recorder.pending.accountDid === undefined || recorder.pending.accountDid === tcw.did;

  // A recording shared with you (TC-3195) is not in your own Library: it has a detail of its own.
  const sharedId = noteScreen ? sharedRecordId(screen.noteId) : null;
  // Recent, the Library and the open note: one reader, through the per-space queue.
  const library = useLibrary(tcw, {
    visible: active,
    noteId: sharedId ? null : (screen.noteId ?? recentNoteId),
    onPhone: pendingVisible ? (recorder.pending.notes ?? null) : null,
    backendUrl,
    sessionStore,
  });
  const { setFilter } = library;
  // Its row is under Shared with me, so the list beside it shows that.
  useEffect(() => {
    if (sharedId) setFilter("shared");
  }, [sharedId, setFilter]);
  const pipelineEntries = useMemo(() => listPipelineEntries(library.items, tcw), [library.items, tcw]);
  const [activityViews, setActivityViews] = useState<ReadonlyMap<string, NotePipelineView>>(() => new Map());
  const pipelines = useMemo(() => new Map([...activityViews].map(([id, view]) => [id, view.pipeline])), [activityViews]);
  const actionTarget = useMemo(() => {
    let selected: { id: string; view: NotePipelineView; priority: number } | null = null;
    for (const entry of pipelineEntries) {
      const view = activityViews.get(entry.id);
      const pipeline = view?.pipeline;
      const kind = pipeline?.blocker?.action?.kind;
      const priority = pipelineActionPriority(kind);
      if (view && kind && (!selected || priority > selected.priority)) selected = { id: entry.id, view, priority };
    }
    return selected;
  }, [pipelineEntries, activityViews]);
  const modelStatus = useSyncExternalStore(onDeviceSttStore.subscribe, onDeviceSttStore.snapshot, onDeviceSttStore.snapshot);
  const model = combinedModel(modelStatus);
  const modelProgress = model === null ? null : { bytes: model.bytes, totalBytes: model.totalBytes };
  // A saved voice note is the note itself: a full page (desktop) or a sheet over the Library (phone).
  // A pasted transcript is not a recording: it opens as a plain note page; treating it as the saved
  // note left the detail pane hidden on a phone while the sheet it was routed to never rendered.
  const openNote = active && (noteScreen || recentNoteId !== null) && library.note.item?.source === VOICE_NOTE_SOURCE ? library.note.item : null;
  const pastedOpenNote = openNote?.metadata?.capture === "pasted" ? openNote : null;
  const savedOpenNote = openNote !== null && pastedOpenNote === null ? openNote : null;
  const notePage = desktopHome && noteScreen && savedOpenNote !== null;
  const noteSheet = soft && savedOpenNote !== null;
  const now = new Date();

  // Wide: the Library link and entering the Library bring its half of the list pane into view.
  const libraryRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (wide && active && libraryScreen) libraryRef.current?.scrollIntoView({ block: "start" });
  }, [wide, active, libraryScreen]);

  const inProgress: InProgressRowsViewProps = {
    upload,
    paused,
    meetings: activeMeetings(bot.meetings),
    busyId: bot.busyId,
    voice: recorder.available
      ? {
          listing: pendingVisible ? recorder.pending.listing : { state: "unknown" },
          saving: pendingVisible && recorder.pending.running,
          online: pendingVisible && recorder.pending.online,
          pendingNotes: pendingVisible ? recorder.pending.notes ?? [] : [],
          lastError: pendingVisible ? recorder.pending.lastError : null,
          limitNotice: recorder.phase === "recording" ? null : recorder.limitNotice,
          // Manage storage opens a purchase page, so the iOS and Android apps keep Save now.
          onSaveNow: storageFull && billingLinksAllowed(platform) ? openManageStorage : recorder.retryPending,
          storageFull: storageFull && billingLinksAllowed(platform),
        }
      : undefined,
    onOpenUpload: () => setSheet("upload"),
    onContinue: () => continuePausedUpload(uploadDeps),
    onOpenMeeting: () => setSheet("meeting"),
    onEnd: bot.actions.stop,
  };
  const empty = library.status === "ready" && library.items.length === 0 && !inProgressShown(inProgress);
  const sidebarActivity = platform === "tauri" && nav === "sidebar";
  const activityOwner = useRef({});
  const openActivityUpload = useCallback(() => { navigate(PATHS.capture); setSheet("upload"); }, [navigate]);
  const continueActivityUpload = useCallback(() => continuePausedUpload(uploadDeps), [uploadDeps]);
  const retryActivityUpload = useCallback(() => uploadRunner.retry(uploadDeps), [uploadDeps]);
  useEffect(() => {
    if (platform !== "tauri") { sidebarActivityStore.clear(activityOwner.current); return; }
    sidebarActivityStore.publish(activityOwner.current, { items: library.items, views: activityViews, upload, paused,
      onOpenNote: openActivityNote, onOpenUpload: openActivityUpload, onContinueUpload: continueActivityUpload, onRetryUpload: retryActivityUpload });
  }, [platform, library.items, activityViews, upload, paused, openActivityNote, openActivityUpload, continueActivityUpload, retryActivityUpload]);
  useEffect(() => () => sidebarActivityStore.clear(activityOwner.current), []);
  const activityControl = <ActivityPanel items={library.items} views={activityViews} platform={platform} onOpenNote={openActivityNote}
    upload={upload} paused={paused} onOpenUpload={openActivityUpload} onContinueUpload={continueActivityUpload}
    onRetryUpload={retryActivityUpload} active={active} />;
  const visibleNoteId = active ? (noteScreen ? screen.noteId ?? null : recentNoteId !== null && openNote ? openNote.id : null)
    ?? (recorder.sheetOpen && recorder.lastSaved ? library.items.find((item) => item.sourceId === recorder.lastSaved?.id)?.id ?? null : null) : null;
  const openNotificationPath = useCallback((path: string) => navigate(path), [navigate]);

  return (
    <RecordingRenameProvider tcw={tcw}>
    <div
      className={wide && !homeOnly && !notePage ? "grid h-full grid-cols-[minmax(0,22.5rem)_minmax(0,1fr)]" : "relative h-full"}
      data-testid="capture-surface"
      data-layout={wide ? "panes" : "stack"}
    >
      <PipelineBridge entries={pipelineEntries} onViews={setActivityViews} />
      <PinToast message={notice} />
      <FailureNotificationHost accountDid={tcw.did} items={library.items} views={activityViews} platform={platform}
        visibleNoteId={visibleNoteId} onOpenPath={openNotificationPath} />
      <div
        className={cn(
          homeOnly ? "relative h-full" : notePage ? "hidden" : wide ? `${SCROLLER} border-r border-border` : noteScreen && !noteSheet ? "hidden" : "relative h-full",
          soft && `soft-skin soft-home ${softTheme}`,
        )}
        data-layout={soft ? "phone" : undefined}
        data-testid="capture-list-pane"
        data-scroll-root={wide ? "" : undefined}
      >
        <div
          className={homeOnly ? "h-full" : desktopHome ? "hidden" : wide ? "flex flex-col" : libraryScreen || noteScreen || pastedOpenNote !== null ? "hidden" : `${SCROLLER} flex flex-col [html[data-pill]_&]:pb-[calc(var(--tc-bottom-chrome)+1rem)]`}
          data-scroll-root={wide || desktopHome ? undefined : ""}
          data-testid="capture-home"
        >
          {desktopHome ? (
            <LazyDesktopCaptureHome
              tcw={tcw}
              backendUrl={backendUrl}
              sessionStore={sessionStore}
              layout={layoutForNav(nav) === "rail" ? "rail" : "desktop"}
              inProgress={inProgress}
              recent={{ status: library.status, items: library.items }}
              pipelines={pipelines}
              onRetryRecent={library.retry}
              onUpload={() => setSheet("upload")}
              {...(bot.listStatus === "dark" ? {} : { onMeeting: () => setSheet("meeting") })}
              now={now}
              activityControl={sidebarActivity ? undefined : activityControl}
            />
          ) : ONE_NAV_ENABLED ? (
            <>
              {!sidebarActivity && (
                <div className={cn(column, "flex items-center justify-end pt-2 empty:hidden")}>
                  {activityControl}
                </div>
              )}
              <div className={cn(column, "flex flex-1 flex-col gap-6 pt-3 pb-4")}>
                <SoftActions
                  onUpload={() => setSheet("upload")}
                  {...(bot.listStatus === "dark" ? {} : { onMeeting: () => setSheet("meeting") })}
                />
                <SoftCaptureHome
                  inProgress={inProgress}
                  recent={{ status: library.status, items: library.items }}
                  scanFailure={recorder.recoveryScanFailure}
                  onRetryRecent={library.retry}
                  onOpenRecentNote={openRecentNote}
                  pipelines={pipelines}
                  pipelineNotes={library.items}
                  modelProgress={modelProgress}
                  pipelineActionError={actionTarget?.view.actionError}
                  onPipelineAction={(kind: PipelineActionKind, id: string) => activityViews.get(id)?.onAction(kind)}
                  onOpenLibrary={() => navigate(PATHS.library)}
                  now={now}
                />
              </div>
            </>
          ) : (
            <>
          <PageHeader
            title="Capture"
            className={column}
            trailing={
              <div className="flex flex-wrap items-center gap-2">{!sidebarActivity && activityControl}<Link to={PATHS.library} className="soft-header-link">
                {HOME_COPY.library}
              </Link></div>
            }
          />
          <div className={cn(column, "flex flex-1 flex-col gap-6 pt-2 pb-4")}>
            <SoftCaptureHome
              inProgress={inProgress}
              recent={{ status: library.status, items: library.items }}
              scanFailure={recorder.recoveryScanFailure}
              onRetryRecent={library.retry}
              onOpenRecentNote={openRecentNote}
              pipelines={pipelines}
              pipelineNotes={library.items}
              modelProgress={modelProgress}
              pipelineActionError={actionTarget?.view.actionError}
              onPipelineAction={(kind: PipelineActionKind, id: string) => activityViews.get(id)?.onAction(kind)}
              onOpenLibrary={() => navigate(PATHS.library)}
              now={now}
            />
          </div>
          <div className="sticky bottom-0 z-10 bg-background pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-2">
            <div className={column}>
              <SoftActions
                onUpload={() => setSheet("upload")}
                {...(bot.listStatus === "dark" ? {} : { onMeeting: () => setSheet("meeting") })}
              />
            </div>
          </div>
            </>
          )}
        </div>
        <div
          ref={libraryRef}
          className={homeOnly ? "hidden" : desktopHome ? SCROLLER : wide ? "border-t border-border pt-2" : libraryScreen || (noteSheet && recentNoteId === null) ? SCROLLER : "hidden"}
          data-scroll-root={wide ? undefined : ""}
          data-testid="capture-library"
        >
          <LibraryScreen
            library={library}
            visible={active && (libraryScreen || (wide && !homeOnly))}
            meetingsSlot={meetingsSlot}
            pushed={!wide || desktopHome}
            onBack={() => goUp(navigate, appsActive ? PATHS.apps : PATHS.capture)}
            selectedId={wide ? screen.noteId : null}
            now={now}
            column={column}
            pipelines={pipelines}
            activityViews={activityViews}
            platform={platform}
            activityControl={!sidebarActivity && libraryScreen ? activityControl : undefined}
            headerAction={voiceprintNamingEnabled() && openkeyHost ? <VoiceprintInviteButton tcw={tcw} openkeyHost={openkeyHost} /> : undefined}
          />
        </div>
      </div>
      <div
        className={homeOnly || noteSheet || (soft && recentNoteId !== null && pastedOpenNote === null) ? "hidden" : notePage ? "h-full overflow-hidden" : wide || noteScreen || pastedOpenNote !== null ? SCROLLER : "hidden"}
        data-scroll-root=""
        data-testid="capture-detail"
      >
        {sharedId ? (
          <SharedRecordingDetail
            key={sharedId}
            tcw={tcw}
            recordId={sharedId}
            pushed={!wide}
            onBack={() => goUp(navigate, noteBackTarget(location.state, notePage))}
          />
        ) : noteScreen || (recentNoteId !== null && openNote !== null) ? (
          <VoiceprintInviteContext.Provider value={voiceprintInviteActions}>
          <NoteDetail
            key={screen.noteId ?? recentNoteId}
            library={library}
            tcw={tcw}
            backendUrl={backendUrl}
            sessionStore={sessionStore}
            pushed={!wide}
            onBack={() => {
              if (recentNoteId !== null) closeRecentNote();
              else goUp(navigate, noteBackTarget(location.state, notePage));
            }}
            transcription={recorder.transcription}
            activityView={openNote ? activityViews.get(openNote.sourceId) : undefined}
            platform={platform}
            activityControl={!sidebarActivity && noteScreen ? activityControl : undefined}
            savedNote={notePage || noteSheet ? { tcw, layout: notePage ? "page" : "sheet" } : undefined}
            summaries={summaries}
            naming={naming}
            calendarLinks={calendarLinks}
            onGranolaDeleted={() => showNotice("Meeting deleted")}
          />
          </VoiceprintInviteContext.Provider>
        ) : wide ? (
          empty ? (
            <FirstUse platform={platform} className="px-6 pt-10 expanded:px-8" />
          ) : library.items.length > 0 ? (
            <p className="px-6 pt-10 text-callout text-muted-foreground expanded:px-8">Open a note to read it here.</p>
          ) : null
        ) : null}
      </div>
      <UploadSheet open={sheet === "upload"} onOpenChange={sheetChange("upload")} tcw={tcw} backendUrl={backendUrl} sessionStore={sessionStore} />
      <MeetingSheet open={sheet === "meeting"} onOpenChange={sheetChange("meeting")} bot={bot} />
      {active && soft && recentNoteId !== null && !openNote && (
        <RecentNotePendingSheet listing={library.listing} failed={library.status === "failed"} onRetry={library.retry} onClose={closeRecentNote} suspended={recorder.sheetOpen} />
      )}
    </div>
    </RecordingRenameProvider>
  );
}
