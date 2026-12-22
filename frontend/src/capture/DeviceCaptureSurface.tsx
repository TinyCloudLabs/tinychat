import { useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Capacitor } from "@capacitor/core";
import { Link, useNavigate } from "react-router-dom";
import { MicIcon, UserIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { PrivacyPolicyLink } from "@/components/ui/privacy-policy-link";
import { SectionCard } from "@/components/ui/section-card";
import { PageHeader } from "@/shell/PageHeader";
import { ONE_NAV_ENABLED } from "@/shell/navPins";
import { PATHS, type Screen } from "@/shell/routes";
import { useSizeClass } from "@/lib/sizeClass";
import { PlatformContext, deviceName } from "@/lib/platform";
import { notePipeline, type NotePipelineInput, type PipelineActionKind, type PipelinePending } from "@/lib/voiceNotes/notePipeline";
import { combinedModel, desktopOnDeviceInput, nativeNoteOf, runPipelineAction, type NotePipelineView } from "@/lib/voiceNotes/useNotePipeline";
import { getDesktopWhisperQueue } from "@/lib/voiceNotes/desktop/desktopWhisper";
import { copyText } from "@/lib/copyText";
import { withDeadline } from "@/lib/abortTimeout";
import { onDeviceQueuePlace } from "@/lib/voiceNotes/onDeviceQueue";
import { VoiceNotes, type LocalTranscript, type VoiceNoteRecording } from "@/lib/voiceNotes/nativeVoiceNotes";
import { localTranscriptToSave } from "@/lib/voiceNotes/voiceNoteStore";
import { useDeviceSpeakerNames } from "./library/useSpeakerNames";
import { applySpeakerNames, NO_SPEAKER_NAMES } from "./library/speakerNames";
import { useMacSpeakerSuggestions } from "./library/useMacSpeakerSuggestions";
import { isAppleSpeech, isBackgroundPaused, isOnDeviceReady, OnDeviceStt } from "@/lib/voiceNotes/onDeviceStt";
import { onDeviceSttStore } from "@/lib/voiceNotes/onDeviceSttStore";
import { useLocalNotes } from "./local/useLocalNotes";
import { EarlierVersionNotes } from "./local/EarlierVersionNotes";
import { onPhoneItem } from "./library/onPhone";
import { LibraryRow } from "./library/LibraryRow";
import { LibraryListView } from "./library/LibraryListView";
import type { LibraryFilter } from "./library/libraryKinds";
import { NoteDetailView } from "./library/NoteDetailView";
import { applyWordFixesToSentences } from "@/lib/wordFixes/wordFixes";
import { useWordFixApplier } from "@/lib/wordFixes/wordFixesStore";
import { transcriptWithTimestamps } from "./library/transcriptSegments";
import { VoiceNotesTranscriberSettings } from "@/chat/VoiceNotesTranscriberSettings";
import { AudioCacheSettings } from "./AudioCacheSettings";
import { useRecorder } from "./recorder/RecorderProvider";
import { SoftHomeProvider } from "./home/softHome";
import { SystemAudioStart } from "./home/desktop/SystemAudioStart";
import { ActivityPanel } from "./activity/ActivityPanel";
import { MANIFEST_RESIGN_NOTICE } from "@/lib/manifestRevision";

/** A missing pending-store entry does not prove that a known account is signed out. */
export function devicePendingForNote(pending: PipelinePending | undefined, ownerUnknown: boolean, did: string | null, offline: boolean, error: string | null): PipelinePending {
  if (pending) return pending;
  if (ownerUnknown) return { held: "unowned" };
  if (did === null) return { held: "signed-out" };
  if (!offline && error !== null) return { failed: { kind: "other", message: error } };
  return {};
}

/** The regular Capture and Library visual language, backed by the phone while no space is available. */
export function DeviceCaptureSurface({ did, offline, error, resign = false, onSignIn, onRetry, screen }: {
  did: string | null; offline: boolean; error: string | null;
  /** Signed out because the sign-in grants changed (the forced re-sign), not because sign-in failed: shows the re-sign notice instead of an error. */
  resign?: boolean;
  onSignIn: () => void; onRetry: () => void; screen: Screen;
}) {
  const recorder = useRecorder();
  const latestTranscription = useRef(recorder.transcription);
  latestTranscription.current = recorder.transcription;
  const compact = useSizeClass().size === "compact";
  const platform = useContext(PlatformContext);
  const navigate = useNavigate();
  const { notes, accountDid, error: notesError, refresh, remove } = useLocalNotes(did, offline || error !== null);
  const [filter, setFilter] = useState<LibraryFilter>("all");
  const status = useSyncExternalStore(onDeviceSttStore.subscribe, onDeviceSttStore.snapshot, onDeviceSttStore.snapshot);
  const desktop = platform === "tauri" ? getDesktopWhisperQueue() : null;
  const jobs = useSyncExternalStore(
    (listener) => desktop?.subscribe(listener) ?? (() => {}),
    () => desktop?.snapshot(),
    () => undefined,
  );
  const [actions, setActions] = useState(new Map<string, string | null>());
  const running = useRef(new Set<string>());
  const enqueued = useRef(new Set<string>());
  useEffect(() => {
    if (platform === "tauri" || !isOnDeviceReady(status)) return;
    const waiting = notes.filter((note) => note.options?.transcriber === "on-device" && note.stt?.state === "waiting_for_model" && !enqueued.current.has(note.id));
    if (waiting.length === 0) return;
    for (const note of waiting) enqueued.current.add(note.id);
    if (isAppleSpeech(status)) {
      // iOS's existing waiting jobs are already reserved. Installing ready assets is a
      // no-op, then the native plugin reconciles and wakes the queue. A downloaded iPhone
      // model (Parakeet, Cohere) has nothing to install: its waiting notes are enqueued below.
      void OnDeviceStt.installSpeechAssets().then(refresh, () => {
        for (const note of waiting) enqueued.current.delete(note.id);
      });
    } else {
      for (const note of waiting) void OnDeviceStt.enqueue({ id: note.id }).then(refresh, () => enqueued.current.delete(note.id));
    }
  }, [notes, status, refresh, platform]);
  useEffect(() => {
    if (platform === "tauri") return desktop?.onDone(() => void refresh());
    const handle = OnDeviceStt.addListener("transcribed", () => { void refresh(); });
    return () => { void handle.then((listener) => listener.remove()); };
  }, [refresh, platform, desktop]);
  const currentNotes = useMemo(() => notes.filter((note) => !note.ownerUnknown && !!accountDid && note.owner === accountDid), [notes, accountDid]);
  const unownedNotes = useMemo(() => notes.filter((note) => !note.ownerUnknown && !note.owner), [notes]);
  const earlierNotes = useMemo(() => notes.filter((note) => note.ownerUnknown), [notes]);
  const items = useMemo(() => currentNotes.map((note) => onPhoneItem(note)), [currentNotes]);
  const activityItems = useMemo(() => notes.map((note) => onPhoneItem(note)), [notes]);
  const activityViews = useMemo(() => new Map(notes.map((note): [string, NotePipelineView] => {
    const pending = recorder.pending.notes?.find((entry) => entry.id === note.id);
    const sessionReadFailed = !pending && did !== null && !offline && error !== null;
    const queue = onDeviceQueuePlace(status, note.id);
    const route = note.options?.transcriber === "on-device" ? "on-device" : note.options?.transcriber === "off" ? "off" : "private-cloud";
    const input: NotePipelineInput = {
      device: platform === "tauri" ? "mac" : platform === "android" ? "android" : platform === "web" ? "browser" : "iphone",
      route, transcriptProvider: note.options?.transcriber === "assemblyai" ? "powerful" : "private",
      audioUploadIntent: (note.options as { uploadAudio?: boolean } | undefined)?.uploadAudio ?? true,
      hasNotesOrMoments: false, online: !offline,
      capture: { finalizing: recorder.finalizationPendingId === note.id, issue: null },
      space: { saved: !note.ownerUnknown && note.ledger?.audio?.state === "saved", pending: devicePendingForNote(pending, note.ownerUnknown === true, did, offline, error), lane: { busy: false, depth: 0 } },
      transcript: { inSpace: null, cloud: route === "private-cloud" ? recorder.transcription?.jobs.get(note.id) ?? null : null,
        onDevice: route === "on-device" ? platform === "tauri" ? desktopOnDeviceInput(jobs?.get(note.id), null)
          : { stt: queue ? { state: queue.entry.state, error: queue.entry.error } : note.stt ? { state: note.stt.state, error: note.stt.error } : null,
          queue: queue ? { position: queue.position, inLine: queue.inLine, percent: queue.percent } : null, model: combinedModel(status), download: status.download.state, ...(isBackgroundPaused(status, note.id) ? { paused: "background" as const } : {}), sync: null } : null },
      notes: { state: "idle" },
    };
    const pipeline = notePipeline(input);
    const run = (kind: PipelineActionKind, step = pipeline.current) => {
      if (running.current.has(note.id)) return;
      running.current.add(note.id);
      setActions((before) => new Map(before).set(note.id, null));
      void runPipelineAction(kind, {
        id: note.id, input, pipeline: { ...pipeline, current: step }, native: nativeNoteOf(note), tcw: null,
        transcription: recorder.transcription, latestTranscription: () => latestTranscription.current,
        signIn: onSignIn, reviewConsent: recorder.reviewPrivateConsent, reread: refresh,
        saveNow: sessionReadFailed ? onRetry : recorder.retryPending,
      }).then((reason) => {
        running.current.delete(note.id);
        setActions((before) => {
          const next = new Map(before);
          if (reason) next.set(note.id, reason);
          else next.delete(note.id);
          return next;
        });
      });
    };
    return [note.id, { input, pipeline, route, provider: route === "on-device" ? "local" : route === "off" ? "off" : note.options?.transcriber === "assemblyai" ? "powerful" : "private",
      onAction: run, onRetryStep: (key) => run("retry", key),
      actionPending: actions.get(note.id) === null, actionError: actions.get(note.id) ?? null }];
  })), [notes, recorder, status, platform, offline, onSignIn, onRetry, did, error, jobs, actions, refresh]);
  const selected = notes.find((note) => onPhoneItem(note).id === screen.noteId);
  const noteItem = selected ? onPhoneItem(selected) : null;
  const library = screen.id === "library";
  const detail = screen.id === "note";
  const soft = compact;
  const activity = <ActivityPanel items={activityItems} views={activityViews} platform={platform} onOpenNote={(id) => navigate(PATHS.library + "/" + id)} />;
  const notice = <div className="rounded-xl border border-border bg-surface-2 px-4 py-3 text-callout">
    <p>{offline ? `You're offline. Recordings stay on ${deviceName(platform)} until TinyCloud One reconnects.` : did === null ? `Recordings stay on ${deviceName(platform)} until you sign in.` : `Recordings stay on ${deviceName(platform)} while TinyCloud One checks your TinyCloud connection.`}</p>
    {resign && !offline && did === null && <p role="status" className="mt-1">{MANIFEST_RESIGN_NOTICE}</p>}
    {error && !offline && !(resign && did === null) && <p role="alert" className="mt-1 text-destructive">{did === null ? "Couldn't sign in. Try again." : "Couldn't check your TinyCloud connection. Try again."}</p>}
    <div className="mt-2 flex flex-wrap gap-2">
      {(offline || did !== null) && <Button size="sm" variant="outline" onClick={onRetry}>Try again</Button>}
      {!offline && did === null && <Button size="sm" onClick={onSignIn}>Sign in</Button>}
    </div>
  </div>;
  return <SoftHomeProvider enabled={soft} issues={recorder.captureIssues} onDismissIssue={recorder.dismissCaptureIssue}>
    <div className={`h-full min-h-0 ${soft ? "soft-skin soft-home" : ""}`} data-testid="capture-surface">
      {detail ? <DeviceNoteDetail key={selected?.id} note={selected} did={did} item={noteItem} activityView={selected ? activityViews.get(selected.id) : undefined} platform={platform} activity={activity} transcription={did !== null ? recorder.transcription : undefined} onTranscriptionMethodChanged={() => void refresh()} onBack={() => navigate(PATHS.library)} /> : library ?
        <div className="h-full overflow-y-auto" data-scroll-root>
          <PageHeader title="Library" back={() => navigate(PATHS.capture)} className="mx-auto w-full max-w-2xl px-4" trailing={activity} />
          <div className="mx-auto w-full max-w-2xl space-y-4 px-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-2">
            {notice}
            <LibraryListView status="ready" items={items} filter={filter} onFilterChange={setFilter} onRetry={() => void refresh()} now={new Date()} activityViews={activityViews} platform={platform} />
          </div>
        </div> : <div className="flex h-full flex-col">
          <div className="min-h-0 flex-1 overflow-y-auto [html[data-pill]_&]:pb-[calc(var(--tc-bottom-chrome)+1rem)]" data-scroll-root>
            {ONE_NAV_ENABLED ? (
              <div className="mx-auto flex w-full max-w-2xl flex-wrap items-center justify-end gap-2 px-4 pt-2 empty:hidden">
                {activity}
                <Link to={PATHS.library} className="soft-header-link">Library</Link>
              </div>
            ) : (
              <PageHeader title="Capture" className="mx-auto w-full max-w-2xl px-4" trailing={<div className="flex flex-wrap items-center gap-2">{activity}<Link to={PATHS.library} className="soft-header-link">Library</Link></div>} />
            )}
            <div className="mx-auto w-full max-w-2xl space-y-6 px-4 pb-6 pt-2">
              {ONE_NAV_ENABLED && (
                <SystemAudioStart renderTrigger={(start, disabled, ref) =>
                  <button ref={ref} type="button" className="soft-act soft-act-main w-full" onClick={start} disabled={disabled || !recorder.available}>Record</button>} />
              )}
              {notice}
              {notesError && <p role="alert" className="text-callout text-destructive">{notesError}</p>}
              <section aria-labelledby="device-recent-title" className="soft-recent">
                <div className="soft-sect-row"><h2 id="device-recent-title" className="soft-sect">Recent</h2><Link to={PATHS.library} className="soft-link">See all</Link></div>
                {items.length ? <ul className="soft-list">{items.slice(0, 5).map((item) =>
                  <LibraryRow key={item.id} item={item} now={new Date()} grouped={false} activityView={activityViews.get(item.sourceId)} platform={platform} />)}</ul>
                  : <p className="soft-empty">Your recordings will appear here.</p>}
              </section>
              {platform === "ios" || platform === "android" ? null : <EarlierVersionNotes signedOutNotes notes={unownedNotes} did={did} onChange={refresh} onDelete={remove} />}
              <EarlierVersionNotes notes={earlierNotes} did={did} onChange={refresh} onDelete={remove} />
            </div>
          </div>
          {!ONE_NAV_ENABLED && (
            <div className="bg-background px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-2">
              <div className="mx-auto max-w-2xl"><SystemAudioStart renderTrigger={(start, disabled, ref) =>
                <button ref={ref} type="button" className="soft-act soft-act-main w-full" onClick={start} disabled={disabled || !recorder.available}>Record</button>} /></div>
            </div>
          )}
        </div>}
    </div>
  </SoftHomeProvider>;
}

function DeviceNoteDetail({ note, did, item, onBack, activityView, platform, activity, transcription, onTranscriptionMethodChanged }: {
  note: VoiceNoteRecording | undefined; did: string | null; item: ReturnType<typeof onPhoneItem> | null;
  onBack: () => void; activityView?: NotePipelineView; platform: "ios" | "android" | "tauri" | "web";
  activity: React.ReactNode; transcription?: ReturnType<typeof useRecorder>["transcription"]; onTranscriptionMethodChanged?: () => void;
}) {
  const id = note?.id;
  const [transcript, setTranscript] = useState<LocalTranscript | null | undefined>(undefined);
  const [readFailed, setReadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const done = activityView?.input?.transcript.onDevice?.stt?.state === "done";
  useEffect(() => {
    if (!id) return;
    let live = true;
    setReadFailed(false);
    setTranscript(undefined);
    void withDeadline(15000, () => VoiceNotes.getTranscript({ id })).then(
      (result) => { if (live) setTranscript(result.transcript?.noteId === id ? result.transcript : null); },
      () => { if (live) setReadFailed(true); },
    );
    return () => { live = false; };
  }, [id, attempt, done]);
  const applyWordFixes = useWordFixApplier();
  const sentences = useMemo(() => transcript ? localTranscriptToSave(transcript).sentences : undefined, [transcript]);
  // Once a row exists, its names can supersede the ledger, including resets. Never revive that older copy.
  const localOwner = platform === "tauri" && did && note?.owner === did && !note.ownerUnknown
    && note.ledger?.audio.state !== "saved" && !note.ledger?.audio.rowId
    && transcript?.transcriber === "on-device" && !transcript.rerunBase;
  const speakerNames = useDeviceSpeakerNames(localOwner ? note : null, sentences);
  // No authenticated settings snapshot here: an owned offline note can be checked explicitly.
  const suggestions = useMacSpeakerSuggestions({ tcw: null, did, id: localOwner ? note.id : null, engine: transcript?.engine,
    metadata: null, lines: sentences, overrides: speakerNames?.names ?? NO_SPEAKER_NAMES });
  const copy = async (timed: boolean) => {
    if (!sentences) return;
    const fixed = applyWordFixesToSentences(sentences, applyWordFixes);
    const text = timed ? transcriptWithTimestamps(speakerNames ? applySpeakerNames(fixed, speakerNames.names) : fixed)
      : fixed.map((part) => part.text).join("\n");
    setCopyState(await copyText(text) ? "copied" : "failed");
  };
  const retry = () => setAttempt((n) => n + 1);
  return <div className="h-full overflow-y-auto" data-scroll-root>
    <NoteDetailView item={item} listStatus="ready" metadata={{ status: "absent" }} speakerNames={speakerNames} nameSuggestions={suggestions}
      transcript={readFailed ? { status: "failed" } : transcript === undefined ? undefined : sentences ? { status: "ok", sentences } : { status: "absent" }}
      audio={id ? { localUrl: async () => Capacitor.convertFileSrc((await VoiceNotes.localAudioUrl({ id })).url) } : null}
      copyState={copyState} onCopy={() => void copy(false)} onCopyWithTimestamps={() => void copy(true)}
      onRetry={retry}
      activityView={activityView} platform={platform} activityControl={activity}
      transcription={transcription} onTranscriptionMethodChanged={onTranscriptionMethodChanged}
      pushed onBack={onBack} />
  </div>;
}

export function DeviceCaptureSettings({ onBack, onSignIn, offline = false }: { onBack: () => void; onSignIn: () => void; offline?: boolean }) {
  return <div className="h-full overflow-y-auto" data-scroll-root>
    <PageHeader title="Settings" back={onBack} className="mx-auto w-full max-w-2xl px-4" />
    <div className="mx-auto w-full max-w-2xl space-y-4 px-4 pb-8 pt-2">
      <SectionCard icon={UserIcon} title="Account"><p className="text-callout text-muted-foreground">{offline ? "TinyCloud One will sync when it reconnects." : "Sign in to sync your recordings."}</p><Button className="mt-3" onClick={onSignIn}>{offline ? "Try again" : "Sign in"}</Button><div className="mt-3"><PrivacyPolicyLink /></div></SectionCard>
      <SectionCard icon={MicIcon} title="Voice notes"><VoiceNotesTranscriberSettings localAlways /></SectionCard>
      <SectionCard icon={MicIcon} title="Storage"><AudioCacheSettings /></SectionCard>
    </div>
  </div>;
}
