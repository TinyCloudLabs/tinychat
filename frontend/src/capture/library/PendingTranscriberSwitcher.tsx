import { useContext, useEffect, useId, useState, useSyncExternalStore } from "react";
import { ChevronDownIcon, Loader2Icon } from "lucide-react";

import { HowItWorksLink } from "@/components/ui/how-it-works-link";
import { PlatformContext } from "@/lib/platform";
import { cn } from "@/lib/utils";
import {
  POWERFUL_CONSENT_ACTION,
  POWERFUL_CONSENT_BODY,
  POWERFUL_CONSENT_TITLE,
  PRIVATE_CONSENT_ACTION,
  PRIVATE_CONSENT_TITLE,
  TRANSCRIBER_NAME,
  privateConsentBody,
  privateConsentDevice,
} from "@/capture/recorder/final/finalCopy";
import { PowerfulConsentDescription } from "@/capture/recorder/final/PowerfulConsentDescription";
import {
  availablePendingMethods,
  pendingMethodNeedsConsent,
  switchPendingTranscription,
  type PendingSwitchContext,
} from "@/capture/recorder/switchPendingTranscription";
import type { PrivateAudioSource, VoiceNoteTranscriptionProps } from "@/capture/recorder/transcriptionProps";
import { captureCapabilities } from "@/lib/voiceNotes/captureEngine";
import { VoiceNotes, type TranscriberId } from "@/lib/voiceNotes/nativeVoiceNotes";
import { pendingStore } from "@/lib/voiceNotes/recorderSaves";

const EDGE = "shadow-[inset_0_0_0_1px_var(--gedge,hsl(var(--input)))]";
const CONTROL = "h-[var(--tc-control-height-sm)] min-h-9 rounded-full text-sm font-semibold";
const CHIP = "relative inline-flex h-7 items-center gap-1 rounded-full pl-3 pr-2 text-sm font-medium text-[color:var(--dim,hsl(var(--muted-foreground)))]";

export interface PendingTranscriberSwitcherProps {
  noteId: string;
  /** Current transcription method inferred from the note's pipeline/metadata. */
  current: TranscriberId;
  /** True while the recording is still waiting to finish saving to the space. */
  onPhone: boolean;
  durationSecs: number | null;
  privateAudioSource?: PrivateAudioSource;
  transcription?: VoiceNoteTranscriptionProps;
  /** Called after a successful switch so surfaces outside pendingStore can refresh. */
  onSwitched?: (method: TranscriberId) => void;
  className?: string;
}

/**
 * Compact method switcher for pending recordings (still uploading, queued, waiting, or running).
 * Stops the previous engine cleanly before updating the native sidecar and starting the next one.
 */
export function PendingTranscriberSwitcher(props: PendingTranscriberSwitcherProps) {
  const { noteId, current, onPhone, durationSecs, privateAudioSource, transcription, onSwitched, className } = props;
  const platform = useContext(PlatformContext);
  const selectId = useId();
  const pending = useSyncExternalStore(pendingStore.subscribe, pendingStore.snapshot, pendingStore.snapshot);
  const pendingEntry = pending.notes?.find((entry) => entry.id === noteId);

  const caps = captureCapabilities();
  const supportsLocal = caps.localTranscription || caps.desktopWhisper;
  const [probedLocal, setProbedLocal] = useState<{
    id: string;
    hasLocal: boolean;
    transcriber: TranscriberId | null;
    sizeBytes: number | null;
  } | null>(null);

  useEffect(() => {
    if (!supportsLocal) return;
    let alive = true;
    void VoiceNotes.listPending().then(
      ({ recordings }) => {
        if (!alive) return;
        const found = recordings.find((candidate) => candidate.id === noteId);
        setProbedLocal({
          id: noteId,
          hasLocal: found !== undefined,
          transcriber: found?.options?.transcriber ?? null,
          sizeBytes: found?.sizeBytes ?? null,
        });
      },
      () => {
        if (!alive) return;
        setProbedLocal({ id: noteId, hasLocal: onPhone, transcriber: null, sizeBytes: null });
      },
    );
    return () => {
      alive = false;
    };
  }, [noteId, onPhone, supportsLocal, pending.rowVersion]);

  const localInfo = probedLocal?.id === noteId ? probedLocal : null;
  const hasLocalAudio = onPhone || pendingEntry !== undefined || localInfo?.hasLocal === true;
  const signedIn = transcription !== undefined;
  const sizeBytes = localInfo?.sizeBytes ?? privateAudioSource?.sizeBytes ?? null;

  const ctx: PendingSwitchContext = {
    noteId,
    onPhone,
    hasLocalAudio,
    signedIn,
    durationSecs,
    sizeBytes,
    source: privateAudioSource,
    transcription,
  };

  const eligible = availablePendingMethods(ctx);
  const [optimistic, setOptimistic] = useState<{ noteId: string; method: TranscriberId } | null>(null);
  const [switching, setSwitching] = useState(false);
  const [askingConsent, setAskingConsent] = useState<TranscriberId | null>(null);
  const [error, setError] = useState<string | null>(null);

  const effectiveCurrent: TranscriberId =
    optimistic?.noteId === noteId
      ? optimistic.method
      : localInfo?.transcriber ?? current;

  const options: TranscriberId[] = eligible.includes(effectiveCurrent)
    ? eligible
    : [effectiveCurrent, ...eligible];

  const cloudJob = transcription?.jobs.get(noteId);
  const isSaving = cloudJob?.kind === "active" && cloudJob.status.kind === "saving";

  // Nothing meaningful to switch to when only one option exists.
  if (options.length <= 1) return null;

  const runSwitch = (target: TranscriberId, consentGranted = false) => {
    setError(null);
    setSwitching(true);
    const effectiveTranscription = consentGranted && transcription
      ? {
          ...transcription,
          ...(target === "private-cloud" ? { consented: true } : {}),
          ...(target === "assemblyai" ? { powerfulConsented: true } : {}),
        }
      : transcription;
    void switchPendingTranscription(target, { ...ctx, transcription: effectiveTranscription }).then(
      (failure) => {
        setSwitching(false);
        if (failure !== null) {
          setError(failure);
          return;
        }
        setOptimistic({ noteId, method: target });
        onSwitched?.(target);
      },
      () => {
        setSwitching(false);
        setError("Couldn’t switch the transcription method. Try again.");
      },
    );
  };

  const handleSelect = (next: TranscriberId) => {
    if (switching || isSaving || next === effectiveCurrent) return;
    setError(null);
    if (pendingMethodNeedsConsent(next, transcription)) {
      setAskingConsent(next);
      return;
    }
    runSwitch(next);
  };

  if (askingConsent === "private-cloud" || askingConsent === "assemblyai") {
    const isPowerful = askingConsent === "assemblyai";
    return (
      <div className={cn("flex min-w-0 flex-col gap-3", className)} data-testid="pending-transcriber-consent">
        <p className="text-callout text-muted-foreground">
          <strong>{isPowerful ? POWERFUL_CONSENT_TITLE : PRIVATE_CONSENT_TITLE}</strong>{" "}
          {isPowerful ? (
            <PowerfulConsentDescription body={POWERFUL_CONSENT_BODY} />
          ) : (
            privateConsentBody(privateConsentDevice(platform))
          )}
        </p>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <button
            type="button"
            className={cn(CONTROL, "bg-[color:var(--ink,hsl(var(--primary)))] px-4 text-[color:var(--bgc,hsl(var(--primary-foreground)))]")}
            data-testid="pending-transcriber-consent-enable"
            onClick={() => {
              const target = askingConsent;
              if (isPowerful) transcription?.onPowerfulConsent?.();
              else transcription?.onConsent();
              setAskingConsent(null);
              runSwitch(target, true);
            }}
          >
            {isPowerful ? POWERFUL_CONSENT_ACTION : PRIVATE_CONSENT_ACTION}
          </button>
          <button
            type="button"
            className={cn(CONTROL, EDGE, "px-4 text-[color:var(--ink,inherit)]")}
            data-testid="pending-transcriber-consent-dismiss"
            onClick={() => setAskingConsent(null)}
          >
            Not now
          </button>
          <HowItWorksLink section="transcription" />
        </div>
      </div>
    );
  }

  return (
    <div className={cn("flex min-w-0 flex-col gap-1.5", className)} data-testid="pending-transcriber-switcher">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-meta text-muted-foreground" id={selectId}>
          Transcription
        </span>
        <label className={cn(CHIP, EDGE, "focus-within:ring-2 focus-within:ring-ring", (switching || isSaving) && "opacity-60")}>
          {switching && <Loader2Icon className="size-3.5 shrink-0 motion-safe:animate-spin" aria-hidden />}
          <span aria-hidden>{switching ? "Switching…" : TRANSCRIBER_NAME[effectiveCurrent]}</span>
          <ChevronDownIcon className="size-3.5 shrink-0" aria-hidden />
          <select
            aria-labelledby={selectId}
            data-testid="pending-transcriber-select"
            value={effectiveCurrent}
            disabled={switching || isSaving}
            onChange={(event) => handleSelect(event.target.value as TranscriberId)}
            className="absolute inset-x-0 -inset-y-2 h-auto w-full cursor-pointer appearance-none rounded-full bg-transparent text-base opacity-0 focus-visible:outline-none"
          >
            {options.map((id) => (
              <option key={id} value={id}>
                {TRANSCRIBER_NAME[id]}
              </option>
            ))}
          </select>
        </label>
      </div>
      {error && (
        <p role="alert" className="text-callout text-destructive" data-testid="pending-transcriber-error">
          {error}
        </p>
      )}
    </div>
  );
}
