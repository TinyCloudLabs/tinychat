import { activeTimeWindow, localDateStamp, localMinutesOfDay } from "./engine";
import type { FeedPolicyV1 } from "./types";

const DAY_MS = 86_400_000;
const QUIET_PAUSE_STORAGE_KEY = "tc.feed.quietPausedWindow.v1";

function hhmmMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

/**
 * Stable instance key for the currently active quiet window (or `null` when the active window is not quiet).
 * Midnight-wrapping windows (e.g. 23:30-05:30) anchor to the start date so pausing before midnight persists after midnight,
 * and expires automatically once the window ends (e.g. Morning starts).
 */
export function quietWindowInstanceKey(
  policy: FeedPolicyV1,
  nowMs: number,
  accountKey?: string,
): string | null {
  const win = activeTimeWindow(policy, nowMs);
  if (win.mode !== "quiet") return null;
  const startMin = hhmmMinutes(win.start);
  const endMin = hhmmMinutes(win.end);
  const currentMin = localMinutesOfDay(nowMs, policy.timezone);
  const anchorMs = startMin > endMin && currentMin < endMin ? nowMs - DAY_MS : nowMs;
  return `${accountKey ?? "default"}:${win.id}:${localDateStamp(anchorMs, policy.timezone)}:${win.start}-${win.end}`;
}

function sessionStore(): Storage | undefined {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : globalThis.sessionStorage;
  } catch {
    return undefined;
  }
}

export function readPausedQuietWindow(): string | null {
  try {
    return sessionStore()?.getItem(QUIET_PAUSE_STORAGE_KEY) ?? null;
  } catch {
    return null;
  }
}

export function savePausedQuietWindow(key: string | null): void {
  try {
    const store = sessionStore();
    if (!store) return;
    if (key) store.setItem(QUIET_PAUSE_STORAGE_KEY, key);
    else store.removeItem(QUIET_PAUSE_STORAGE_KEY);
  } catch {
    /* Session-only preference: ignore restricted storage. */
  }
}
