/**
 * Shared Phase 0 performance marks (`exo:*`) on the User Timing API timeline,
 * read uniformly by web Playwright tests and the iOS, Android, and desktop probes.
 *
 * Keeps zero external runtime imports so importing `markExo("exo:boot")` from
 * `main.tsx` does not pull Capacitor or app modules into the entry chunk.
 */

export const EXO_PERF_MARKS = [
  "exo:boot",
  "exo:engine-ready",
  "exo:session-settled",
  "exo:shell-paint",
  "exo:feed-first-paint",
  "exo:feed-fresh-paint",
] as const;

export type ExoPerfMark = (typeof EXO_PERF_MARKS)[number];
export type ExoPerfMarkDetail = Record<string, string>;

export interface ExoPerfMarkRecord {
  name: ExoPerfMark;
  startTime: number;
  detail?: ExoPerfMarkDetail;
}

const EXO_MARK_SET = new Set<string>(EXO_PERF_MARKS);
const marked = new Set<ExoPerfMark>();

function sanitizeDetail(raw: unknown): ExoPerfMarkDetail | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: ExoPerfMarkDetail = {};
  const record = raw as Record<string, unknown>;
  if (typeof record.state === "string") out.state = record.state;
  if (typeof record.from === "string") out.from = record.from;
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Records a shared `exo:*` performance mark at most once per page load.
 * Returns `true` when this call recorded the mark, `false` if already set.
 */
export function markExo(name: ExoPerfMark, detail?: ExoPerfMarkDetail): boolean {
  if (marked.has(name)) return false;
  marked.add(name);
  const safeDetail = sanitizeDetail(detail);
  try {
    const perf = globalThis.performance;
    if (perf && typeof perf.mark === "function") {
      try {
        perf.mark(name, safeDetail ? { detail: safeDetail } : undefined);
      } catch {
        perf.mark(name);
      }
    }
  } catch {
    // Runtimes without User Timing still preserve the one-shot guard.
  }

  if (name === "exo:feed-first-paint" && typeof globalThis.dispatchEvent === "function") {
    try {
      const event = typeof CustomEvent === "function"
        ? new CustomEvent(name, safeDetail ? { detail: safeDetail } : undefined)
        : new Event(name);
      globalThis.dispatchEvent(event);
    } catch {
      // Ignore runtimes without DOM event constructors.
    }
  }
  return true;
}

/**
 * Schedules `callback` after two animation frames (falling back to macrotasks
 * when `requestAnimationFrame` is unavailable) so React's committed DOM has painted.
 */
export function afterPaintFrames(callback: () => void): () => void {
  let cancelled = false;
  let innerFrame: number | undefined;
  const raf = typeof globalThis.requestAnimationFrame === "function"
    ? globalThis.requestAnimationFrame.bind(globalThis)
    : null;
  const cancelRaf = typeof globalThis.cancelAnimationFrame === "function"
    ? globalThis.cancelAnimationFrame.bind(globalThis)
    : null;

  const fire = () => {
    if (!cancelled) callback();
  };

  if (raf) {
    const outerFrame = raf(() => {
      if (cancelled) return;
      innerFrame = raf(fire);
    });
    return () => {
      cancelled = true;
      cancelRaf?.(outerFrame);
      if (innerFrame !== undefined) cancelRaf?.(innerFrame);
    };
  }

  let innerTimer: ReturnType<typeof setTimeout> | undefined;
  const outerTimer = setTimeout(() => {
    if (cancelled) return;
    innerTimer = setTimeout(fire, 0);
  }, 0);
  return () => {
    cancelled = true;
    clearTimeout(outerTimer);
    if (innerTimer !== undefined) clearTimeout(innerTimer);
  };
}

/** Reads recorded `exo:*` marks in timeline order with sanitized metadata. */
export function readExoMarks(): ExoPerfMarkRecord[] {
  const seen = new Set<string>();
  const out: ExoPerfMarkRecord[] = [];
  try {
    const entries = globalThis.performance?.getEntriesByType?.("mark") ?? [];
    for (const entry of entries) {
      if (!EXO_MARK_SET.has(entry.name) || seen.has(entry.name)) continue;
      seen.add(entry.name);
      const detail = sanitizeDetail((entry as PerformanceMark).detail);
      out.push({
        name: entry.name as ExoPerfMark,
        startTime: Math.round(entry.startTime * 100) / 100,
        ...(detail ? { detail } : {}),
      });
    }
  } catch {
    // No performance timeline available.
  }
  return out;
}

/** Tests only: clear the one-shot mark set. */
export function resetExoMarksForTests(): void {
  marked.clear();
}
