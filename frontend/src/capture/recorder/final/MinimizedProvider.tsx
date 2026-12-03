import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from "react";
import { useRecorder, type RecorderValue } from "../RecorderProvider";
import { useRecordedElapsed } from "../useRecordedElapsed";
import { minimizedView } from "./minimizedView";
import { useSilencedSince } from "./useSilencedSince";

type Control = "pause" | "resume" | "stop";

export interface CaptureDotState {
  kind: "live" | "paused" | "hollow";
  /** The recorder's state in words, for the Capture item's accessible name. */
  status: string;
}

interface MinimizedControlValue {
  /** When this view first saw the mic silenced; null while it is not. */
  silencedSinceMs: number | null;
  /** Runs a recorder control and remembers which, so a rejection can be logged by name. */
  control: (name: Control) => void;
  captureDot: CaptureDotState | null;
  /** How many Ribbon/dock controls are on screen; a swap between them is not an entrance. */
  controls: MutableRefObject<number>;
  /** Counts the times the user minimised a live recording (the sheet went from open to closed). */
  minimizedCount: number;
}

const MinimizedControlContext = createContext<MinimizedControlValue | null>(null);
const MinimizedElapsedContext = createContext<number | null>(null);

/**
 * Isolated 500 ms timer provider so periodic elapsed ticks only re-render consumers
 * of `useMinimizedElapsed()` (Ribbon, SidebarDock, HeaderLiveChip) rather than the
 * entire shell tree under `MinimizedProvider`.
 */
function MinimizedElapsedProvider({ children }: { children: ReactNode }) {
  const recorder = useRecorder();
  const elapsedMs = useRecordedElapsed(recorder.elapsedMs, recorder);
  return (
    <MinimizedElapsedContext.Provider value={elapsedMs}>
      {children}
    </MinimizedElapsedContext.Provider>
  );
}

/**
 * Holds the recorded-time clock above the Ribbon/dock swap, so crossing a
 * breakpoint remounts the control but never rewinds the timer to the last
 * native checkpoint.
 */
export function MinimizedProvider({ children }: { children: ReactNode }) {
  const recorder = useRecorder();
  const controls = useRef(0);
  const active =
    recorder.phase === "starting" || recorder.phase === "recording";
  const silencedSinceMs = useSilencedSince(
    recorder.phase === "recording" && recorder.mic.state === "silenced",
  );
  // The controller reports a rejected Pause, Resume or Stop only as `recorder.error`. The open sheet logs its own.
  const lastControl = useRef<Control | null>(null);
  const recorderRef = useRef(recorder);
  recorderRef.current = recorder;
  const control = useCallback((name: Control) => {
    lastControl.current = name;
    recorderRef.current[name]();
  }, []);
  useEffect(() => {
    if (!recorder.error || recorder.sheetOpen) return;
    console.error(
      `[Recorder] ${lastControl.current ? `${lastControl.current} failed` : "Recorder error"}`,
      { error: recorder.error, phase: recorder.phase, mic: recorder.mic },
    );
    lastControl.current = null;
  }, [recorder.error]);
  const sheetWasOpen = useRef(recorder.sheetOpen);
  const [minimizedCount, setMinimizedCount] = useState(0);
  useEffect(() => {
    if (sheetWasOpen.current && !recorder.sheetOpen && active)
      setMinimizedCount((count) => count + 1);
    sheetWasOpen.current = recorder.sheetOpen;
  }, [recorder.sheetOpen, active]);

  const captureDotRef = useRef<CaptureDotState | null>(null);
  const captureDot = useMemo<CaptureDotState | null>(() => {
    if (!active) {
      captureDotRef.current = null;
      return null;
    }
    const view = minimizedView(recorder, recorder.elapsedMs, silencedSinceMs);
    const { dot } = view.pill;
    const kind: CaptureDotState["kind"] =
      dot === "red" ? "live" : dot === "filled-grey" ? "paused" : "hollow";
    const status = view.status;
    const prev = captureDotRef.current;
    if (prev && prev.kind === kind && prev.status === status) return prev;
    const next = { kind, status };
    captureDotRef.current = next;
    return next;
  }, [active, recorder, silencedSinceMs]);

  const controlValue = useMemo<MinimizedControlValue>(
    () => ({
      silencedSinceMs,
      control,
      captureDot,
      controls,
      minimizedCount,
    }),
    [silencedSinceMs, control, captureDot, minimizedCount],
  );

  return (
    <MinimizedControlContext.Provider value={controlValue}>
      <MinimizedElapsedProvider>{children}</MinimizedElapsedProvider>
    </MinimizedControlContext.Provider>
  );
}

export function useMinimizedElapsed(): number {
  const value = useContext(MinimizedElapsedContext);
  if (value === null)
    throw new Error("useMinimizedElapsed needs a MinimizedProvider");
  return value;
}

export function useMinimizedSilencedSince(): number | null {
  const value = useContext(MinimizedControlContext);
  if (value === null)
    throw new Error("useMinimizedSilencedSince needs a MinimizedProvider");
  return value.silencedSinceMs;
}

/** The recorder with Pause, Resume and Stop routed through the provider, which names the one that fails. */
export function useMinimizedRecorder(): RecorderValue {
  const recorder = useRecorder();
  const value = useContext(MinimizedControlContext);
  if (value === null)
    throw new Error("useMinimizedRecorder needs a MinimizedProvider");
  const { control } = value;
  return useMemo(
    () => ({
      ...recorder,
      pause: () => control("pause"),
      resume: () => control("resume"),
      stop: () => control("stop"),
    }),
    [recorder, control],
  );
}

/** The Capture item's dot; null outside the final recorder, so the sidebar is untouched. */
export function useCaptureDot(): CaptureDotState | null {
  return useContext(MinimizedControlContext)?.captureDot ?? null;
}

/** True when this control appears with no other on screen: only then does it animate in. */
export function useEntrance(): boolean {
  const value = useContext(MinimizedControlContext);
  if (value === null) throw new Error("useEntrance needs a MinimizedProvider");
  const { controls } = value;
  const [entering] = useState(() => controls.current === 0);
  useEffect(() => {
    controls.current += 1;
    return () => {
      controls.current -= 1;
    };
  }, [controls]);
  return entering;
}

const ANNOUNCEMENT_MS = 2000;

/**
 * "Minimized", once, from the control that appears because the user minimised:
 * not on first mount, and not from the control that replaces it when a
 * breakpoint is crossed.
 */
export function useMinimizedAnnouncement(entering: boolean): string {
  const value = useContext(MinimizedControlContext);
  if (value === null)
    throw new Error("useMinimizedAnnouncement needs a MinimizedProvider");
  const { minimizedCount } = value;
  const seen = useRef(minimizedCount);
  const [text, setText] = useState("");
  useEffect(() => {
    if (minimizedCount === seen.current) return;
    seen.current = minimizedCount;
    if (!entering) return;
    setText("Minimized");
    const timer = setTimeout(() => setText(""), ANNOUNCEMENT_MS);
    return () => clearTimeout(timer);
  }, [minimizedCount, entering]);
  return text;
}
