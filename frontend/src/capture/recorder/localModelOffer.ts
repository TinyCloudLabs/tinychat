import {
  APPLE_SPEECH_MODEL_ID,
  COHERE_2B_MODEL_ID,
  COHERE_NANO_MODEL_ID,
} from "@/lib/localTranscriber";
import type { WhisperModelInfo } from "@/lib/voiceNotes/desktopCaptureExtras";
import {
  isOnDeviceReady,
  isOnDeviceStatusLoaded,
  localModelName,
  type OnDeviceSttStatus,
} from "@/lib/voiceNotes/onDeviceStt";
import { onDeviceDownloadTotalBytes, primaryOnDeviceModel } from "@/lib/voiceNotes/onDeviceSttStore";

export const LOCAL_MODEL_OFFER_DISMISSED_KEY = "xyz.tinycloud.tinychat:local-model-offer-dismissed";

let memoryDismissed = false;

function resolveStorage(store?: Storage | null): Storage | null {
  if (store !== undefined) return store;
  try {
    return typeof window !== "undefined" ? window.localStorage : globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function isLocalModelOfferDismissed(store?: Storage | null): boolean {
  const target = resolveStorage(store);
  if (!target) return memoryDismissed;
  try {
    return target.getItem(LOCAL_MODEL_OFFER_DISMISSED_KEY) === "1" || memoryDismissed;
  } catch {
    return memoryDismissed;
  }
}

export function dismissLocalModelOffer(store?: Storage | null): void {
  memoryDismissed = true;
  const target = resolveStorage(store);
  if (!target) return;
  try {
    target.setItem(LOCAL_MODEL_OFFER_DISMISSED_KEY, "1");
  } catch {
    // Storage unavailable; keep dismissal in memory for this session.
  }
}

export function __resetLocalModelOfferDismissedForTests(): void {
  memoryDismissed = false;
}

export function formatOfferModelSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1_000_000))} MB`;
}

export interface LocalModelOfferTarget {
  id: string;
  label: string;
  sizeText: string;
  kind: "desktop" | "ios-or-web" | "android";
}

export interface ActiveLocalModelDownload {
  id: string;
  label: string;
  phase: "downloading" | "verifying" | "waiting_for_wifi";
  percent: number | null;
}

const ACTIVE_STATES = new Set(["queued", "downloading", "verifying", "checking"]);

function percentFromFraction(fraction: number | null | undefined): number | null {
  if (typeof fraction !== "number" || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) {
    return null;
  }
  return Math.min(100, Math.max(0, Math.round(fraction * 100)));
}

function percentFromBytes(bytes: number, totalBytes: number): number | null {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0 || !Number.isFinite(bytes) || bytes < 0) {
    return null;
  }
  return Math.min(100, Math.max(0, Math.round((bytes / totalBytes) * 100)));
}

function androidModelLabel(id: string): string {
  if (id === "parakeet-tdt-0.6b-v3-int8") return "Parakeet TDT 0.6B v3";
  if (id === "parakeet-tdt-110m-en-int8") return "Parakeet TDT 110M";
  return "Local transcription model";
}

export function selectDesktopOfferModel(models: readonly WhisperModelInfo[]): LocalModelOfferTarget | null {
  if (
    models.length === 0 ||
    models.some((model) => model.id !== APPLE_SPEECH_MODEL_ID && model.downloaded)
  ) {
    return null;
  }
  const chosen =
    models.find((model) => model.id === COHERE_2B_MODEL_ID) ??
    models.find((model) => model.id === COHERE_NANO_MODEL_ID);
  if (!chosen) return null;
  return {
    id: chosen.id,
    label: chosen.label,
    sizeText: formatOfferModelSize(chosen.sizeBytes),
    kind: "desktop",
  };
}

export function findActiveDesktopDownload(
  models: readonly WhisperModelInfo[],
  liveProgress?: ReadonlyMap<string, number | null>,
): ActiveLocalModelDownload | null {
  const active = models.find(
    (model) => !model.downloaded && (model.downloading || liveProgress?.has(model.id) === true),
  );
  if (!active) return null;
  const fraction = liveProgress?.has(active.id) ? liveProgress.get(active.id) : active.progress;
  return {
    id: active.id,
    label: active.label,
    phase: "downloading",
    percent: percentFromFraction(fraction),
  };
}

export function selectOnDeviceOfferModel(
  status: OnDeviceSttStatus,
  platform: "ios" | "android" | "web",
): LocalModelOfferTarget | null {
  if (!isOnDeviceStatusLoaded(status) || isOnDeviceReady(status)) return null;

  if (platform === "ios" || platform === "web") {
    if (status.models.some((model) => !model.builtIn && model.state === "ready")) return null;
    const nano = status.models.find((model) => model.id === COHERE_NANO_MODEL_ID && !model.builtIn);
    if (!nano) return null;
    return {
      id: nano.id,
      label: localModelName(nano),
      sizeText: formatOfferModelSize(nano.totalBytes),
      kind: "ios-or-web",
    };
  }

  const nano = status.models.find((model) => model.id === COHERE_NANO_MODEL_ID && !model.builtIn);
  if (nano) {
    if (nano.state === "ready") return null;
    return {
      id: nano.id,
      label: localModelName(nano),
      sizeText: formatOfferModelSize(nano.totalBytes),
      kind: "android",
    };
  }

  const primary = primaryOnDeviceModel(status);
  if (!primary) return null;
  return {
    id: primary.id,
    label: androidModelLabel(primary.id),
    sizeText: formatOfferModelSize(onDeviceDownloadTotalBytes(status) || primary.totalBytes),
    kind: "android",
  };
}

export function findActiveOnDeviceDownload(
  status: OnDeviceSttStatus,
  platform: "ios" | "android" | "web",
): ActiveLocalModelDownload | null {
  if (!isOnDeviceStatusLoaded(status)) return null;

  if (platform === "ios" || platform === "web") {
    const active = status.models.find((model) => !model.builtIn && ACTIVE_STATES.has(model.state));
    if (!active) return null;
    const phase = active.state === "verifying" || active.state === "checking" ? "verifying" : "downloading";
    return {
      id: active.id,
      label: localModelName(active),
      phase,
      percent: phase === "verifying" ? null : percentFromBytes(active.bytes, active.totalBytes),
    };
  }

  const primary = primaryOnDeviceModel(status);
  const vad = status.models.find((model) => model.id === "silero-vad");
  const label = primary ? androidModelLabel(primary.id) : "Local transcription model";

  if (status.download.state === "waiting_for_network") {
    return {
      id: primary?.id ?? "local",
      label,
      phase: "waiting_for_wifi",
      percent: null,
    };
  }

  const activeModel = [primary, vad].find((model) => model && ACTIVE_STATES.has(model.state));
  if (!activeModel && status.download.state !== "running") return null;

  const verifying = activeModel?.state === "verifying" || activeModel?.state === "checking";
  const totalBytes = onDeviceDownloadTotalBytes(status);
  return {
    id: primary?.id ?? activeModel?.id ?? "local",
    label,
    phase: verifying ? "verifying" : "downloading",
    percent: verifying || !primary ? null : percentFromBytes(primary.bytes, totalBytes),
  };
}
