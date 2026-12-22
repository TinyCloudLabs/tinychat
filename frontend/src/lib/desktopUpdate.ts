/**
 * The desktop app's (Tauri) in-app auto-updater state and commands.
 *
 * Rust owns the updater (desktop/src-tauri/src/desktop_update.rs): it checks at launch and every 4 hours, downloads in
 * the background, verifies signatures against pinned primary/backup keys, and blocks restart while a recording is in
 * progress. Users can also check and trigger download/install/restart immediately from the build line, Check for
 * Updates dialog, Settings, or toast. The webview holds no updater plugin permission of its own: only the three scoped
 * app commands below.
 */

export type DesktopUpdateState =
  | { readonly phase: "idle" }
  | { readonly phase: "checking" }
  | {
      readonly phase: "downloading";
      readonly version: string;
      readonly downloadedBytes: number;
      readonly totalBytes: number | null;
    }
  | {
      readonly phase: "ready";
      readonly version: string;
      readonly recordingBlocked: boolean;
    }
  | { readonly phase: "installing"; readonly version: string };

export type DesktopUpdateCheckResult =
  | { readonly kind: "ready"; readonly version: string; readonly recordingBlocked: boolean }
  | { readonly kind: "available"; readonly version: string; readonly currentVersion: string }
  | { readonly kind: "upToDate"; readonly currentVersion: string }
  | { readonly kind: "unsupported" };

export type DesktopUpdateInstallResult = "restarting" | "recording_in_progress" | "no_update" | "error";

interface DesktopUpdateTestOverrides {
  check?: () => Promise<DesktopUpdateCheckResult | null>;
  install?: () => Promise<DesktopUpdateInstallResult>;
}

const STATE_EVENT = "exo://update-state";
const IDLE_STATE: DesktopUpdateState = { phase: "idle" };

let state: DesktopUpdateState = IDLE_STATE;
const listeners = new Set<() => void>();
let unlisten: (() => void) | undefined;
let testOverrides: DesktopUpdateTestOverrides | null = null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function parseDesktopUpdateState(value: unknown): DesktopUpdateState | null {
  if (!isRecord(value) || typeof value.phase !== "string") return null;
  switch (value.phase) {
    case "idle":
      return { phase: "idle" };
    case "checking":
      return { phase: "checking" };
    case "downloading":
      if (typeof value.version !== "string" || typeof value.downloadedBytes !== "number") return null;
      if (value.totalBytes !== null && value.totalBytes !== undefined && typeof value.totalBytes !== "number") {
        return null;
      }
      return {
        phase: "downloading",
        version: value.version,
        downloadedBytes: value.downloadedBytes,
        totalBytes: typeof value.totalBytes === "number" ? value.totalBytes : null,
      };
    case "ready":
      if (typeof value.version !== "string" || typeof value.recordingBlocked !== "boolean") return null;
      return {
        phase: "ready",
        version: value.version,
        recordingBlocked: value.recordingBlocked,
      };
    case "installing":
      if (typeof value.version !== "string") return null;
      return { phase: "installing", version: value.version };
    default:
      return null;
  }
}

export function parseDesktopUpdateCheckResult(value: unknown): DesktopUpdateCheckResult | null {
  if (!isRecord(value) || typeof value.kind !== "string") return null;
  switch (value.kind) {
    case "ready":
      if (typeof value.version !== "string" || typeof value.recordingBlocked !== "boolean") return null;
      return { kind: "ready", version: value.version, recordingBlocked: value.recordingBlocked };
    case "available":
      if (typeof value.version !== "string" || typeof value.currentVersion !== "string") return null;
      return { kind: "available", version: value.version, currentVersion: value.currentVersion };
    case "upToDate":
      if (typeof value.currentVersion !== "string") return null;
      return { kind: "upToDate", currentVersion: value.currentVersion };
    case "unsupported":
      return { kind: "unsupported" };
    default:
      return null;
  }
}

function statesEqual(a: DesktopUpdateState, b: DesktopUpdateState): boolean {
  if (a.phase !== b.phase) return false;
  switch (a.phase) {
    case "idle":
    case "checking":
      return true;
    case "downloading":
      return (
        b.phase === "downloading" &&
        a.version === b.version &&
        a.downloadedBytes === b.downloadedBytes &&
        a.totalBytes === b.totalBytes
      );
    case "ready":
      return b.phase === "ready" && a.version === b.version && a.recordingBlocked === b.recordingBlocked;
    case "installing":
      return b.phase === "installing" && a.version === b.version;
  }
}

function setState(next: DesktopUpdateState): void {
  if (statesEqual(state, next)) return;
  state = next;
  for (const listener of [...listeners]) listener();
}

export function subscribeDesktopUpdate(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getDesktopUpdateState(): DesktopUpdateState {
  return state;
}

/** Returns the downloaded version only when it is ready to install and no recording is in progress. */
export function getReadyDesktopUpdate(): { readonly version: string } | null {
  if (state.phase === "ready" && !state.recordingBlocked) {
    return { version: state.version };
  }
  return null;
}

/** Formats download progress as an integer percentage when total size is known, otherwise null. */
export function formatDownloadProgress(downloadedBytes: number, totalBytes: number | null): string | null {
  if (totalBytes === null || !Number.isFinite(totalBytes) || totalBytes <= 0) return null;
  const clamped = Math.max(0, Math.min(100, Math.floor((downloadedBytes / totalBytes) * 100)));
  return `${clamped}%`;
}

function hasTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/** Desktop shell only: subscribe to updater state updates and read the current snapshot. */
export async function setupDesktopUpdate(): Promise<void> {
  if (!hasTauri()) return;
  // Lazy: @tauri-apps/api must never enter the web bundle's main chunk.
  const [{ invoke }, { listen }] = await Promise.all([
    import("@tauri-apps/api/core"),
    import("@tauri-apps/api/event"),
  ]);
  unlisten?.();
  unlisten = await listen<unknown>(STATE_EVENT, (event) => {
    const parsed = parseDesktopUpdateState(event.payload);
    if (parsed) setState(parsed);
  });
  const initial = parseDesktopUpdateState(await invoke<unknown>("desktop_update_status"));
  if (initial) setState(initial);
}

/**
 * Ask the native in-app updater whether a verified download is ready or a signed stable update is available.
 * Returns null if the command is unavailable or fails so callers can fall back cleanly.
 */
export async function checkInAppDesktopUpdate(): Promise<DesktopUpdateCheckResult | null> {
  if (testOverrides?.check) return testOverrides.check();
  if (!hasTauri()) return null;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    return parseDesktopUpdateCheckResult(await invoke<unknown>("desktop_update_check"));
  } catch {
    return null;
  }
}

/**
 * Download (if needed), verify, install, and restart into the latest signed stable Mac release.
 * Never throws: maps native error codes onto a small discriminated result.
 */
export async function installDesktopUpdate(): Promise<DesktopUpdateInstallResult> {
  if (testOverrides?.install) return testOverrides.install();
  if (!hasTauri()) return "error";
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("desktop_update_install");
    return "restarting";
  } catch (error) {
    const text = String(error);
    if (text.includes("recording_in_progress")) return "recording_in_progress";
    if (text.includes("no_update")) return "no_update";
    console.warn("[desktop-update] install failed:", error);
    return "error";
  }
}

/** Test helper: drive the updater state directly. */
export function __setDesktopUpdateForTests(
  next: DesktopUpdateState,
  overrides?: DesktopUpdateTestOverrides | null,
): void {
  if (overrides !== undefined) testOverrides = overrides;
  setState(next);
}

/** Test helper: reset module-level updater state between test cases. */
export function __resetDesktopUpdateForTests(): void {
  unlisten?.();
  unlisten = undefined;
  testOverrides = null;
  listeners.clear();
  state = IDLE_STATE;
}
