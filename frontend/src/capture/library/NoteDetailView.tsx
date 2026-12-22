// One note in the Library (TC-761), a pure function of its props: the title
// and meta, its audio, how it got into the space, and its transcript with
// Copy. A voice note without a transcript shows where its transcription
// stands instead (moved from the Voice notes card): Transcribe, the progress,
// "No speech", or the failure with its reference and Retry.
//
// Pushed (a phone): the page header with Back. Beside the list (wide): the
// title as the pane's heading.
import { useContext, useState, type ReactNode } from "react";
import { CheckIcon, CopyIcon, Loader2Icon, RefreshCwIcon, Trash2Icon } from "lucide-react";

import { MeetingAudioPlayer } from "@/chat/MeetingAudioPlayer";
import { NotePlaybackContext } from "@/lib/audio/notePlayback";
import { appPlatform, PlatformContext } from "@/lib/platform";
import { Button } from "@/components/ui/button";
import { billingLinksAllowed, openManageStorage } from "@/lib/openManageStorage";
import { NATIVE_PLAN_NOTE } from "@/lib/storageStatus";
import { Empty } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { NotePipelineContext } from "@/capture/pipeline/NotePipelineContext";
import { privateAudioSourceFromMetadata, privateRefusal, type PrivateAudioSource, type VoiceNoteTranscriptionProps } from "@/capture/recorder/transcriptionProps";
import type { FirefliesSentence } from "@/lib/connectors/firefliesClient";
import type { MeetingMetadataRead, TranscriptRead } from "@/lib/connectors/meetingExplorer";
import { UPLOAD_MEETING_SOURCE } from "@/lib/audioUpload";
import { captureCapabilities } from "@/lib/voiceNotes/captureEngine";
import type { NotePipeline, PipelineRoute } from "@/lib/voiceNotes/notePipeline";
import { rowHasCommittedAudio, type NotePipelineView } from "@/lib/voiceNotes/useNotePipeline";
import type { AppPlatform } from "@/lib/platform";
import { activityForNote, deviceName, noteStatus } from "../activity/activitySelector";
import type { LocalTranscript, TranscriberId } from "@/lib/voiceNotes/nativeVoiceNotes";
import { transcriptionStatusText } from "@/lib/voiceNotes/voiceNoteTranscription";
import { HOSTED_DELAYED_ROW, LOCAL_COPY } from "@/lib/voiceNotes/notePipelineCopy";
import { storageFullPrecedesChoiceFailure, storageFullTranscriptCopy, TRANSCRIPT_STORAGE_FULL_CODE, transcriptionErrorCopy, voiceNoteTranscriptionFailureForCode } from "@/lib/voiceNotes/transcriptionErrors";
import { localTranscriptToSave, voiceNoteTitle, voiceNoteTranscriptState, VOICE_NOTE_SOURCE } from "@/lib/voiceNotes/voiceNoteStore";
import { PAGE_COLUMN, PageHeader } from "@/shell/PageHeader";
import { detailWhen, formatSpokenDuration } from "./formatters";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { DesktopWhisperStatus } from "./DesktopWhisperStatus";
import { TranscriptionStatus } from "../TranscriptionStatus";
import { TRANSCRIPTION_STATUS_COPY } from "../transcriptionStatusCopy";
import { OnDeviceNoteStatus } from "./OnDeviceNoteStatus";
import { privateRefusalCopy } from "@/capture/recorder/privateInstead";
import { TranscribeAction } from "./TranscribeAction";
import type { TranscribeActionProps } from "./TranscribeAction";
import { PendingTranscriberSwitcher } from "./PendingTranscriberSwitcher";
import { HowThisGotHere } from "./HowThisGotHere";
import { CalendarLinkChip } from "./CalendarLinkChip";
import type { CalendarLinkController } from "./useCalendarLink";
import { CombineActions } from "./combine/CombineActions";
import { CombinedSummary } from "./combine/CombinedSummary";
import type { CombineDetail } from "./combine/combinedView";
import { librarySourceLabel } from "./libraryKinds";
import { useWordFixApplier, useWordFixedSentences } from "@/lib/wordFixes/wordFixesStore";
import { TimestampedTranscript, type TranscriptGap } from "./TimestampedTranscript";
import { NameSuggestionsContext, SpeakerLabel, SpeakerNamesContext, SpeakerNamesStatus } from "./SpeakerLabel";
import { applySpeakerNames, NO_SPEAKER_NAMES, speakerDisplayName, type SpeakerNames } from "./speakerNames";
import { SPEAKER_NAMES_COPY } from "./speakerNamesCopy";
import type { NameSuggestionsController } from "./useNameSuggestions";
import type { SpeakerNamesController, SpeakerNamesDisplay } from "./useSpeakerNames";
import { TranscriptProvenanceNote } from "./TranscriptProvenanceNote";
import { hasPrivateCloudTimingProvenance, hasSegmentTimes, transcriptMarkdown } from "./transcriptSegments";
import type { TranscriptProvenance } from "@/lib/voiceNotes/voiceNoteCommits";
import type { LibraryItem } from "./LibraryRow";
import type { LibraryStatus } from "./LibraryListView";
import { LazySavedNote } from "./savedNote/LazySavedNote";
import { SAVED_NOTE_COPY } from "./savedNote/savedNoteCopy";
import type { SavedNoteStore } from "./savedNote/savedNoteStore";
import { NoteHeaderTitle } from "./rename/RecordingRename";
import { RowBadge } from "./RowBadge";

export type AudioLoad = (signal: AbortSignal, onProgress: (loadedBytes: number, totalBytes: number) => void) => Promise<Blob | string | null>;

/** A note's audio: loaded through the player (a Blob from the space, or the phone's file URL; `onPhone` marks a note still on this phone), or a native URL resolved on demand. */
export type NoteAudio = { load: AudioLoad; channels?: 1 | 2; onPhone?: true } | { localUrl: () => Promise<string>; channels?: 1 | 2 };

export function noteAudioPlayerProps(audio: NoteAudio): { load: AudioLoad; channels?: 1 | 2 } | { resolveUrl: () => Promise<string>; channels?: 1 | 2 } {
  return "load" in audio ? { load: audio.load, channels: audio.channels } : { resolveUrl: audio.localUrl, channels: audio.channels };
}

export interface NoteDetailViewProps {
  item: LibraryItem | null;
  /** The list's state, for a note opened before the list has answered. */
  listStatus: LibraryStatus;
  /** Undefined while it is read. */
  metadata: MeetingMetadataRead | undefined;
  transcript: TranscriptRead | undefined;
  /** Provenance from the commit paired with the selected transcript body; null falls back to row metadata. */
  transcriptProvenance?: TranscriptProvenance | null;
  /** The device copy, keyed by source_id, while the space copy has not arrived. */
  localTranscript?: LocalTranscript | null;
  localTranscriptRead?: "timeout" | "failed" | null;
  onLocalTranscriptRetry?: () => void;
  /** Where the note's audio comes from; null when it has none stored. */
  audio: NoteAudio | null;
  /** Private cloud transcription (voice notes in the phone app); absent elsewhere. */
  transcription?: VoiceNoteTranscriptionProps;
  activityView?: NotePipelineView;
  platform?: AppPlatform;
  /** Whether the Mac's after-stop Whisper job shows here; defaults to the final recorder in the Tauri shell. */
  desktopWhisper?: boolean;
  copyState: "idle" | "copied" | "failed";
  onCopy: () => void;
  onCopyWithTimestamps?: () => void;
  /** Reads again what did not load (the list, or this note). */
  onRetry: () => void;
  /** A screen of its own (compact), with Back; otherwise a pane beside the list. */
  pushed: boolean;
  onBack: () => void;
  /** A voice note opens as its editable note (a page, or a sheet on a phone) instead of this view. */
  savedNote?: { tcw: TinyCloudWeb; layout: "page" | "sheet"; store?: SavedNoteStore };
  activityControl?: ReactNode;
  shareControl?: ReactNode;
  /** Combine two captures of one meeting (TC-1152): the entry on a meeting, the actions on a combined one. */
  combine?: CombineDetail;
  onDeleteGranola?: () => void;
  onDeleteSource?: () => void;
  /** The note's speaker names (TC-2189); without them the labels stay as stored. */
  speakerNames?: SpeakerNamesDisplay | SpeakerNamesController;
  /** The note's suggested speaker names; without them none is shown and the menu has no "Suggest names". */
  nameSuggestions?: NameSuggestionsController;
  /** The note's calendar event; without it none is shown or offered. */
  calendarLink?: CalendarLinkController;
  /** The owner is sharing it (TC-3195): a "Shared" badge before the meta line. */
  shared?: boolean;
  /** Called after a pending recording's transcription method is switched. */
  onTranscriptionMethodChanged?: (method: TranscriberId) => void;
}

/**
 * Consecutive sentences of one speaker as one block. Speakers are told apart by the name shown for them (`names`), so
 * two labels given the same name ("Them 1" and "Them 2", both "Alex Example") read as one speaker. A block keeps the
 * label of its first sentence.
 */
export function transcriptBlocks(sentences: readonly FirefliesSentence[], names: SpeakerNames = NO_SPEAKER_NAMES): { speaker: string | null; text: string }[] {
  const blocks: { speaker: string | null; text: string }[] = [];
  for (const sentence of sentences) {
    const speaker = sentence.speaker_name ?? null;
    const last = blocks[blocks.length - 1];
    if (last && speakerDisplayName(names, last.speaker) === speakerDisplayName(names, speaker)) last.text = `${last.text} ${sentence.text}`;
    else blocks.push({ speaker, text: sentence.text });
  }
  return blocks;
}

export function noteMeta(item: LibraryItem): string {
  return [
    detailWhen(item.startedAt),
    item.durationSecs !== null ? formatSpokenDuration(item.durationSecs) : null,
    item.metadata?.capture === "pasted" ? "Pasted transcript" : librarySourceLabel(item.source),
  ]
    .filter((part): part is string => !!part)
    .join(" · ");
}

export function Frame(props: { title: string; pushed: boolean; onBack: () => void; activityControl?: ReactNode; children: ReactNode }) {
  return (
    <>
      {props.pushed && <PageHeader title={props.title} back={props.onBack} className={PAGE_COLUMN} trailing={props.activityControl} />}
      <div className={props.pushed ? `${PAGE_COLUMN} flex flex-col gap-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-1` : "flex flex-col gap-6 px-6 pb-8 pt-6 expanded:px-8"}>
        {!props.pushed && props.activityControl && <div className="flex justify-end">{props.activityControl}</div>}
        {props.children}
      </div>
    </>
  );
}

/**
 * Private storage-full: Manage storage first (web and desktop; the iOS and Android apps say where the plan is managed,
 * as plain text). Retry follows the committed transcript state.
 */
function StorageFullActions(props: Pick<TranscribeActionProps, "noteId" | "transcription" | "durationSecs"> & { privateAudioSource?: PrivateAudioSource; hasCommittedTranscript: boolean }) {
  const billingLinks = billingLinksAllowed(useContext(PlatformContext));
  return (
    <div className="flex flex-wrap items-center gap-2">
      {billingLinks
        ? <Button type="button" onClick={() => void openManageStorage()}>Manage storage</Button>
        : <p className="w-full text-meta text-muted-foreground">{NATIVE_PLAN_NOTE}</p>}
      <TranscribeAction noteId={props.noteId} transcription={props.transcription} durationSecs={props.durationSecs} privateAudioSource={props.privateAudioSource} rerun={props.hasCommittedTranscript} label="Transcribe again" />
    </div>
  );
}

/** Where a voice note's transcription stands, when it has no transcript; null when there is nothing to say or offer. */
export function VoiceNoteTranscriptionStatus(props: {
  item: LibraryItem;
  outcome: "none" | "pending" | "failed" | "skipped" | "transcribed" | "no_speech";
  errorCode?: string | null;
  transcription: VoiceNoteTranscriptionProps | undefined;
  privateAudioSource?: PrivateAudioSource;
  provider?: "private" | "powerful" | "unknown";
  hasCommittedTranscript?: boolean;
  recoveryNeeded?: boolean;
}) {
  const { item, transcription, privateAudioSource } = props;
  const provider = props.provider ?? "private";
  if (props.outcome === "no_speech") {
    return (
      <p data-testid="voice-note-no-speech" className="text-callout text-muted-foreground">
        No speech found
      </p>
    );
  }
  const refusal = transcription ? privateRefusal(transcription, item.durationSecs, null, privateAudioSource) : null;
  const job = transcription?.jobs.get(item.sourceId);
  // Saved just now; the reads have not caught up yet. Never offer Transcribe again meanwhile.
  if (job?.kind === "done") {
    return (
      <p data-testid="voice-note-transcription-done" className="text-callout text-muted-foreground">
        {job.outcome === "no_speech" ? "No speech found" : "Transcript saved."}
      </p>
    );
  }
  if (job?.kind === "active") {
    const status = job.status.kind === "delayed" && provider === "powerful" ? HOSTED_DELAYED_ROW : transcriptionStatusText(job.status);
    const providerStatus = provider === "powerful" ? status.replaceAll("Private transcription", "Powerful (AssemblyAI)").replaceAll("private cloud", "Powerful")
      : provider === "unknown" ? status.replaceAll("Private transcription", "transcription").replaceAll("private cloud", "the transcription service") : status;
    return (
      <p role="status" data-testid="voice-note-transcription-status" className="flex items-center gap-2 text-callout text-muted-foreground" title={job.status.kind === "processing" && job.status.completed !== null && job.status.total !== null && job.status.total > 0 ? "Recordings are transcribed in parts" : undefined}>
        <Loader2Icon className="size-4 shrink-0 motion-safe:animate-spin" aria-hidden /> {providerStatus}
      </p>
    );
  }
  if (job?.kind === "held") {
    return (
      <div className="flex flex-col gap-2" data-testid="voice-note-transcription-held">
        <p role="status" className="min-w-0 text-callout text-muted-foreground">{job.message}</p>
        <TranscribeAction noteId={item.sourceId} transcription={transcription} durationSecs={item.durationSecs} privateAudioSource={privateAudioSource} />
      </div>
    );
  }
  if (props.recoveryNeeded && (props.outcome === "pending" || props.outcome === "failed")) {
    return (
      <div className="flex flex-col gap-2" data-testid="voice-note-transcription-recovery">
        <p role="alert" className="min-w-0 text-callout text-destructive">Not transcribed</p>
        <TranscribeAction noteId={item.sourceId} transcription={transcription} durationSecs={item.durationSecs} privateAudioSource={privateAudioSource} label="Try again" recovery />
      </div>
    );
  }
  if (job?.kind === "failed") {
    const code = storageFullPrecedesChoiceFailure(props.outcome, props.errorCode, job.code)
      ? TRANSCRIPT_STORAGE_FULL_CODE : job.code;
    const failure = voiceNoteTranscriptionFailureForCode(code);
    const storageFull = code === TRANSCRIPT_STORAGE_FULL_CODE;
    return (
      <div className="flex flex-col gap-2" data-testid="voice-note-transcription-failed">
        <p role="alert" className="min-w-0 text-callout text-destructive">
          {storageFull ? storageFullTranscriptCopy(item.localAudioReady === true) : (transcriptionErrorCopy(code) ?? job.message)}
        </p>
        {job.reference && <ReferenceDetails reference={job.reference} />}
        {storageFull
          ? <StorageFullActions noteId={item.sourceId} transcription={transcription} durationSecs={item.durationSecs} privateAudioSource={privateAudioSource} hasCommittedTranscript={props.hasCommittedTranscript === true} />
          : job.retryable && failure.retryable && <TranscribeAction noteId={item.sourceId} transcription={transcription} durationSecs={item.durationSecs} privateAudioSource={privateAudioSource} label="Try again" />}
      </div>
    );
  }
  if (props.outcome === "failed") {
    const failure = voiceNoteTranscriptionFailureForCode(props.errorCode);
    const storageFull = failure.code === TRANSCRIPT_STORAGE_FULL_CODE;
    const canChoosePrivate = transcription?.availability === "available"
      || (transcription?.availability === "failed" && transcription.consented);
    return (
      <div className="flex flex-col gap-2" data-testid="voice-note-transcription-failed">
        <p role="alert" className="min-w-0 text-callout text-destructive">{storageFull ? storageFullTranscriptCopy(item.localAudioReady === true) : failure.message}</p>
        {storageFull
          ? <StorageFullActions noteId={item.sourceId} transcription={transcription} durationSecs={item.durationSecs} privateAudioSource={privateAudioSource} hasCommittedTranscript={props.hasCommittedTranscript === true} />
          : failure.retryable && (captureCapabilities().localTranscription || canChoosePrivate || transcription !== undefined)
            && <TranscribeAction noteId={item.sourceId} transcription={transcription} durationSecs={item.durationSecs} privateAudioSource={privateAudioSource} label="Try again" />}
      </div>
    );
  }

  // Local needs the phone's engine; Private needs an available (or checkable) cloud service.
  const localCapable = captureCapabilities().localTranscription;
  const choosable = transcription?.availability === "available" || (transcription?.availability === "failed" && transcription.consented);
  const pendingWithoutLiveJob = props.outcome === "pending" && (job === undefined || job.kind === "blocked");
  if (pendingWithoutLiveJob && props.provider === "private" && !item.onPhone
    && !localCapable && transcription?.availability !== "available") {
    return (
      <div className="flex flex-col gap-2" data-testid="voice-note-private-unavailable">
        <p className="text-callout text-muted-foreground">
          {transcription?.availability === "failed"
            ? "Private cloud isn’t reachable — we’ll retry."
            : "Private cloud availability is being checked — we’ll retry."}
        </p>
        {transcription?.consented
          && <TranscribeAction noteId={item.sourceId} transcription={transcription} durationSecs={item.durationSecs} privateAudioSource={privateAudioSource} />}
      </div>
    );
  }
  if (!localCapable && !choosable) return null;
  if (refusal?.kind === "browser-wav-too-large") {
    return (
      <div className="flex flex-col gap-2">
        <TranscribeAction noteId={item.sourceId} transcription={transcription} durationSecs={item.durationSecs} privateAudioSource={privateAudioSource} />
      </div>
    );
  }
  if (!localCapable && transcription) {
    if (refusal?.kind === "unknown") {
      // Limits unknown: no Private offer, but the recheck stays so the limits can come back.
      return (
        <div className="flex flex-col gap-2" data-testid="voice-note-transcription-limits-unknown">
          <p className="text-callout text-muted-foreground">
            Private&apos;s limits aren’t available right now. Try again later.
          </p>
          <Button type="button" variant="outline" size="sm" onClick={() => void transcription.onRecheck()}>Check again</Button>
        </div>
      );
    }
    if (refusal?.kind === "duration") {
      return (
        <p className="text-callout text-muted-foreground" data-testid="voice-note-transcription-over-limit">
          {privateRefusalCopy(refusal)}
        </p>
      );
    }
  }
  return (
    <div className="flex flex-col gap-2">
      <p className="text-callout text-muted-foreground">
        {props.outcome === "skipped" ? "Transcription skipped" : "Not transcribed"}
      </p>
      <TranscribeAction noteId={item.sourceId} transcription={transcription} durationSecs={item.durationSecs} privateAudioSource={privateAudioSource} />
    </div>
  );
}

function ReferenceDetails({ reference }: { reference: string }) {
  const [result, setResult] = useState<"copied" | "failed" | null>(null);
  return <div className="flex flex-wrap items-center gap-2 text-callout text-muted-foreground"><span>Reference: {reference}</span><button type="button" className="min-h-11 text-primary" onClick={() => { if (!navigator.clipboard) { setResult("failed"); return; } void navigator.clipboard.writeText(reference).then(() => setResult("copied"), () => setResult("failed")); }}>Copy details</button>{result && <span role={result === "failed" ? "alert" : "status"}>{result === "copied" ? "Details copied." : "Couldn't copy details."}</span>}</div>;
}

/**
 * What the Transcript section says while the note's pipeline (the stepper above it) is not done: the transcript step's
 * own words, or where it will appear. The current step's caption and cause are already in the stepper, so then it
 * only says where the transcript will show. Null when the step is done or skipped, and the plain states stand.
 */
export function transcriptStepLine(pipeline: NotePipeline, route?: PipelineRoute): string | null {
  const step = pipeline.steps.find((candidate) => candidate.key === "transcript");
  if (step === undefined || step.state === "done" || step.state === "skipped") return null;
  if (step.state === "waiting" && (step.caption?.startsWith("Queued for ") || step.caption?.startsWith("In the queue"))) return step.caption;
  if (pipeline.current === "transcript") return SAVED_NOTE_COPY.transcriptHere;
  // An on-device transcript is made on this device: it never waits for the space.
  return step.blocker?.cause ?? step.caption ?? (route === "on-device" ? LOCAL_COPY.notStarted : SAVED_NOTE_COPY.transcriptAfterSpace);
}

function pendingTranscriberId(
  view: NotePipelineView | null | undefined,
  optionsTranscriber: string | undefined,
  provider: "private" | "powerful" | "unknown",
  outcome: "none" | "pending" | "failed" | "skipped" | "transcribed" | "no_speech",
): TranscriberId {
  if (view?.route === "on-device" || view?.provider === "local") return "on-device";
  if (view?.route === "off" || view?.provider === "off") return "off";
  if (view?.provider === "powerful") return "assemblyai";
  if (view?.provider === "private") return "private-cloud";
  if (
    optionsTranscriber === "off"
    || optionsTranscriber === "on-device"
    || optionsTranscriber === "private-cloud"
    || optionsTranscriber === "assemblyai"
  ) {
    return optionsTranscriber;
  }
  if (provider === "powerful") return "assemblyai";
  if (provider === "private") return "private-cloud";
  if (outcome === "skipped") return "off";
  return captureCapabilities().localTranscription ? "on-device" : "private-cloud";
}

/** A voice note with no transcript yet: where its pipeline stands, else what the phone says about its on-device transcription, else where private cloud stands, else "No transcript.". */
function NoTranscript(props: {
  item: LibraryItem;
  metadata: MeetingMetadataRead;
  transcription: VoiceNoteTranscriptionProps | undefined;
  hasCommittedTranscript: boolean;
  onTranscriptionMethodChanged?: (method: TranscriberId) => void;
}) {
  const outcome = voiceNoteTranscriptState(props.metadata.status === "ok" ? props.metadata.metadata : null).status;
  const errorCode = props.metadata.status === "ok" && typeof props.metadata.metadata.transcription_error_code === "string"
    ? props.metadata.metadata.transcription_error_code
    : null;
  const privateAudioSource = privateAudioSourceFromMetadata(props.metadata.status === "ok" ? props.metadata.metadata : null);
  const view = useContext(NotePipelineContext);
  const capture = props.metadata.status === "ok" ? props.metadata.metadata.capture : null;
  const options = capture && typeof capture === "object" ? (capture as { options?: { transcriber?: string } }).options : null;
  const provider = view?.provider === "powerful" || options?.transcriber === "assemblyai" ? "powerful" : view?.provider === "private" || options?.transcriber === "private-cloud" ? "private" : "unknown";
  const currentMethod = pendingTranscriberId(view, options?.transcriber, provider, outcome);
  const job = props.transcription?.jobs.get(props.item.sourceId);
  const recoveryNeeded = props.metadata.status === "ok"
    && (props.metadata.metadata.transcription_recovery_state === "needs_attention"
      || props.metadata.metadata.transcription_recovery_state === "deferred")
    && rowHasCommittedAudio(props.metadata.metadata)
    && (outcome === "pending" || outcome === "failed")
    && job?.kind !== "active" && job?.kind !== "done"
    && view?.input?.transcript.onDevice?.stt?.state !== "queued"
    && view?.input?.transcript.onDevice?.stt?.state !== "running";
  const stepperShown = view !== null && !view.pipeline.done;
  const line = !stepperShown || outcome === "no_speech" ? null : transcriptStepLine(view.pipeline, view.route);
  const switcher = outcome === "no_speech" || job?.kind === "done" ? null : (
    <PendingTranscriberSwitcher
      noteId={props.item.sourceId}
      current={currentMethod}
      onPhone={props.item.onPhone === true}
      durationSecs={props.item.durationSecs}
      privateAudioSource={privateAudioSource}
      transcription={props.transcription}
      onSwitched={props.onTranscriptionMethodChanged}
    />
  );
  // The phone is making this note's transcript and the stepper says where that stands. The private route's "Not transcribed"
  // and Transcribe would contradict it, so they are not offered; only the pipeline's own actions are.
  const onPhoneRoute = stepperShown && view.route === "on-device" && outcome !== "no_speech";
  if (line !== null || onPhoneRoute) {
    // The stepper above says what is happening and offers its action; what is left here adds something it does not.
    // A private-cloud note the stepper still waits on (its hand-over is on its way) is spoken for by the stepper; once the
    // stepper skips the transcript step nothing will start one, and the Transcribe action below stands.
    const privateComing = stepperShown && line !== null && view.route === "private-cloud" && job === undefined;
    const stepperCovers = !recoveryNeeded && (onPhoneRoute || privateComing || job?.kind === "active" || job?.kind === "failed");
    const status = stepperCovers ? null : VoiceNoteTranscriptionStatus({ item: props.item, outcome, errorCode, transcription: props.transcription, privateAudioSource, provider, hasCommittedTranscript: props.hasCommittedTranscript, recoveryNeeded });
    // "Will appear here" would sit beside a Transcribe action that says it won't unless asked.
    const shownLine = status !== null && line === SAVED_NOTE_COPY.transcriptHere ? null : line;
    return (
      <div className="flex flex-col gap-2">
        {shownLine !== null && <p className="text-callout text-muted-foreground" data-testid="note-transcript-pipeline">{shownLine}</p>}
        {status}
        <OnDeviceNoteStatus noteId={props.item.sourceId} fallback={null} transcription={props.transcription} durationSecs={props.item.durationSecs} privateAudioSource={privateAudioSource} stepperShown />
        {switcher}
      </div>
    );
  }
  // A plain function of its props (no hooks), so its "nothing to say" is known here.
  const status = VoiceNoteTranscriptionStatus({ item: props.item, outcome, errorCode, transcription: props.transcription, privateAudioSource, provider, hasCommittedTranscript: props.hasCommittedTranscript, recoveryNeeded }) ?? (
    <p className="text-callout text-muted-foreground" data-testid={props.item.onPhone ? "note-transcript-on-phone" : undefined}>
      {props.item.onPhone ? "No transcript yet. It shows here once this note is saved to your space." : "No transcript."}
    </p>
  );
  if (outcome === "no_speech") return status;
  const showPendingSwitcher = props.item.onPhone === true || job?.kind === "active" || job?.kind === "blocked";
  const onDevice = <OnDeviceNoteStatus noteId={props.item.sourceId} fallback={status} transcription={props.transcription} durationSecs={props.item.durationSecs} privateAudioSource={privateAudioSource} />;
  if (!showPendingSwitcher || switcher === null) return onDevice;
  return (
    <div className="flex flex-col gap-2">
      {onDevice}
      {switcher}
    </div>
  );
}

/** The transcript text a voice note's row carries (`transcript_text`), for when its body can't be read. */
function savedText(metadata: MeetingMetadataRead): string | null {
  const text = metadata.status === "ok" ? metadata.metadata.transcript_text : null;
  return typeof text === "string" && text.trim().length > 0 ? text.trim() : null;
}

export function Transcript(props: NoteDetailViewProps & { item: LibraryItem }) {
  const transcribeJob = props.activityView && props.platform
    ? activityForNote(props.activityView, props.platform).find((job) => job.kind === "transcribe") : undefined;
  const [exportError, setExportError] = useState(false);
  const { item, transcript, metadata } = props;
  const voiceNote = item.source === VOICE_NOTE_SOURCE;
  const spaceNoSpeech = metadata?.status === "ok" && metadata.metadata.transcription_outcome === "no_speech";
  const local = voiceNote && !spaceNoSpeech && props.localTranscript?.noteId === item.sourceId ? props.localTranscript : null;
  const localSyncPending = props.activityView?.input?.transcript.onDevice?.sync?.state === "syncing" && local?.outcome === "transcribed";
  const remoteSentences = transcript?.status === "ok" ? transcript.sentences : [];
  const spaceReadFailed = remoteSentences.length === 0 && local !== null &&
    (transcript?.status === "failed" || metadata?.status === "failed");
  const isPrivateCloud = remoteSentences.length > 0
    && hasPrivateCloudTimingProvenance(metadata?.status === "ok" ? metadata.metadata : null, props.transcriptProvenance);
  // The user's word fixes (TC-2199) are shown on the stored sentences; every use below, copy and export included, sees them.
  const applyWordFixes = useWordFixApplier();
  const sentences = useWordFixedSentences(localSyncPending && local ? localTranscriptToSave(local).sentences : remoteSentences.length > 0 ? remoteSentences
    : local?.outcome === "transcribed" ? localTranscriptToSave(local).sentences : []);
  const pastedStored = item.metadata?.capture === "pasted" && metadata?.status === "ok"
    && typeof metadata.metadata.transcript_text === "string" ? metadata.metadata.transcript_text : null;
  const pastedText = pastedStored === null ? null : applyWordFixes(pastedStored);
  const fallbackSavedText = sentences.length === 0 && pastedText === null && voiceNote && metadata?.status === "ok"
    ? savedText(metadata)
    : null;
  const canCopyText = sentences.length > 0 || (pastedText !== null && pastedText.trim().length > 0) || fallbackSavedText !== null;
  const shownLocal = localSyncPending || remoteSentences.length === 0 ? local : null;
  const shownProvider = shownLocal ? shownLocal.engine
    : props.transcriptProvenance?.provider ?? (metadata?.status === "ok" ? metadata.metadata.transcript_provider : null);
  // AssemblyAI letters its speakers ("Speaker A", assemblyAiSpeakerName) afresh for every note; channel rows keep their own names.
  const perNoteSpeakers = shownProvider === "assemblyai"
    && sentences.some((sentence) => sentence.channel === undefined && /^Speaker [A-Z]+$/.test(sentence.speaker_name ?? ""));
  const savedGaps = metadata?.status === "ok" ? metadata.metadata.gaps : null;
  const gaps = Array.isArray(savedGaps) ? savedGaps.filter((gap): gap is TranscriptGap =>
    gap !== null && typeof gap === "object" && Number.isFinite(gap.start) && Number.isFinite(gap.end)
    && gap.start >= 0 && gap.end > gap.start && (gap.speaker_name === null || typeof gap.speaker_name === "string")) : [];
  const timed = hasSegmentTimes(sentences, isPrivateCloud);
  const exportMarkdown = async () => {
    const markdown = transcriptMarkdown(item.title ?? "Voice note", item.startedAt, applySpeakerNames(sentences, props.speakerNames?.names ?? NO_SPEAKER_NAMES), isPrivateCloud);
    const filename = `${(item.title ?? "Voice note").replaceAll(/[^\w -]/g, "").trim() || "voice-note"}.md`;
    setExportError(false);
    try {
      if ((appPlatform() === "ios" || appPlatform() === "android") && navigator.share) {
        await navigator.share({ files: [new File([markdown], filename, { type: "text/markdown" })], title: item.title ?? "Voice note" });
        return;
      }
      const url = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) setExportError(true);
    }
  };
  const committedOutcome = voiceNote && props.transcriptProvenance !== null && props.transcriptProvenance !== undefined
    && metadata?.status === "ok"
    && (metadata.metadata.transcription_outcome === "transcribed" || metadata.metadata.transcription_outcome === "no_speech");
  const rerunJob = props.transcription?.jobs.get(item.sourceId);
  const speakerNames = props.speakerNames?.names ?? NO_SPEAKER_NAMES;
  const namedGaps = applySpeakerNames(gaps, speakerNames);
  const suggestNames = props.nameSuggestions?.suggest ?? null;
  // The page without times: its blocks, and each speaker's first one (where a suggested name shows).
  const blocks = timed || gaps.length > 0 ? [] : transcriptBlocks(sentences, speakerNames);
  const firstBlockOf = new Map<string, number>();
  blocks.forEach((block, index) => { if (block.speaker !== null && !firstBlockOf.has(block.speaker)) firstBlockOf.set(block.speaker, index); });
  return (
    <SpeakerNamesContext.Provider value={props.speakerNames}>
    <NameSuggestionsContext.Provider value={props.nameSuggestions}>
    <section aria-labelledby="note-transcript" data-testid="note-transcript" className="flex flex-col gap-3">
      <div className="flex min-h-11 flex-wrap items-center gap-x-3">
        <h2 id="note-transcript" className="flex-1 text-headline">
          Transcript
        </h2>
        {canCopyText && (
          <div className="flex items-center gap-1">
            <Button type="button" variant="ghost" onClick={props.onCopy} data-testid="note-copy">
              {props.copyState === "copied" ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
              {props.copyState === "copied" ? "Copied" : "Copy"}
            </Button>
            {sentences.length > 0 && (timed || suggestNames !== null) && <details className="relative">
              <summary className="flex min-h-11 cursor-pointer items-center rounded-md px-2 text-meta hover:bg-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring" aria-label="Transcript copy and export options">▾</summary>
              <div className="absolute right-0 z-10 min-w-48 rounded-md border bg-popover p-1 shadow-sm">
                <button type="button" className="block min-h-11 w-full rounded-sm px-3 py-2 text-left text-meta hover:bg-accent" onClick={props.onCopy}>Copy text</button>
                {timed && props.onCopyWithTimestamps && <button type="button" className="block min-h-11 w-full rounded-sm px-3 py-2 text-left text-meta hover:bg-accent" onClick={props.onCopyWithTimestamps}>Copy with timestamps</button>}
                {timed && <button type="button" className="block min-h-11 w-full rounded-sm px-3 py-2 text-left text-meta hover:bg-accent" onClick={() => void exportMarkdown()}>Export as Markdown</button>}
                {suggestNames !== null && <button type="button" data-testid="note-suggest-names" className="block min-h-11 w-full rounded-sm px-3 py-2 text-left text-meta hover:bg-accent"
                  // The run shows nothing while it goes, so the menu closes to answer the tap.
                  onClick={(event) => { suggestNames(); event.currentTarget.closest("details")?.removeAttribute("open"); }}>
                  {props.nameSuggestions?.local ? SPEAKER_NAMES_COPY.suggestLocal : SPEAKER_NAMES_COPY.suggestNames}</button>}
              </div>
            </details>}
          </div>
        )}
      </div>
      {props.copyState === "failed" && (
        <p role="alert" className="text-meta text-destructive">
          Couldn’t copy. Select the text and copy it instead.
        </p>
      )}
      {exportError && <p role="alert" className="text-meta text-destructive">Couldn’t export the transcript. Try again.</p>}
      <span className="sr-only" aria-live="polite" aria-atomic="true">
        {props.copyState === "copied" ? "Transcript copied to clipboard" : ""}
      </span>
      {pastedText !== null ? <p className="max-w-[68ch] whitespace-pre-wrap break-words text-body select-text">{pastedText}</p>
      : sentences.length > 0 || gaps.length > 0 ? (
        <div className="flex max-w-[68ch] flex-col gap-4 [-webkit-touch-callout:default] select-text">
          {localSyncPending && <p className="text-callout text-muted-foreground">Saved on {deviceName(props.platform ?? "web")} · syncing to your TinyCloud space</p>}
          {spaceReadFailed && <div className="flex flex-wrap items-center gap-2" data-testid="note-transcript-local-space-error">
            <p className="text-callout text-muted-foreground">On this device · Couldn’t check your space.</p>
            <Button type="button" variant="outline" onClick={props.onRetry}>Try again</Button>
          </div>}
          <SpeakerNamesStatus />
          <TranscriptProvenanceNote sentences={sentences} />
          {timed || gaps.length > 0 ? <TimestampedTranscript gaps={namedGaps} sentences={sentences} hasAudio={props.audio !== null} isPrivateCloud={isPrivateCloud} /> : blocks.map((block, index) => (
            <div key={index}>
              {block.speaker && <SpeakerLabel original={block.speaker} firstOfSpeaker={firstBlockOf.get(block.speaker) === index} />}
              <p className="whitespace-pre-wrap break-words text-body">{block.text}</p>
            </div>
          ))}
          {perNoteSpeakers && <p className="text-meta text-muted-foreground">
            AssemblyAI’s speaker labels apply within this note only. The same label in another note may be a different person.
          </p>}
        </div>
      ) : spaceNoSpeech || local?.outcome === "no_speech" ? (
        <div className="flex flex-col gap-2">
          {spaceReadFailed && <div className="flex flex-wrap items-center gap-2" data-testid="note-transcript-local-space-error">
            <p className="text-callout text-muted-foreground">On this device · Couldn’t check your space.</p>
            <Button type="button" variant="outline" onClick={props.onRetry}>Try again</Button>
          </div>}
          <p data-testid="voice-note-no-speech" className="text-callout text-muted-foreground">No speech found</p>
        </div>
      ) : transcript === undefined ? (
        <div role="status">
          <span className="sr-only">Loading the transcript…</span>
          <Skeleton lines={4} />
        </div>
      ) : transcript.status === "failed" ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2" data-testid="note-transcript-failed">
          <p className="text-callout text-muted-foreground">Couldn’t load the transcript.</p>
          <Button type="button" variant="outline" onClick={props.onRetry}>
            <RefreshCwIcon aria-hidden /> Try again
          </Button>
        </div>
      ) : voiceNote && transcribeJob && !(transcribeJob.state === "needs-attention" && metadata?.status === "ok" && metadata.metadata.transcription_recovery_state === "needs_attention") ? (
        <div className="flex flex-col gap-2">
          <fieldset disabled={props.activityView?.actionPending} className="min-w-0">
            <TranscriptionStatus job={transcribeJob} durationSecs={item.durationSecs} />
          </fieldset>
          <PendingTranscriberSwitcher
            noteId={item.sourceId}
            current={pendingTranscriberId(
              props.activityView,
              metadata?.status === "ok" && metadata.metadata.capture && typeof metadata.metadata.capture === "object"
                ? (metadata.metadata.capture as { options?: { transcriber?: string } }).options?.transcriber
                : undefined,
              props.activityView?.provider === "powerful" ? "powerful" : props.activityView?.provider === "private" ? "private" : "unknown",
              voiceNoteTranscriptState(metadata?.status === "ok" ? metadata.metadata : null).status,
            )}
            onPhone={item.onPhone === true}
            durationSecs={item.durationSecs}
            privateAudioSource={privateAudioSourceFromMetadata(metadata?.status === "ok" ? metadata.metadata : null)}
            transcription={props.transcription}
            onSwitched={props.onTranscriptionMethodChanged}
          />
        </div>
      ) : voiceNote ? (
        metadata === undefined ? (
          <Skeleton lines={1} className="w-40" />
        ) : metadata.status === "failed" ? (
          // Unknown whether it was transcribed (or had no speech): nothing is offered until the read lands.
          <p className="text-callout text-muted-foreground" data-testid="voice-note-transcript-unknown">
            Couldn’t check this note’s transcript.
          </p>
        ) : savedText(metadata) ? (
          // Marked transcribed, its transcript body missing: the text the row carries.
          <p className="max-w-[68ch] whitespace-pre-wrap break-words text-body select-text" data-testid="voice-note-transcript-text">
            {applyWordFixes(savedText(metadata) ?? "")}
          </p>
        ) : metadata.status === "ok" && metadata.metadata.transcription_outcome === "transcribed" ? (
          <div className="flex flex-wrap items-center gap-3" data-testid="voice-note-transcript-missing">
            <p className="text-callout text-muted-foreground">Couldn’t load this note’s full transcript.</p>
            <Button type="button" variant="outline" onClick={props.onRetry}>Try again</Button>
          </div>
        ) : metadata.status === "ok" && (metadata.metadata.audio as { stored?: unknown } | undefined)?.stored === false && !props.audio ? (
          <div role="status" className="w-full max-w-[68ch] rounded-xl bg-surface-2 p-3 text-callout text-foreground" data-testid="voice-note-audio-elsewhere">
            {TRANSCRIPTION_STATUS_COPY.audioNotOnDevice}
          </div>
        ) : (
          <DesktopWhisperStatus
            noteId={item.sourceId}
            durationSecs={item.durationSecs}
            enabled={props.desktopWhisper}
            localRead={props.localTranscript === undefined ? "loading" : props.localTranscriptRead ?? "missing"}
            onReadRetry={props.onLocalTranscriptRetry}
            fallback={<NoTranscript item={item} metadata={metadata} transcription={props.transcription} hasCommittedTranscript={props.transcriptProvenance != null} onTranscriptionMethodChanged={props.onTranscriptionMethodChanged} />}
          />
        )
      ) : (
        <p className="text-callout text-muted-foreground" data-testid="note-transcript-absent">
          No transcript stored yet.
        </p>
      )}
      {committedOutcome && (
        <div className="flex flex-col gap-2" data-testid="voice-note-transcription-rerun">
          {rerunJob?.kind === "active" && (
            <p role="status" className="flex items-center gap-2 text-callout text-muted-foreground">
              <Loader2Icon className="size-4 shrink-0 motion-safe:animate-spin" aria-hidden /> {transcriptionStatusText(rerunJob.status)}
            </p>
          )}
          {rerunJob?.kind === "failed" && (
            <p role="alert" className="text-callout text-destructive" data-testid="voice-note-rerun-failed">
              {rerunJob.message}{rerunJob.reference && <span className="text-muted-foreground"> Reference: {rerunJob.reference}</span>}
            </p>
          )}
          <OnDeviceNoteStatus noteId={item.sourceId} fallback={null} transcription={props.transcription}
            durationSecs={item.durationSecs} rerunOnly />
          <DesktopWhisperStatus noteId={item.sourceId} fallback={null} enabled={props.desktopWhisper} rerunOnly />
          {rerunJob?.kind !== "active" && (
            <TranscribeAction noteId={item.sourceId} transcription={props.transcription} durationSecs={item.durationSecs}
              rerun label={rerunJob?.kind === "failed" ? "Try again" : "Transcribe again…"} />
          )}
        </div>
      )}
    </section>
    </NameSuggestionsContext.Provider>
    </SpeakerNamesContext.Provider>
  );
}

export function NoteDetailView(props: NoteDetailViewProps) {
  return <NotePlaybackProvider><NoteDetailViewContent {...props} /></NotePlaybackProvider>;
}

export function NotePlaybackProvider({ children }: { children: ReactNode }) {
  const [seek, setSeek] = useState<{ seconds: number; nonce: number } | null>(null);
  const [clock, setClock] = useState({ elapsed: 0, playing: false });
  return <NotePlaybackContext.Provider value={{ seek, playFrom: (seconds) => setSeek((current) => ({ seconds, nonce: (current?.nonce ?? 0) + 1 })),
    elapsed: clock.elapsed, playing: clock.playing, onClock: (elapsed, playing) => setClock((current) =>
      current.elapsed === elapsed && current.playing === playing ? current : { elapsed, playing }) }}>
    {children}
  </NotePlaybackContext.Provider>;
}

function NoteDetailViewContent(props: NoteDetailViewProps) {
  const { item, metadata } = props;
  const activityJobs = props.activityView && props.platform ? activityForNote(props.activityView, props.platform) : [];
  // The Transcript fallback owns the durable failure's explanation and retry action.
  // Where the transcript will appear carries the transcription status; the header keeps the rest.
  const transcriptShown = (props.transcript?.status === "ok" && props.transcript.sentences.length > 0) || props.localTranscript?.noteId === item?.sourceId;
  const transcriptStatusBelow = !transcriptShown && activityJobs.some((job) => job.kind === "transcribe");
  const statusJobs = transcriptStatusBelow ? activityJobs.filter((job) => job.kind !== "transcribe") : activityJobs;
  const activityStatus = noteStatus(statusJobs, transcriptStatusBelow ? undefined : props.activityView?.pipeline, false);
  const activityRetry = statusJobs.find((job) => job.retry)?.retry;
  if (item === null) {
    return (
      <Frame title="Note" pushed={props.pushed} onBack={props.onBack}>
        {props.listStatus === "loading" ? (
          <div role="status" data-testid="note-loading" className="flex flex-col gap-4">
            <span className="sr-only">Loading the note…</span>
            <Skeleton lines={2} className="max-w-sm" />
            <Skeleton lines={5} />
          </div>
        ) : props.listStatus === "failed" ? (
          <Empty
            data-testid="note-failed"
            title="Couldn’t load this note."
            description="Check your connection, then try again."
            action={
              <Button type="button" variant="outline" onClick={props.onRetry}>
                <RefreshCwIcon aria-hidden /> Try again
              </Button>
            }
          />
        ) : (
          <Empty data-testid="note-absent" title="This note isn’t in your Library." description="It may have been removed from your space." />
        )}
      </Frame>
    );
  }

  if (props.savedNote && item.source === VOICE_NOTE_SOURCE && item.metadata?.capture !== "pasted") {
    return (
      <LazySavedNote
        // The recording, so the sheet stays open when its stand-in becomes the space's row.
        key={item.sourceId}
        item={item}
        metadata={metadata}
        audio={props.audio}
        tcw={props.savedNote.tcw}
        store={props.savedNote.store}
        layout={props.savedNote.layout}
        onBack={props.onBack}
        // The saved note's own header is not this view's: the calendar event sits over the Transcript.
        transcript={<><CalendarLinkChip calendarLink={props.calendarLink} /><Transcript {...props} item={item} /></>}
        activityControl={props.activityControl}
        shareControl={props.shareControl}
        footer={item.onPhone ? undefined : <HowThisGotHere source={item.source} read={metadata} onRetry={props.onRetry} />}
      />
    );
  }

  const title = item.title ?? (item.source === VOICE_NOTE_SOURCE ? voiceNoteTitle(Date.parse(item.startedAt ?? "") || Date.now()) : "Untitled");
  const meta = metadata?.status === "ok" ? metadata.metadata : null;
  const audioKept = (meta?.audio as { stored?: unknown } | undefined)?.stored === true;
  return (
    <Frame title={title} pushed={props.pushed} onBack={props.onBack} activityControl={props.shareControl ? <>{props.activityControl}{props.shareControl}</> : props.activityControl}>
      <header className="flex flex-col gap-1" data-testid="note-detail" data-note-id={item.id}>
        <NoteHeaderTitle item={item} title={title} pushed={props.pushed} meta={props.shared ? <><RowBadge>Shared</RowBadge> {noteMeta(item)}</> : noteMeta(item)} />
        <CalendarLinkChip calendarLink={props.calendarLink} />
        {activityStatus && <div className="flex flex-wrap items-center gap-3" data-testid="note-detail-status"><p className={activityStatus.startsWith("Needs attention") ? "text-callout text-amber-700 dark:text-amber-300" : "text-callout text-muted-foreground"}>{activityStatus}</p>{statusJobs.flatMap((job) => job.action ? [job.action] : []).map((action, index) => <button key={`${action.label}:${index}`} type="button" className="min-h-11 text-callout text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={action.run}>{action.label}</button>)}{!statusJobs.some((job) => job.action) && activityRetry && <button type="button" className="min-h-11 text-callout text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={activityRetry}>Try again</button>}</div>}
        {props.activityView?.actionPending && <p role="status">Working…</p>}
        {props.activityView?.actionError && <p role="alert" className="text-callout text-destructive">{props.activityView.actionError}</p>}
        <CombineActions combine={props.combine} />
        {item.source === "granola" && props.onDeleteGranola && <div className="pt-2"><Button type="button" variant="outline" className="text-destructive" onClick={props.onDeleteGranola} data-testid="granola-delete"><Trash2Icon aria-hidden /> Delete meeting</Button></div>}
        {(item.source === "fireflies" || item.source === "google-meet") && props.onDeleteSource && <div className="pt-2"><Button type="button" variant="outline" className="text-destructive" onClick={props.onDeleteSource} data-testid="source-delete"><Trash2Icon aria-hidden /> Delete meeting</Button></div>}
      </header>
      {props.audio ? (
        <MeetingAudioPlayer key={`${item.source}:${item.sourceId}`} {...noteAudioPlayerProps(props.audio)} durationSecs={item.durationSecs}
          channels={(meta?.capture as { channels?: number } | undefined)?.channels === 2 || props.audio.channels === 2 ? 2 : 1} />
      ) : item.source === VOICE_NOTE_SOURCE && meta && Object.keys(meta).length === 0 ? (
        <p role="status" className="text-callout text-muted-foreground" data-testid="voice-note-saving-from-phone">
          Saving from {deviceName(props.platform)}…
        </p>
      ) : item.source === UPLOAD_MEETING_SOURCE && metadata?.status === "ok" && !audioKept ? (
        <p className="text-callout text-muted-foreground" data-testid="note-audio-missing">
          Only the transcript was saved; the audio wasn’t stored.
        </p>
      ) : null}
      {props.combine?.combined?.summary && <CombinedSummary summary={props.combine.combined.summary} onRetry={props.combine.combined.onRetrySummary} />}
      {!item.onPhone && <HowThisGotHere source={item.source} read={metadata} onRetry={props.onRetry} members={props.combine?.combined?.members} />}
      <Transcript {...props} item={item} />
    </Frame>
  );
}
