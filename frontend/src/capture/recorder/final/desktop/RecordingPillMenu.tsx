import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { AudioInput } from "@/lib/voiceNotes/nativeVoiceNotes";
import { LevelBars } from "../halo";
import { CheckIcon, ChevronDownIcon, MicIcon, PauseIcon, PlayIcon } from "../softIcons";

const METER_SEGMENTS = 10;

function InputLevelMeter({
  subscribeLevel,
  paused,
}: {
  subscribeLevel: (listener: (level: number) => void) => () => void;
  paused: boolean;
}) {
  const [quantized, setQuantized] = useState(0);

  useEffect(() => {
    if (paused) {
      setQuantized(0);
      return;
    }
    return subscribeLevel((level) => {
      const clamped = Number.isFinite(level) ? Math.max(0, Math.min(1, level)) : 0;
      const pct = Math.round(clamped * 20) * 5;
      setQuantized((prev) => (prev === pct ? prev : pct));
    });
  }, [paused, subscribeLevel]);

  const activeBars = paused ? 0 : Math.round((quantized / 100) * METER_SEGMENTS);

  return (
    <div className="nv-meter-wrap">
      <div className="nv-meter-head">
        <span>Mic level</span>
        <span className="nv-meter-pct">{paused ? "Paused" : `${quantized}%`}</span>
      </div>
      <div
        className="nv-meter"
        role="meter"
        aria-label="Microphone input level"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={paused ? 0 : quantized}
      >
        {Array.from({ length: METER_SEGMENTS }, (_, idx) => (
          <span
            key={idx}
            className="nv-meter-seg"
            data-lit={idx < activeBars}
            aria-hidden="true"
          />
        ))}
      </div>
    </div>
  );
}

export interface RecordingPillMenuProps {
  theme: "day" | "night";
  paused: boolean;
  canStop: boolean;
  canTogglePause: boolean;
  timerText: string;
  tab: "notes" | "transcript";
  onToggleTab: () => void;
  onTogglePause: () => void;
  onDone: () => void;
  onOpenSettings?: () => void;
  inputs: AudioInput[];
  selectedInputId: string | null;
  currentInputName: string | null;
  onSelectInput: (id: string | null) => void;
  subscribeLevel: (listener: (level: number) => void) => () => void;
  defaultOpen?: boolean;
}

export function RecordingPillMenu({
  theme,
  paused,
  canStop,
  canTogglePause,
  timerText,
  tab,
  onToggleTab,
  onTogglePause,
  onDone,
  onOpenSettings,
  inputs,
  selectedInputId,
  currentInputName,
  onSelectInput,
  subscribeLevel,
  defaultOpen = false,
}: RecordingPillMenuProps) {
  const [open, setOpen] = useState(defaultOpen);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const close = (returnFocus = false) => {
    setOpen(false);
    if (returnFocus) triggerRef.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: globalThis.PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [open]);

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape" && open) {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    }
  };

  return (
    <div ref={rootRef} className="nv-pill-wrap" onKeyDown={onKeyDown}>
      <div className="nv-pill" data-paused={paused}>
        <button
          ref={triggerRef}
          type="button"
          className="nv-pill-wave"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label="Audio & transcript controls"
          onClick={() => setOpen((current) => !current)}
        >
          <span className="nv-pill-bars">
            <LevelBars
              subscribe={subscribeLevel}
              bars={5}
              paused={paused}
              theme={theme}
            />
          </span>
          <ChevronDownIcon size={14} />
        </button>
        <button
          type="button"
          className="nv-pill-stop"
          disabled={!canStop}
          aria-label="Stop recording"
          onClick={onDone}
        >
          <svg
            width="11"
            height="11"
            viewBox="0 0 12 12"
            fill="currentColor"
            aria-hidden="true"
            focusable="false"
          >
            <rect x="1.5" y="1.5" width="9" height="9" rx="2.4" />
          </svg>
        </button>
      </div>

      {open && (
        <div
          className="nv-audio-menu"
          role="menu"
          aria-label="Audio & transcript controls"
          data-overlay-open="true"
          data-testid="desktop-audio-menu"
        >
          <button
            type="button"
            role="menuitem"
            className="pr-item nv-menu-item"
            onClick={() => {
              onToggleTab();
              close(false);
            }}
          >
            <span className="nv-menu-label">
              {tab === "transcript" ? "Open notes" : "Open transcript"}
            </span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="pr-item nv-menu-item"
            disabled={!canTogglePause}
            onClick={() => {
              onTogglePause();
              close(false);
            }}
          >
            <span className="nv-menu-label nv-menu-icon-row">
              {paused ? <PlayIcon size={15} /> : <PauseIcon size={15} />}
              <span>{paused ? "Resume recording" : "Pause recording"}</span>
            </span>
            <span className="nv-menu-meta">{timerText}</span>
          </button>

          <div className="nv-menu-sep" role="separator" />
          <InputLevelMeter subscribeLevel={subscribeLevel} paused={paused} />
          <div className="nv-menu-sep" role="separator" />

          <div className="pr-menu-head" aria-hidden="true">
            Microphone
          </div>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={selectedInputId === null}
            className="pr-item nv-menu-item"
            onClick={() => {
              onSelectInput(null);
              close(false);
            }}
          >
            <span className="nv-menu-label nv-menu-icon-row">
              <MicIcon size={15} />
              <span>
                {currentInputName ? `Auto (${currentInputName})` : "Auto"}
              </span>
            </span>
            {selectedInputId === null && (
              <span className="ok">
                <CheckIcon size={16} />
              </span>
            )}
          </button>

          {inputs.map((input) => (
            <button
              key={input.id}
              type="button"
              role="menuitemradio"
              aria-checked={selectedInputId === input.id}
              data-input-id={input.id}
              className="pr-item nv-menu-item"
              onClick={() => {
                onSelectInput(input.id);
                close(false);
              }}
            >
              <span className="nv-menu-label nv-menu-icon-row">
                <MicIcon size={15} />
                <span>{input.name}</span>
              </span>
              {selectedInputId === input.id && (
                <span className="ok">
                  <CheckIcon size={16} />
                </span>
              )}
            </button>
          ))}

          {onOpenSettings && (
            <>
              <div className="nv-menu-sep" role="separator" />
              <button
                type="button"
                role="menuitem"
                className="pr-item nv-menu-item nv-menu-settings"
                onClick={() => {
                  close(false);
                  onOpenSettings();
                }}
              >
                <span className="nv-menu-label">Sound &amp; capture settings</span>
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
