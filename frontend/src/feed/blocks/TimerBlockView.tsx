import { useCallback, useEffect, useRef, useState } from "react";
import type { TimerBlock } from "../adaptive/types";
import { focusRing } from "../cardKit";
import { AdaptiveImageEl } from "./AdaptiveImageEl";

const LOGGED_KEY_PREFIX = "tinychat:adaptive-timer-logged:v1:";

function storageKey(cardKey: string, blockId: string): string {
  return `${LOGGED_KEY_PREFIX}${cardKey}::${blockId}`;
}

function readLoggedState(cardKey: string, blockId: string): boolean {
  try {
    if (typeof window === "undefined" || !window.localStorage) return false;
    return window.localStorage.getItem(storageKey(cardKey, blockId)) === "1";
  } catch {
    return false;
  }
}

function writeLoggedState(cardKey: string, blockId: string, logged: boolean): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    if (logged) window.localStorage.setItem(storageKey(cardKey, blockId), "1");
    else window.localStorage.removeItem(storageKey(cardKey, blockId));
  } catch {
    /* ignore quota/private-mode errors */
  }
}

export function formatTimerSeconds(totalSec: number): string {
  const clamped = Math.max(0, Math.floor(totalSec));
  const hours = Math.floor(clamped / 3600);
  const mins = Math.floor((clamped % 3600) / 60);
  const secs = clamped % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function formatPresetChip(sec: number): string {
  if (sec % 60 === 0) return `${sec / 60}m`;
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m ${sec % 60}s`;
}

/** Gentle singing-bowl style Web Audio bell on completion; silent no-op if unavailable. */
function playSoftChime(): void {
  try {
    const AudioCtx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(528, now);
    osc.frequency.exponentialRampToValueAtTime(524, now + 1.8);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.14, now + 0.04);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 2.0);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 2.1);
    osc.onended = () => { void ctx.close().catch(() => {}); };
  } catch {
    /* Audio unavailable or blocked by autoplay policy. */
  }
}

export interface TimerLogEvent {
  blockId: string;
  label: string;
  durationSec: number;
  elapsedSec: number;
  completedAt: string;
}

export function TimerBlockView({
  block,
  cardKey,
  metaLabel,
  frameless = false,
  trusted = false,
  onLogSession,
}: {
  block: TimerBlock;
  cardKey: string;
  metaLabel?: string;
  frameless?: boolean;
  /** Only trusted owner agents can persist `feed.block_event` log responses back to the feed. */
  trusted?: boolean;
  onLogSession?: (event: TimerLogEvent) => Promise<void> | void;
}) {
  const [totalSec, setTotalSec] = useState(block.durationSec);
  const [remainingSec, setRemainingSec] = useState(block.durationSec);
  const [running, setRunning] = useState(false);
  const [logged, setLogged] = useState(() => readLoggedState(cardKey, block.id));
  const [logging, setLogging] = useState(false);
  const [logError, setLogError] = useState(false);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const stop = useCallback(() => {
    setRunning(false);
    if (intervalRef.current !== null) {
      clearInterval(intervalRef.current);
      intervalRef.current = null;
    }
  }, []);

  useEffect(() => stop, [stop]);

  const start = useCallback(() => {
    setLogError(false);
    setRemainingSec((prev) => (prev <= 0 ? totalSec : prev));
    setRunning(true);
    if (intervalRef.current !== null) clearInterval(intervalRef.current);
    intervalRef.current = setInterval(() => {
      setRemainingSec((prev) => {
        if (prev <= 1) {
          stop();
          if (block.chime !== false) playSoftChime();
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
  }, [block.chime, stop, totalSec]);

  const togglePlayPause = () => {
    if (running) stop();
    else start();
  };

  const reset = () => {
    stop();
    setRemainingSec(totalSec);
    setLogged(false);
    setLogError(false);
    writeLoggedState(cardKey, block.id, false);
  };

  const selectPreset = (sec: number) => {
    stop();
    setTotalSec(sec);
    setRemainingSec(sec);
    setLogged(false);
    setLogError(false);
    writeLoggedState(cardKey, block.id, false);
  };

  const elapsedSec = Math.max(0, totalSec - remainingSec);
  const finished = remainingSec === 0;
  const pct = totalSec > 0 ? Math.min(100, Math.max(0, (elapsedSec / totalSec) * 100)) : 0;
  // Offer quiet one-tap "Log session" when finished or paused with elapsed time (never auto-logs).
  const showLogAction = trusted && onLogSession && block.logCompletion !== false && !running && (finished || elapsedSec > 0 || logged);

  const handleLogSession = async () => {
    if (!showLogAction || logged || logging) return;
    setLogging(true);
    setLogError(false);
    try {
      await onLogSession({
        blockId: block.id,
        label: block.label,
        durationSec: totalSec,
        elapsedSec,
        completedAt: new Date().toISOString(),
      });
      setLogged(true);
      writeLoggedState(cardKey, block.id, true);
    } catch {
      setLogError(true);
    } finally {
      setLogging(false);
    }
  };

  const presets = block.presetsSec?.length ? block.presetsSec : undefined;

  return (
    <section
      data-adaptive-block="timer"
      aria-label={block.label}
      className={frameless ? "py-1 text-center" : "af-block-surface text-center"}
    >
      {block.image && (
        <div
          className={`relative mb-6 h-[192px] overflow-hidden bg-[var(--af-bg-art-well)] sm:h-[224px] ${
            frameless ? "-mx-5 cq:-mx-7" : "w-full rounded-[20px]"
          }`}
        >
          <AdaptiveImageEl image={block.image} className="size-full" />
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0"
            style={{ background: "linear-gradient(180deg, rgba(37,35,85,0.1) 0%, rgba(37,35,85,0.38) 100%)" }}
          />
        </div>
      )}
      <h3 className="af-block-heading">{block.label}</h3>
      {metaLabel && <p className="af-block-meta">{metaLabel}</p>}

      <div className="mt-4 flex min-h-[216px] flex-col items-center justify-center sm:min-h-[252px]">
        <div
          data-testid="timer-digits"
          aria-live="off"
          className="tnum select-none text-[64px] font-normal leading-[72px] tracking-[-2.5px] text-[var(--af-ink-timer)] sm:text-[84px] sm:leading-[92px] sm:tracking-[-3px]"
        >
          {formatTimerSeconds(remainingSec)}
        </div>

        <div
          aria-hidden="true"
          className="mt-4 h-[3px] w-[180px] overflow-hidden rounded-full bg-[var(--af-track)]"
        >
          <div
            data-testid="timer-progress"
            className="h-full rounded-full bg-[var(--af-accent)] transition-[width] duration-300 ease-linear"
            style={{ width: `${pct}%` }}
          />
        </div>

        <div className="mt-6 flex items-center justify-center gap-3.5">
          <button
            type="button"
            disabled={logging}
            onClick={togglePlayPause}
            aria-label={running ? `Pause ${block.label}` : `Start ${block.label}`}
            className={`inline-flex size-11 items-center justify-center rounded-full bg-[var(--af-ink-timer-btn)] text-white transition-[background-color,transform] duration-150 hover:bg-[var(--af-ink-primary)] active:scale-95 ${focusRing}`}
          >
            {running ? (
              <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <rect x="6" y="5" width="4" height="14" rx="1" />
                <rect x="14" y="5" width="4" height="14" rx="1" />
              </svg>
            ) : (
              <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <polygon points="7 5 19 12 7 19 7 5" />
              </svg>
            )}
          </button>

          <button
            type="button"
            disabled={logging}
            onClick={reset}
            aria-label={`Reset ${block.label}`}
            className={`inline-flex size-11 items-center justify-center rounded-full bg-[var(--af-ink-timer-btn)] text-white transition-[background-color,transform] duration-150 hover:bg-[var(--af-ink-primary)] active:scale-95 ${focusRing}`}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polyline points="4 4 4 10 10 10" />
              <path d="M20 12a8 8 0 1 1-2.34-5.66L4 10" />
            </svg>
          </button>
        </div>

        {showLogAction && (
          <div className="mt-5 flex flex-col items-center gap-1">
            <button
              type="button"
              disabled={logged || logging}
              onClick={() => void handleLogSession()}
              className={`inline-flex min-h-9 items-center rounded-full px-4 py-1.5 text-[13px] leading-[18px] transition-colors ${
                logged
                  ? "bg-[var(--af-status-ok-bg)] font-medium text-[var(--af-status-ok-ink)]"
                  : "text-[var(--af-ink-timer-btn)] hover:bg-[var(--af-bg-surface-hover)] hover:text-[var(--af-ink-primary)]"
              } ${focusRing}`}
            >
              {logging ? "Sending…" : logged ? "Session log sent" : "Log session"}
            </button>
            {logError && (
              <p role="alert" className="text-xs text-[var(--af-status-warn-ink)]">
                Could not send the session log. Try again.
              </p>
            )}
          </div>
        )}
      </div>

      {presets && (
        <div role="group" aria-label="Timer duration" className="mt-6 flex flex-wrap items-center justify-center gap-2.5">
          {presets.map((sec) => {
            const active = totalSec === sec;
            return (
              <button
                key={sec}
                type="button"
                aria-pressed={active}
                disabled={logging}
                onClick={() => selectPreset(sec)}
                className={`af-chip ${active ? "is-active" : ""} ${focusRing}`}
              >
                {formatPresetChip(sec)}
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}
