import { useEffect, useRef, type ReactNode } from "react";
import { progressPercent, progressText } from "./captureSettingsModel";
import type { LiveStartStage } from "./liveStart";
import { useLiveTranscriptSetup, type LiveTranscriptSetupState } from "./useLiveTranscriptSetup";

export interface LiveTranscriptSetupProps {
  /** Why there is no live transcript, as the app says it; shown where nothing can be downloaded. */
  reason: string | null;
  /** The recording is paused, or stands still and can be resumed. */
  paused: boolean;
  /** Where a start the user asked for has got to; null when none is under way. */
  stage: LiveStartStage | null;
  /** Pauses and resumes, or resumes, so the live transcript starts. Absent while the recorder cannot do that. */
  onStart?: () => void;
}

function announcement(state: LiveTranscriptSetupState): string {
  if (state.kind === "downloading") return "Downloading live transcript";
  if (state.kind === "ready") return "Live transcript is ready";
  return "";
}

/** The Transcript tab when no live transcript is running: one step to get one, or why there is none. */
export function LiveTranscriptSetup({ reason, paused, stage, onStart }: LiveTranscriptSetupProps) {
  const { state, download, recheck } = useLiveTranscriptSetup();
  const { kind } = state;
  const block = useRef<HTMLDivElement>(null);
  // Pressing the big button replaces it, so focus goes to what took its place, unless the user has moved on.
  const pressed = useRef(false);
  useEffect(() => {
    if (!pressed.current) return;
    const active = document.activeElement;
    if (active && active !== document.body && !block.current?.contains(active)) {
      pressed.current = false;
      return;
    }
    (block.current?.querySelector<HTMLElement>("[data-focus]") ?? block.current)?.focus({ preventScroll: true });
  }, [kind]);

  const press = (action: () => void) => () => {
    pressed.current = true;
    action();
  };
  const bigButton = (label: string, action: () => void) => (
    <button type="button" className="pr-b main nv-tr-big" data-focus onClick={press(action)}>
      {label}
    </button>
  );

  const content = (): ReactNode => {
    switch (state.kind) {
      case "unsupported":
        return (
          <>
            <p className="nv-tr-empty-title">Live transcript unavailable</p>
            <p className="nv-tr-empty-body">
              {reason ?? "Full transcript runs automatically when you stop."}
            </p>
          </>
        );
      case "loading":
        return <p className="nv-tr-empty-body nv-tr-wait">Checking live transcript…</p>;
      case "list-failed":
        return (
          <>
            <p className="nv-tr-failed" role="alert">Could not check live transcript.</p>
            {bigButton("Try again", recheck)}
          </>
        );
      case "available":
        return (
          <>
            <p className="nv-tr-empty-title">See the words as you talk</p>
            <p className="nv-tr-empty-body">{keepsRecording(paused)}</p>
            {bigButton("Download live transcript", download)}
          </>
        );
      case "downloading":
        return (
          <>
            <p className="nv-tr-empty-title">Downloading live transcript</p>
            <div
              className="nv-tr-progress"
              role="progressbar"
              aria-label="Downloading live transcript"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progressPercent(state.fraction)}
              aria-valuetext={progressText(state.fraction)}
              tabIndex={-1}
              data-focus
            >
              <span className="nv-tr-track" aria-hidden="true">
                <i style={{ width: `${progressPercent(state.fraction)}%` }} />
              </span>
              <span className="nv-tr-percent" aria-hidden="true">{progressPercent(state.fraction)}%</span>
            </div>
            <p className="nv-tr-empty-body">{keepsRecording(paused)}</p>
          </>
        );
      case "failed":
        return (
          <>
            <p className="nv-tr-failed" role="alert">
              The download did not finish. Check your connection and try again.
            </p>
            {bigButton("Try again", download)}
          </>
        );
      case "ready": {
        const starting = stage !== null && stage !== "failed";
        return (
          <>
            <p className="nv-tr-empty-title">Live transcript is ready</p>
            {stage === "failed" && (
              <p className="nv-tr-failed" role="alert">Live transcript did not start.</p>
            )}
            <p className="nv-tr-empty-body">
              {paused && !starting
                ? "It starts when you resume your recording."
                : "Your recording pauses for a moment, then continues with the live transcript."}
            </p>
            {/* aria-disabled, not disabled, while it starts: a disabled button would lose the keyboard focus. */}
            <button
              type="button"
              className="pr-b main nv-tr-big"
              data-focus
              data-busy={starting || undefined}
              aria-disabled={starting || undefined}
              disabled={!starting && !onStart}
              onClick={press(() => {
                if (!starting) onStart?.();
              })}
            >
              {starting ? "Starting live transcript…" : paused ? "Resume recording" : "Start live transcript"}
            </button>
          </>
        );
      }
    }
  };

  return (
    <div ref={block} className="nv-tr-empty" tabIndex={-1} data-testid="live-transcript-setup" data-state={kind} aria-busy={kind === "loading"}>
      <p className="sr-only" role="status">{announcement(state)}</p>
      {content()}
    </div>
  );
}

const keepsRecording = (paused: boolean) =>
  paused ? "You can resume your recording while it downloads." : "Your recording continues while it downloads.";
