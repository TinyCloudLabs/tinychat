import { Capacitor } from "@capacitor/core";
import { appPlatform, deviceName } from "@/lib/platform";
import { installVoiceNotesEngine, nativeVoiceNotesAvailable, VoiceNotes, MIN_ANDROID_SDK_FOR_FILE_UPLOAD, type VoiceNotesPlugin } from "./nativeVoiceNotes";

export type CaptureEngineKind = "native" | "web" | "tauri";

/** What an engine can do beyond the shared recording contract. A call a shell cannot take must not be made. */
export interface CaptureCapabilities {
  /** App shortcuts and notifications that start a recording: consumeShortcutRecord, dismissShortcutRecovery. */
  nativeShortcuts: boolean;
  /** The shell raises the recorder itself (the presentRecorder event). */
  presentRecorder: boolean;
  /** openSettings() reaches the OS or app settings. */
  openSettings: boolean;
  /** status().micDeniedPresentation: the shell holds mic-denied recovery state for the signed-out gate. */
  micDeniedPresentation: boolean;
  /** The recording keeps running when the app is not in front. */
  background: boolean;
  /** On-device speech to text (OnDeviceStt). */
  localTranscription: boolean;
  /** Desktop Whisper on a saved note, after capture stops. Separate from mobile OnDeviceStt. */
  desktopWhisper: boolean;
  /** The local-only home that records while offline or signed out. */
  offlineRecorder: boolean;
  /** The engine can stream its local recording to PTX without a webview copy. */
  nativeFileUpload: boolean;
}

export type CaptureEngine = VoiceNotesPlugin & { capabilities: CaptureCapabilities };
type RegisterableKind = Exclude<CaptureEngineKind, "native">;

const NATIVE_CAPABILITIES: CaptureCapabilities = {
  nativeShortcuts: true,
  presentRecorder: true,
  openSettings: true,
  micDeniedPresentation: true,
  background: true,
  localTranscription: true,
  desktopWhisper: false,
  offlineRecorder: true,
  nativeFileUpload: false,
};
const NATIVE_UPLOAD_CAPABILITIES: CaptureCapabilities = { ...NATIVE_CAPABILITIES, nativeFileUpload: true };
let androidFileUploadAvailable = false;

/** A native status probe failed or timed out; Private can ask again on Check again. */
export class NativeFileUploadStatusError extends Error {
  readonly code = "native_status_failed";
  constructor(cause: unknown) {
    super(`Could not check ${deviceName()}'s file upload. Try again.`, { cause });
    this.name = "NativeFileUploadStatusError";
  }
}

const ANDROID_STATUS_TIMEOUT_MS = 3_000;

const NO_CAPABILITIES: CaptureCapabilities = {
  nativeShortcuts: false,
  presentRecorder: false,
  openSettings: false,
  micDeniedPresentation: false,
  background: false,
  localTranscription: false,
  desktopWhisper: false,
  offlineRecorder: false,
  nativeFileUpload: false,
};

const factories = new Map<RegisterableKind, () => Promise<CaptureEngine>>();
let installed: { kind: CaptureEngineKind; capabilities: CaptureCapabilities } | null = null;
let installing: Promise<void> | null = null;
let desktopRegistering: Promise<void> | null = null;

function isTauriShell(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function ensureDesktopRegistered(): Promise<void> {
  if (installed || factories.has("tauri") || !isTauriShell()) return Promise.resolve();
  if (!desktopRegistering) {
    desktopRegistering = import("./desktop/desktopVoiceNotes")
      .then(({ registerDesktopVoiceNotes }) => { registerDesktopVoiceNotes(); })
      .catch((error: unknown) => {
        desktopRegistering = null;
        throw error;
      });
  }
  return desktopRegistering;
}

/** The web and Tauri engines register themselves; nothing here imports them. */
export function registerCaptureEngine(kind: RegisterableKind, factory: () => Promise<CaptureEngine>): void {
  factories.set(kind, factory);
}

/** Native always; web and Tauri only in a shell that can record, with a registered engine. */
export function captureEngineKind(): CaptureEngineKind | null {
  if (installed) return installed.kind;
  if (nativeVoiceNotesAvailable()) return "native";
  // Inside the desktop app only the Tauri engine records; never fall back to the browser engine.
  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) return factories.has("tauri") ? "tauri" : null;
  if (typeof MediaRecorder !== "undefined" && typeof navigator !== "undefined" && navigator.mediaDevices && factories.has("web")) return "web";
  return null;
}

/** Name the device holding local audio, using the installed recorder rather than the webview running the UI. */
export function captureDeviceName(): string {
  const kind = captureEngineKind();
  if (kind === "native") return "this phone";
  if (kind === "tauri") return deviceName("tauri");
  if (kind === "web") return deviceName("web");
  const platform = appPlatform();
  return platform === "ios" || platform === "android" ? "this phone" : deviceName(platform);
}

/** Whether this shell has a recorder; Private checks the Android uploader separately. */
export function captureEngineAvailable(): boolean {
  return installed !== null || nativeVoiceNotesAvailable();
}

/** Web and Tauri have not installed yet: the shell paints, but the recorder controls stay off until they do. */
export function captureEngineInstallPending(): boolean {
  const kind = captureEngineKind();
  return (kind === "web" || kind === "tauri") && installed === null;
}

export function captureCapabilities(): CaptureCapabilities {
  if (installed) return installed.capabilities;
  if (!nativeVoiceNotesAvailable()) return NO_CAPABILITIES;
  if (Capacitor.getPlatform() === "ios") return NATIVE_UPLOAD_CAPABILITIES;
  return androidFileUploadAvailable ? NATIVE_UPLOAD_CAPABILITIES : NATIVE_CAPABILITIES;
}

/** Android checks the native SDK on every Private availability check, including Check again. */
export async function resolveNativeFileUploadCapability(): Promise<boolean> {
  if (!nativeVoiceNotesAvailable() || Capacitor.getPlatform() !== "android") return captureCapabilities().nativeFileUpload;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const status = await Promise.race([
      VoiceNotes.status(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("status_timeout")), ANDROID_STATUS_TIMEOUT_MS); }),
    ]);
    if (typeof status.androidSdkInt !== "number") throw new Error("android_sdk_missing");
    androidFileUploadAvailable = status.androidSdkInt >= MIN_ANDROID_SDK_FOR_FILE_UPLOAD;
    if (installed?.kind === "native") installed.capabilities = androidFileUploadAvailable
      ? NATIVE_UPLOAD_CAPABILITIES : NATIVE_CAPABILITIES;
    notifyCaptureCapabilitiesChanged();
    return androidFileUploadAvailable;
  } catch (cause) {
    throw new NativeFileUploadStatusError(cause);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const capabilityListeners = new Set<() => void>();

/** An engine changes a capability while installed (a Whisper model finished downloading, the selection moved). */
export function subscribeCaptureCapabilities(listener: () => void): () => void {
  capabilityListeners.add(listener);
  return () => { capabilityListeners.delete(listener); };
}

export function notifyCaptureCapabilitiesChanged(): void {
  for (const listener of [...capabilityListeners]) {
    try { listener(); } catch (error) { console.error("[captureEngine] A capability listener failed", error); }
  }
}

/** True when an installed engine has no on-device speech to text; OnDeviceStt must not be touched then. */
export function localTranscriptionUnavailable(): boolean {
  return installed !== null && !installed.capabilities.localTranscription;
}

/** A route can choose on-device when mobile STT or desktop Whisper is ready. */
export function onDeviceTranscriptionAvailable(): boolean {
  const capabilities = captureCapabilities();
  return capabilities.localTranscription || capabilities.desktopWhisper;
}

/** True when an installed engine cannot open settings (a browser); denied-mic recovery is site guidance then. */
export function openSettingsUnavailable(): boolean {
  return installed !== null && !installed.capabilities.openSettings;
}

/** Boot, before the RecorderProvider mounts. Installs once; a failed install rejects (and may be retried). */
export function installCaptureEngine(): Promise<void> {
  if (installed) return Promise.resolve();
  if (installing) return installing;
  const needsDesktopRegister = isTauriShell() && !nativeVoiceNotesAvailable() && !factories.has("tauri");
  if (!needsDesktopRegister) {
    const kind = captureEngineKind();
    if (kind === null) return Promise.resolve();
    if (kind === "native") {
      installed = { kind, capabilities: captureCapabilities() };
      return Promise.resolve();
    }
    const factory = factories.get(kind);
    if (!factory) return Promise.reject(new Error(`No ${kind} capture engine is registered`));
    const attempt = factory().then((engine) => {
      installVoiceNotesEngine(engine);
      installed = { kind, capabilities: engine.capabilities };
      // The shell painted before this resolved (CaptureEngineGate no longer holds it back): the recorder
      // controls subscribed to capabilities enable now, after the engine's recovery has finished.
      notifyCaptureCapabilitiesChanged();
    });
    installing = attempt;
    void attempt.then(
      () => { installing = null; },
      () => { installing = null; },
    );
    return attempt;
  }
  const attempt = ensureDesktopRegistered().then(async () => {
    const kind = captureEngineKind();
    if (kind === null) return;
    if (kind === "native") {
      installed = { kind, capabilities: captureCapabilities() };
      return;
    }
    const factory = factories.get(kind);
    if (!factory) throw new Error(`No ${kind} capture engine is registered`);
    const engine = await factory();
    installVoiceNotesEngine(engine);
    installed = { kind, capabilities: engine.capabilities };
    notifyCaptureCapabilitiesChanged();
  });
  installing = attempt;
  void attempt.then(
    () => { installing = null; },
    () => { installing = null; },
  );
  return attempt;
}

/**
 * Settles once a web or Tauri install under way has finished (either way); at once when none is.
 * Work that must see the installed engine (the sign-out handoff) waits here instead of
 * reading "no engine" while the shell paints ahead of the install.
 */
export function captureEngineSettled(): Promise<void> {
  const needsDesktop = isTauriShell() && !nativeVoiceNotesAvailable() && installed === null;
  const pending = installing ?? (captureEngineInstallPending() || needsDesktop ? installCaptureEngine() : null);
  return pending ? pending.then(() => undefined, () => undefined) : Promise.resolve();
}

/** Harness and tests: stand in for an installed engine of this kind, with no factory. */
export function __setInstalledEngineForTests(kind: CaptureEngineKind, capabilities: CaptureCapabilities): void {
  installed = { kind, capabilities };
}

/** Tests only: forget registrations and the installed engine. */
export function __resetCaptureEngineForTests(): void {
  factories.clear();
  installed = null;
  installing = null;
  desktopRegistering = null;
  androidFileUploadAvailable = false;
}
