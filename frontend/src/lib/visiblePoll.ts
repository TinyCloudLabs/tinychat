export type VisiblePollOutcome = "progress" | "stop" | void;

export interface VisiblePollDocument {
  readonly visibilityState?: DocumentVisibilityState;
  addEventListener?(type: "visibilitychange", listener: () => void): void;
  removeEventListener?(type: "visibilitychange", listener: () => void): void;
}

export interface VisiblePollEnv {
  document?: VisiblePollDocument;
  now?: () => number;
  setTimeout?: typeof globalThis.setTimeout;
  clearTimeout?: typeof globalThis.clearTimeout;
}

export interface VisiblePollOptions {
  /** Fixed interval in ms, or delay schedule indexed by non-progress attempt (0, 1, 2, ...). */
  intervalMs: number | ((attempt: number) => number);
  /** Poll callback. Return "progress" to reset backoff, "stop" to halt polling permanently, or void/undefined. */
  task: () => VisiblePollOutcome | Promise<VisiblePollOutcome>;
  /** Optional timestamp of the most recent completed/started run to avoid bursting on fast effect remounts. */
  initialLastRunAt?: number | null;
  /** Whether to reset backoff attempt to 0 when visibility returns after baseDelay (default true). */
  resetOnVisible?: boolean;
  env?: VisiblePollEnv;
}

export function backoffSchedule(delaysMs: readonly number[]): (attempt: number) => number {
  return (attempt: number) => delaysMs[Math.min(attempt, delaysMs.length - 1)] ?? delaysMs[0] ?? 0;
}

export function startVisiblePoll(options: VisiblePollOptions): () => void {
  const env = options.env;
  const doc = env?.document ?? (typeof document !== "undefined" ? document : undefined);
  const now = env?.now ?? Date.now;
  const setTimeoutFn = env?.setTimeout ?? globalThis.setTimeout;
  const clearTimeoutFn = env?.clearTimeout ?? globalThis.clearTimeout;
  const resetOnVisible = options.resetOnVisible ?? true;

  let disposed = false;
  let stopped = false;
  let inFlight = false;
  let streak = 0;
  let currentDelayMs = 0;
  let lastRunAt: number | null = options.initialLastRunAt ?? null;
  let timer: ReturnType<typeof globalThis.setTimeout> | undefined;

  const isVisible = () => !doc || doc.visibilityState === undefined || doc.visibilityState === "visible";

  const delayFor = (attempt: number) =>
    Math.max(0, typeof options.intervalMs === "function" ? options.intervalMs(attempt) : options.intervalMs);

  currentDelayMs = delayFor(0);

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeoutFn(timer);
      timer = undefined;
    }
  };

  const scheduleAfter = (waitMs: number) => {
    if (disposed || stopped || inFlight || !isVisible()) return;
    clearTimer();
    timer = setTimeoutFn(() => {
      timer = undefined;
      if (disposed || stopped || !isVisible()) return;
      void run();
    }, Math.max(0, waitMs));
  };

  const run = async () => {
    if (disposed || stopped || inFlight || !isVisible()) return;
    clearTimer();
    inFlight = true;
    lastRunAt = now();
    let outcome: VisiblePollOutcome;
    try {
      outcome = await options.task();
    } catch {
      outcome = undefined;
    } finally {
      inFlight = false;
    }
    if (disposed || stopped) return;
    if (outcome === "stop") {
      stopped = true;
      clearTimer();
      return;
    }
    if (outcome === "progress") streak = 0;
    currentDelayMs = delayFor(streak);
    streak += 1;
    if (isVisible()) scheduleAfter(currentDelayMs);
  };

  const onVisibility = () => {
    if (disposed || stopped) return;
    if (!isVisible()) {
      clearTimer();
      return;
    }
    if (inFlight) return;
    if (lastRunAt === null) {
      void run();
      return;
    }
    const elapsed = Math.max(0, now() - lastRunAt);
    const dueDelay = resetOnVisible ? delayFor(0) : currentDelayMs;
    if (elapsed >= dueDelay) {
      if (resetOnVisible) streak = 0;
      void run();
      return;
    }
    scheduleAfter(currentDelayMs - elapsed);
  };

  doc?.addEventListener?.("visibilitychange", onVisibility);

  if (isVisible()) {
    if (lastRunAt === null) {
      void run();
    } else {
      const elapsed = Math.max(0, now() - lastRunAt);
      if (elapsed >= currentDelayMs) void run();
      else scheduleAfter(currentDelayMs - elapsed);
    }
  }

  return () => {
    disposed = true;
    clearTimer();
    doc?.removeEventListener?.("visibilitychange", onVisibility);
  };
}
