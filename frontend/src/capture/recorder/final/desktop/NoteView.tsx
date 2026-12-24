import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { hapticLight } from "@/lib/haptics";
import { useResolvedTheme } from "@/lib/theme";
import { useRecorder, type RecorderValue } from "../../RecorderProvider";
import { useRecordedElapsed } from "../../useRecordedElapsed";
import { LevelBars } from "../halo";
import { NoteRenderer, NoteWriter } from "../notes";
import type { NotesTab } from "../notes/notesUiState";
import { recordingKey } from "../notes/recordingKey";
import { NOTES_COPY } from "../notesCopy";
import type { NotesView } from "../notesViewPreference";
import { selectRecorderView } from "../recorderView";
import type { RecorderLayout } from "../shellCapabilities";
import { CheckIcon, ChevronDownIcon, PauseIcon, PlayIcon } from "../softIcons";
import { useAudioInputs } from "../useAudioInputs";
import { recorderState } from "../useFinalRecorderControls";
import { beginLiveStart, useLiveStartStage } from "./liveStart";
import { LiveTranscriptPane } from "./LiveTranscriptPane";
import { NoteViewSeedContext } from "./noteViewSeed";
import { GET_WHISPER_NO_SETTINGS, openCaptureSettings } from "./openCaptureSettings";
import { RecordingPillMenu } from "./RecordingPillMenu";
import { liveTranscriptRows, useLiveTranscript } from "./useLiveTranscript";
import "../soft.css";
import "../phone.css";
import "../phoneNotes.css";
import "./desktop.css";
import "./noteView.css";

export interface NoteViewProps {
  layout: Exclude<RecorderLayout, "phone">;
  /** The note as typed so far: the unsaved draft if there is one, else the saved note. Kept above the view. */
  md: string;
  /** Every keystroke; the owner above the view saves it. */
  onChange: (md: string) => void;
  /** My notes or Transcript. Kept above the view, so the ring view's buttons choose it. */
  tab: NotesTab;
  onTabChange: (tab: NotesTab) => void;
  view: NotesView;
  onViewChange: (view: NotesView) => void;
  /** Mirrors `recorder.noteStatus`: nothing is typed until the note is ready. */
  noteStatus: RecorderValue["noteStatus"];
  /** An edit is waiting to be saved. */
  pending: boolean;
  /** The last save failed; what was typed is kept. */
  saveFailed: boolean;
  /** Back to the ring view. The owner saves what is unsaved. */
  onExpand: () => void;
  /** Puts the recorder away. The owner saves what is unsaved. */
  onMinimise: () => void;
  /** Done. The owner saves the note first. */
  onDone: () => void;
}

/** The note beside the recording, in the main region: live notes, real-time transcript, and compact audio controls. */
export function NoteView({
  layout,
  md,
  onChange,
  tab: shownTab,
  onTabChange,
  view,
  onViewChange,
  noteStatus,
  pending,
  saveFailed,
  onExpand,
  onMinimise,
  onDone,
}: NoteViewProps) {
  const recorder = useRecorder();
  const theme = useResolvedTheme() === "dark" ? "night" : "day";
  const seed = useContext(NoteViewSeedContext);
  const recordingId = recordingKey(recorder);
  const elapsedMs = useRecordedElapsed(recorder.elapsedMs, recorder);
  const state = selectRecorderView(recorderState(recorder), {
    nowMs: Date.now(),
    elapsedMs,
    inputName: recorder.mic.input?.name ?? null,
    silencedSinceMs: null,
    device: "mac",
  });

  // The harness may open on a tab of its own; the first tab the user picks ends that.
  const [seededTab, setSeededTab] = useState(seed.defaultTab ?? null);
  const tab = seededTab ?? shownTab;
  const selectTab = (next: NotesTab) => {
    setSeededTab(null);
    onTabChange(next);
  };
  const [settingsNotice, setSettingsNotice] = useState<string | null>(null);

  const audioInputs = useAudioInputs(seed.inputs === undefined ? undefined : seed.inputs);
  const liveTranscript = useLiveTranscript({
    recordingId,
    active: recorder.phase === "recording",
    seed: seed.liveTranscript,
  });

  const root = useRef<HTMLDivElement>(null);
  const ready = noteStatus === "ready";
  // The Write view focuses its field itself; Preview and Transcript have no field to focus on open.
  useEffect(() => {
    if (tab === "notes" && view === "preview") {
      root.current?.focus({ preventScroll: true });
    }
  }, [tab, view]);
  // Opened on the transcript, focus moves into the view; a later press on a tab keeps its own focus.
  const openedOn = useRef(tab);
  useEffect(() => {
    if (openedOn.current === "transcript") root.current?.focus({ preventScroll: true });
  }, []);

  const resume = state.controls.resume;
  const paused = state.ring === "paused";
  const canTogglePause = Boolean(resume || state.controls.pause);

  const startStage = useLiveStartStage(recordingId);
  const finishedLines = useMemo(
    () => liveTranscriptRows({ segments: liveTranscript.segments, partials: [] }).length,
    [liveTranscript.segments],
  );

  const togglePause = () => {
    if (!canTogglePause) return;
    hapticLight();
    if (resume) recorder.resume();
    else recorder.pause();
  };

  const handleOpenSettings = () => {
    setSettingsNotice(openCaptureSettings("all") ? null : GET_WHISPER_NO_SETTINGS);
  };

  const liveStatusText =
    liveTranscript.status === "live"
      ? `Live${liveTranscript.provider ? ` · ${liveTranscript.provider}` : ""}`
      : liveTranscript.status === "starting"
        ? `Starting live${liveTranscript.provider ? ` · ${liveTranscript.provider}` : ""}…`
        : null;
  const statusLine = paused ? state.statusLine : liveStatusText ?? state.statusLine;

  return (
    <div
      ref={root}
      role="region"
      aria-label={NOTES_COPY.notesTitle}
      tabIndex={-1}
      className={`soft-skin soft-${theme} pr dr nv`}
      data-layout={layout}
      data-testid="desktop-note-view"
    >
      <div className="nv-col">
        <div className="nv-top">
          <button
            type="button"
            className="pr-ibtn nv-min"
            aria-label="Minimise recorder"
            onClick={onMinimise}
          >
            <ChevronDownIcon size={19} />
          </button>

          <div className="nv-sections" role="tablist" aria-label="Note sections">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "notes"}
              onClick={() => selectTab("notes")}
            >
              My notes
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "transcript"}
              onClick={() => selectTab("transcript")}
            >
              {liveTranscript.status === "live" && !paused && (
                <span className="nv-tab-live" aria-hidden="true" />
              )}
              <span>Transcript</span>
              {finishedLines > 0 && (
                <span className="nv-tab-count">{finishedLines}</span>
              )}
            </button>
          </div>

          <span
            className="pr-nsaved"
            data-shown={!ready || (!pending && !saveFailed)}
            data-testid="desktop-note-saved"
          >
            {ready ? NOTES_COPY.saved : NOTES_COPY.noteLoading}
          </span>

          {tab === "notes" && (
            <div className="pr-ntabs" role="group" aria-label={NOTES_COPY.viewTabs}>
              {(["write", "preview"] as const).map((id) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={view === id}
                  onClick={() => id !== view && onViewChange(id)}
                >
                  {id === "write" ? NOTES_COPY.write : NOTES_COPY.preview}
                </button>
              ))}
            </div>
          )}

          <RecordingPillMenu
            theme={theme}
            paused={paused}
            canStop={Boolean(state.controls.stop)}
            canTogglePause={canTogglePause}
            timerText={state.timer.text}
            tab={tab}
            onToggleTab={() => selectTab(tab === "notes" ? "transcript" : "notes")}
            onTogglePause={togglePause}
            onDone={onDone}
            onOpenSettings={handleOpenSettings}
            inputs={audioInputs.inputs}
            selectedInputId={audioInputs.selectedId}
            currentInputName={audioInputs.current?.name ?? recorder.mic.input?.name ?? null}
            onSelectInput={(id) => {
              void audioInputs.select(id);
            }}
            subscribeLevel={recorder.subscribeLevel}
            defaultOpen={seed.defaultAudioMenuOpen}
          />
        </div>

        {(noteStatus === "error" || saveFailed) && (
          <p className="pr-nerr nv-err" role="alert">
            {noteStatus === "error"
              ? NOTES_COPY.noteLoadFailed
              : NOTES_COPY.noteSaveFailed}
          </p>
        )}
        {recorder.noteSyncError !== null && !saveFailed && (
          <p className="pr-nerr nv-err" role="status">
            {NOTES_COPY.noteNotSynced}
          </p>
        )}
        {recorder.error && (
          <p className="pr-nerr nv-err" role="alert">
            {recorder.error}
          </p>
        )}
        {settingsNotice && (
          <p className="pr-nerr nv-err" role="status">
            {settingsNotice}
          </p>
        )}

        <div className="nv-body">
          {tab === "transcript" ? (
            <LiveTranscriptPane
              snapshot={liveTranscript}
              paused={paused}
              resumable={paused || resume}
              startStage={startStage}
              onStart={canTogglePause ? () => beginLiveStart(recorder) : undefined}
            />
          ) : view === "write" ? (
            ready ? (
              // Mounted only once the note is ready, with the text it loaded: a field that mounted before then
              // would hold the empty note and save it over the loaded one on the next keystroke.
              <NoteWriter initialValue={md} onChange={onChange} autoFocus />
            ) : noteStatus === "loading" ? (
              <p className="pr-nwait">{NOTES_COPY.noteLoading}</p>
            ) : null
          ) : (
            <div className="pr-nprev">
              <NoteRenderer md={md} label={NOTES_COPY.preview} />
            </div>
          )}
        </div>

        <div className="nv-bar">
          <button
            type="button"
            className="nv-rec"
            disabled={!canTogglePause}
            aria-label={
              paused
                ? NOTES_COPY.resumeRecording(state.timer.text)
                : NOTES_COPY.pauseRecording(state.timer.text)
            }
            onClick={togglePause}
          >
            <LevelBars
              subscribe={recorder.subscribeLevel}
              bars={5}
              paused={paused}
              theme={theme}
            />
            <span className="soft-title nv-time" role="timer" data-dim={paused}>
              {state.timer.text}
            </span>
            {paused ? <PlayIcon /> : <PauseIcon />}
          </button>
          <span className="nv-status" data-testid="desktop-note-status">
            {statusLine}
          </span>
          <div className="nv-bar-actions">
            <button
              type="button"
              className="pr-b main nv-done"
              disabled={!state.controls.stop}
              onClick={onDone}
            >
              <CheckIcon />
              Done
            </button>
            <button type="button" className="nv-expand" onClick={onExpand}>
              Expand
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
