// The open note (TC-761): NoteDetailView over the Library's reads, with the
// transcript's Copy. Remounted per note (keyed by its id), so a copy's tick
// never carries over to the next note.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import type { SessionStore } from "@tinyboilerplate/client";

import type { VoiceNoteTranscriptionProps } from "@/capture/recorder/transcriptionProps";
import { copyText } from "@/lib/copyText";
import { transcriptCopyText } from "@/lib/connectors/meetingExplorer";
import { captureCapabilities, captureEngineAvailable } from "@/lib/voiceNotes/captureEngine";
import { getDesktopWhisperQueue } from "@/lib/voiceNotes/desktop/desktopWhisper";
import { VoiceNotes, type LocalTranscript } from "@/lib/voiceNotes/nativeVoiceNotes";
import { OnDeviceStt } from "@/lib/voiceNotes/onDeviceStt";
import { appPlatform } from "@/lib/platform";
import type { AppPlatform } from "@/lib/platform";
import type { NotePipelineView } from "@/lib/voiceNotes/useNotePipeline";
import { VoiceNoteSaveTimeout, withVoiceNoteSaveDeadline } from "@/lib/voiceNotes/saveDeadline";
import { localTranscriptToSave, VOICE_NOTE_SOURCE } from "@/lib/voiceNotes/voiceNoteStore";
import { gateCombinedSummary, readAutomaticSummaries } from "@/lib/meetingSummary/automaticSummaries";
import { NoteDetailView, type NoteDetailViewProps } from "./NoteDetailView";
import { DeleteGranolaSheet } from "./DeleteGranolaSheet";
import { CombineSheet } from "./combine/CombineSheet";
import { canCombine } from "./combine/candidates";
import { displayMembers, isCombined, memberLines, type CombineDetail } from "./combine/combinedView";
import { DeleteCombinedSheet } from "./combine/DeleteCombinedSheet";
import { useCombineFlow } from "./combine/useCombineFlow";
import { useCombinedMeeting } from "./combine/useCombinedMeeting";
import { useCombinedSummary } from "./combine/useCombinedSummary";
import type { SummaryRunner } from "@/lib/meetingSummary/summaryRunner";
import type { NamingRunner } from "@/lib/speakerNaming/namingRunner";
import type { CalendarLinkRunner } from "@/lib/calendarLink/linkRunner";
import { applySpeakerNames } from "./speakerNames";
import { useNameSuggestions } from "./useNameSuggestions";
import { useMacSpeakerSuggestions } from "./useMacSpeakerSuggestions";
import { macTranscriptEngine } from "@/lib/speakerNaming/localSpeakers";
import { useCalendarLink } from "./useCalendarLink";
import { useSpeakerNames } from "./useSpeakerNames";
import { callSpeakerLabels } from "./callParticipants";
import { useWordFixApplier, useWordFixedSentences } from "@/lib/wordFixes/wordFixesStore";
import { hasPrivateCloudTimingProvenance, hasSegmentTimes, transcriptWithTimestamps } from "./transcriptSegments";
import type { Library } from "./useLibrary";
import { notePath } from "@/shell/routes";
import { EXO_MERGED_SOURCE } from "@tinyboilerplate/core";
import { captureEvents } from "../captureEvents";
import { ShareRecordingButton } from "../share/ShareRecordingSheet";
import { useRecordingShared } from "@/lib/nativeShares/sentShares";
import { libraryRowTitle } from "./LibraryRow";
import { deleteGranolaMeeting, deleteSourceMeeting } from "@/lib/connectors/connectorStore";
import { createConnectorWebhooksClient } from "@/lib/connectors/webhooksApi";
import { countCombinedReferencing } from "@/lib/connectors/combinedMeetingStore";
import { runGranolaSpaceWrite } from "@/lib/connectors/granolaSync";
import { deleteFirefliesWithLedger } from "./deleteFirefliesWithLedger";

/** Matches markdown-text's copy button: the tick reverts on its own. */
const COPIED_DURATION = 1500;

export async function readLocalTranscript(id: string, read: (id: string) => Promise<{ transcript: LocalTranscript | null }> =
  (noteId) => VoiceNotes.getTranscript({ id: noteId })):
  Promise<{ transcript: LocalTranscript | null; readError: "timeout" | "failed" | null }> {
  try {
    const { transcript } = await withVoiceNoteSaveDeadline(`local transcript read id=${id}`, () => read(id));
    return { transcript: transcript?.noteId === id ? transcript : null, readError: null };
  } catch (error) {
    return { transcript: null, readError: error instanceof VoiceNoteSaveTimeout ? "timeout" : "failed" };
  }
}

export function NoteDetail(props: {
  library: Library;
  /** The signed-in account's space: where Combine reads the two captures and writes the combined meeting. */
  tcw: TinyCloudWeb;
  backendUrl?: string;
  sessionStore?: SessionStore;
  pushed: boolean;
  onBack: () => void;
  transcription: VoiceNoteTranscriptionProps | undefined;
  activityView?: NotePipelineView;
  platform?: AppPlatform;
  savedNote?: NoteDetailViewProps["savedNote"];
  activityControl?: ReactNode;
  /** Makes a combined meeting's summary (CaptureSurface owns it); without one no summary is shown. */
  summaries?: SummaryRunner;
  /** Suggests names for a voice note's speakers (CaptureSurface owns it); without one no suggestion is made or shown. */
  naming?: NamingRunner;
  /** Links the note to a calendar event (CaptureSurface owns it); without one no event is shown or offered. */
  calendarLinks?: CalendarLinkRunner;
  /** A Granola meeting was deleted from this page: the page shows the "Meeting deleted" notice. */
  onGranolaDeleted?: () => void;
}) {
  const { library } = props;
  const { item, reads, audio } = library.note;
  const navigate = useNavigate();
  const combined = useCombinedMeeting({ tcw: props.tcw, item, onChanged: library.refresh, onDeleted: props.onBack });
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deleteSource = item?.source === "granola" ? "granola"
    : item && !item.onPhone && item.metadata?.capture !== "pasted"
      && (item.source === "fireflies" || item.source === "google-meet") ? item.source : null;
  const deleteSourceId = deleteSource ? item!.sourceId : null;
  const deleteContext = useRef({ tcw: props.tcw, source: deleteSource, sourceId: deleteSourceId });
  deleteContext.current = { tcw: props.tcw, source: deleteSource, sourceId: deleteSourceId };
  useEffect(() => {
    setDeleteOpen(false);
    setDeleteBusy(false);
    setDeleteError(null);
  }, [props.tcw, deleteSourceId]);
  // The count the sheet names: read when it opens, so the user sees what goes with the meeting.
  const [combinedCount, setCombinedCount] = useState<number | null>(null);
  useEffect(() => {
    setCombinedCount(null);
    if (!deleteOpen || !deleteSourceId) return;
    let live = true;
    const tcw = props.tcw;
    const sourceId = deleteSourceId;
    void (deleteSource === "granola"
      ? runGranolaSpaceWrite(() => countCombinedReferencing(tcw, "granola", sourceId))
      : countCombinedReferencing(tcw, deleteSource!, sourceId)).then((res) => {
      if (live && res.ok && res.data.unverified === 0) setCombinedCount(res.data.count);
    }).catch(() => undefined);
    return () => { live = false; };
  }, [deleteOpen, props.tcw, deleteSource, deleteSourceId]);
  const confirmGranolaDelete = () => {
    if (!deleteSourceId || !deleteSource || deleteBusy) return;
    const tcw = props.tcw;
    const sourceId = deleteSourceId;
    const source = deleteSource;
    setDeleteBusy(true);
    setDeleteError(null);
    void (async () => {
      try {
        const result = source === "granola"
          ? await runGranolaSpaceWrite(() => deleteGranolaMeeting(tcw, "granola", sourceId))
          : source === "fireflies"
            ? props.backendUrl && props.sessionStore
              ? await deleteFirefliesWithLedger(
                  createConnectorWebhooksClient(props.backendUrl, { sessionStore: props.sessionStore }).recordDeleted,
                  () => deleteSourceMeeting(tcw, source, sourceId),
                  sourceId,
                )
              : { ok: false as const }
            : await deleteSourceMeeting(tcw, source, sourceId);
        if (deleteContext.current.tcw !== tcw || deleteContext.current.sourceId !== sourceId || deleteContext.current.source !== source) return;
        if (!result.ok) {
          setDeleteError("Couldn’t delete the meeting. Try again.");
          return;
        }
        setDeleteOpen(false);
        library.refresh();
        props.onGranolaDeleted?.();
        props.onBack();
      } catch {
        if (deleteContext.current.tcw === tcw && deleteContext.current.sourceId === sourceId && deleteContext.current.source === source)
          setDeleteError("Couldn’t delete the meeting. Try again.");
      } finally {
        if (deleteContext.current.tcw === tcw && deleteContext.current.sourceId === sourceId && deleteContext.current.source === source) setDeleteBusy(false);
      }
    })();
  };
  const summary = useCombinedSummary({ tcw: props.tcw, runner: props.summaries, item });
  const flow = useCombineFlow({ tcw: props.tcw, onCombined: ({ id, sourceId, created }) => {
    // The combined text is new: the summary gate decides (setting on or unreadable: a run; off: none).
    void gateCombinedSummary(() => readAutomaticSummaries(props.tcw), props.summaries, { id, created });
    // A Re-combine rewrites the open row in place: drop its cached reads and check its members again.
    captureEvents.emit("library-changed", { source: EXO_MERGED_SOURCE, sourceId });
    combined.recheck();
    library.refresh();
    navigate(notePath(id));
  } });
  const combine = useMemo<CombineDetail | undefined>(() => {
    if (item === null) return undefined;
    if (isCombined(item)) {
      // Sources are resolved from EVERY row: the list hides them, but they are still here to open.
      const members = memberLines(displayMembers(reads.metadata?.status === "ok" ? reads.metadata.metadata : null), library.all);
      const [a, b] = members.map((m) => library.all.find((entry) => entry.source === m.source && entry.sourceId === m.sourceId));
      return { combined: { members, stale: combined.stale, onRecombine: members.length === 2 && a && b ? () => flow.open(a, b) : undefined, onDelete: combined.remove.request, summary: summary.view, onRetrySummary: summary.retry } };
    }
    // A source that is already a member of a combined meeting is not combined again.
    return canCombine(item) && !library.isCombinedMember(item) ? { onCombine: () => flow.open(item) } : undefined;
  }, [item, reads.metadata, library.all, library.isCombinedMember, combined.stale, combined.remove.request, summary.view, summary.retry, flow.open]);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [local, setLocal] = useState<{ id: string; transcript: LocalTranscript | null; readError: "timeout" | "failed" | null } | null>(null);
  const [localAttempt, setLocalAttempt] = useState(0);
  const localId = item?.source === VOICE_NOTE_SOURCE && item.metadata?.capture !== "pasted" ? item.sourceId : null;
  useEffect(() => {
    if (!localId || !captureEngineAvailable()) return;
    let active = true;
    let latest = 0;
    const read = () => {
      const version = ++latest;
      void readLocalTranscript(localId).then((result) => {
        if (active && latest === version) setLocal({ id: localId, ...result });
      });
    };
    read();
    const stopWhisper = appPlatform() === "tauri"
      ? getDesktopWhisperQueue()?.onDone((id) => { if (id === localId) read(); }) : undefined;
    let stopPhone: (() => void) | undefined;
    if (captureCapabilities().localTranscription) {
      void OnDeviceStt.addListener("transcribed", ({ id }) => { if (id === localId) read(); })
        .then((handle) => { if (active) stopPhone = () => { void handle.remove(); }; else void handle.remove(); })
        .catch(() => undefined);
    }
    return () => { active = false; stopWhisper?.(); stopPhone?.(); };
  }, [localId, localAttempt]);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  const selectedTranscript = reads.transcript;
  const remoteTranscript = selectedTranscript?.transcript;
  const metadata = reads.metadata?.status === "ok" ? reads.metadata.metadata : null;
  const device = local?.id === localId && local.transcript?.outcome === "transcribed" && metadata?.transcription_outcome !== "no_speech"
    ? local.transcript : null;
  // Match Transcript's choice during a local replacement, even while the previous body is still cached.
  const stored = remoteTranscript?.status === "ok" && remoteTranscript.sentences.length > 0
    && !(device && props.activityView?.input?.transcript.onDevice?.sync?.state === "syncing") ? remoteTranscript.sentences : null;
  const storedSentences = useMemo(() => stored ?? (device ? localTranscriptToSave(device).sentences : null), [stored, device]);
  const engine = stored ? selectedTranscript?.provenance?.engine ?? metadata?.transcription_engine : device?.engine ?? metadata?.transcription_engine;
  const macNote = (props.platform ?? appPlatform()) === "tauri" && !!localId && metadata?.capture !== "pasted";
  const onMac = macNote && macTranscriptEngine(engine);
  // The copy actions carry the user's word fixes (TC-2199), as the page shows them.
  const sentences = useWordFixedSentences(storedSentences);
  const applyWordFixes = useWordFixApplier();
  const isPrivateCloud = remoteTranscript?.status === "ok" && remoteTranscript.sentences.length > 0
    && hasPrivateCloudTimingProvenance(
      reads.metadata?.status === "ok" ? reads.metadata.metadata : null,
      selectedTranscript?.provenance,
    );
  // Who spoke when: the "Them N" labels of the transcript shown and the person each carries, for the names this Mac knows.
  const callSpeakers = useMemo(() => callSpeakerLabels(storedSentences ?? []), [storedSentences]);
  const speakerNames = useSpeakerNames({
    tcw: props.tcw,
    callSpeakers,
    row: item !== null && !item.onPhone && reads.metadata?.status === "ok" ? item : null,
    metadata: reads.metadata?.status === "ok" ? reads.metadata.metadata : null,
    localId: item?.onPhone === true && item.source === VOICE_NOTE_SOURCE ? item.sourceId : null,
    // A recording whose row cannot be read now (the space is unreachable): the call's names come from this Mac.
    unreadRow: item !== null && !item.onPhone && item.source === VOICE_NOTE_SOURCE && item.metadata?.capture !== "pasted"
      && reads.metadata?.status === "failed" ? item : null,
  });
  const names = speakerNames?.names;
  const localSuggestions = useMacSpeakerSuggestions({
    tcw: props.tcw, did: props.tcw.did ?? null, id: onMac ? localId : null, engine, metadata, lines: storedSentences, overrides: names,
  });
  const remoteSuggestions = useNameSuggestions({
    local: onMac || (macNote && !engine),
    tcw: props.tcw,
    naming: props.naming,
    row: item !== null && !item.onPhone && item.source === VOICE_NOTE_SOURCE && reads.metadata?.status === "ok" ? item : null,
    metadata: reads.metadata?.status === "ok" ? reads.metadata.metadata : null,
    overrides: names,
    sentences: storedSentences,
  });
  const calendarLink = useCalendarLink({
    tcw: props.tcw,
    runner: props.calendarLinks,
    row: item,
    metadata: reads.metadata?.status === "ok" ? reads.metadata.metadata : null,
  });
  const onCopy = useCallback(async (withTimestamps = false) => {
    const rowTranscriptText = reads.metadata?.status === "ok" && typeof reads.metadata.metadata.transcript_text === "string"
      ? reads.metadata.metadata.transcript_text
      : null;
    const pasted = item?.metadata?.capture === "pasted" ? rowTranscriptText : null;
    const named = sentences && names ? applySpeakerNames(sentences, names) : sentences;
    const text = typeof pasted === "string"
      ? applyWordFixes(pasted)
      : named
        ? (withTimestamps && hasSegmentTimes(named, isPrivateCloud)
            ? transcriptWithTimestamps(named, isPrivateCloud)
            : transcriptCopyText(named))
        : rowTranscriptText !== null && rowTranscriptText.trim().length > 0
          ? applyWordFixes(rowTranscriptText.trim())
          : null;
    if (!text) return;
    const ok = await copyText(text);
    if (!mounted.current) return;
    setCopyState(ok ? "copied" : "failed");
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      setCopyState("idle");
    }, COPIED_DURATION);
  }, [sentences, names, applyWordFixes, isPrivateCloud, item, reads.metadata]);
  // Share (TC-3195): a recording in the space, with its transcript or its audio there to share.
  const shared = useRecordingShared(item?.id ?? null);
  const shareButton = item && !item.onPhone && item.metadata?.capture !== "pasted" && reads.metadata?.status === "ok" ? (
    <ShareRecordingButton tcw={props.tcw} recording={{ item, title: libraryRowTitle(item), metadata: reads.metadata.metadata,
      hasTranscript: remoteTranscript?.status === "ok" && remoteTranscript.sentences.length > 0 }} />
  ) : null;
  return (
    <>
      <NoteDetailView
        item={item}
        // Not listed yet while a list read is out (a note saved a moment ago): it waits for that read.
        listStatus={item === null && library.listing ? "loading" : library.status}
        metadata={reads.metadata}
        transcriptProvenance={selectedTranscript?.provenance}
        transcript={remoteTranscript}
        localTranscript={local?.id === localId ? local.transcript : undefined}
        localTranscriptRead={local?.id === localId ? local.readError : null}
        onLocalTranscriptRetry={() => { setLocal(null); setLocalAttempt((attempt) => attempt + 1); }}
        audio={audio}
        // A note only on this phone is not in the space to transcribe from.
        transcription={item?.source === VOICE_NOTE_SOURCE && item.metadata?.capture !== "pasted" && !item.onPhone ? props.transcription : undefined}
        activityView={props.activityView}
        platform={props.platform}
        copyState={copyState}
        onCopy={() => void onCopy()}
        onCopyWithTimestamps={() => void onCopy(true)}
        onRetry={library.retry}
        pushed={props.pushed}
        onBack={props.onBack}
        savedNote={props.savedNote}
        activityControl={props.activityControl}
        shareControl={shareButton}
        shared={shared}
        combine={combine}
        onDeleteGranola={deleteSource === "granola" && deleteSourceId ? () => { setDeleteError(null); setDeleteOpen(true); } : undefined}
        onDeleteSource={deleteSource && deleteSource !== "granola" && deleteSourceId ? () => { setDeleteError(null); setDeleteOpen(true); } : undefined}
        speakerNames={speakerNames}
        nameSuggestions={onMac ? localSuggestions : remoteSuggestions}
        calendarLink={calendarLink}
      />
      {/* The visible list: a capture already inside a combined meeting is never offered for a new combine. */}
      <CombineSheet flow={flow} items={library.items} now={new Date()} />
      {combined.remove.open && <DeleteCombinedSheet remove={combined.remove} title={item?.title ?? "Combined meeting"} />}
      {deleteSourceId && deleteOpen && <DeleteGranolaSheet open title={item?.title ?? "Meeting"} busy={deleteBusy} error={deleteError} combinedCount={combinedCount} source={deleteSource ?? undefined}
        onKeep={() => { if (!deleteBusy) setDeleteOpen(false); }} onConfirm={confirmGranolaDelete} />}
    </>
  );
}
