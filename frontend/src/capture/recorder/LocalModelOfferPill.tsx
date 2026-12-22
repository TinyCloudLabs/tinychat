import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { CheckIcon, DownloadIcon, Loader2Icon, XIcon } from "lucide-react";

import { getDesktopUpdateState, subscribeDesktopUpdate, type DesktopUpdateState } from "@/lib/desktopUpdate";
import { PlatformContext } from "@/lib/platform";
import { getPwaState, subscribePwa } from "@/lib/pwa";
import { readableError } from "@/lib/readableError";
import { captureCapabilities, subscribeCaptureCapabilities } from "@/lib/voiceNotes/captureEngine";
import {
  getDesktopCaptureExtras,
  subscribeDesktopCaptureExtras,
  type WhisperModelId,
  type WhisperModelInfo,
} from "@/lib/voiceNotes/desktopCaptureExtras";
import {
  isOnDeviceReady,
  selectedLocalModelId,
  type IosLocalModelId,
  type OnDeviceSttStatus,
} from "@/lib/voiceNotes/onDeviceStt";
import {
  downloadLocalModel,
  downloadOnDeviceModel,
  onDeviceSttStore,
  selectLocalModel,
} from "@/lib/voiceNotes/onDeviceSttStore";
import { readTranscriberPreference, setDefaultTranscriber } from "@/lib/voiceNotes/transcriberPreference";
import { isCaptureSettingsOpen, subscribeCaptureSettingsOpen } from "./final/desktop/openCaptureSettings";
import {
  dismissLocalModelOffer,
  findActiveDesktopDownload,
  findActiveOnDeviceDownload,
  isLocalModelOfferDismissed,
  selectDesktopOfferModel,
  selectOnDeviceOfferModel,
  type ActiveLocalModelDownload,
  type LocalModelOfferTarget,
} from "./localModelOffer";
import { recorderActive, useOptionalRecorder } from "./RecorderProvider";

const IDLE_DESKTOP_UPDATE: DesktopUpdateState = { phase: "idle" };
const EMPTY_ON_DEVICE_STATUS: OnDeviceSttStatus = {
  models: [],
  pack: "full",
  autoDownload: false,
  download: { policy: "wifi", state: "idle" },
  engine: "none",
  appleSpeech: "unsupported",
  queue: [],
};

const READY_TOAST_MS = 4_000;
const PROGRESS_RING_RADIUS = 8;
const PROGRESS_RING_CIRCUMFERENCE = 2 * Math.PI * PROGRESS_RING_RADIUS;

const noopSubscribe = () => () => {};
const getIdleDesktopUpdateState = () => IDLE_DESKTOP_UPDATE;
const getEmptyOnDeviceStatus = () => EMPTY_ON_DEVICE_STATUS;
const getNullExtras = () => null;
const getLocalTranscriptionCapability = () => Boolean(captureCapabilities().localTranscription);
const getDesktopWhisperCapability = () => Boolean(captureCapabilities().desktopWhisper);

interface DownloadErrorState {
  target: LocalModelOfferTarget;
  message: string;
}

function ProgressRing({ percent }: { percent: number }) {
  const clamped = Math.min(100, Math.max(0, percent));
  return (
    <svg
      viewBox="0 0 20 20"
      className="size-5 shrink-0 -rotate-90 text-foreground"
      aria-hidden="true"
    >
      <circle
        cx="10"
        cy="10"
        r={PROGRESS_RING_RADIUS}
        fill="none"
        stroke="currentColor"
        strokeOpacity="0.2"
        strokeWidth="2.25"
      />
      <circle
        cx="10"
        cy="10"
        r={PROGRESS_RING_RADIUS}
        fill="none"
        stroke="currentColor"
        strokeWidth="2.25"
        strokeLinecap="round"
        strokeDasharray={PROGRESS_RING_CIRCUMFERENCE}
        strokeDashoffset={PROGRESS_RING_CIRCUMFERENCE * (1 - clamped / 100)}
        className="transition-[stroke-dashoffset] duration-300 ease-out motion-reduce:transition-none"
      />
    </svg>
  );
}

function downloadingLabel(download: ActiveLocalModelDownload): string {
  if (download.phase === "waiting_for_wifi") return `Waiting for Wi-Fi · ${download.label}`;
  if (download.phase === "verifying") return `Finishing ${download.label}…`;
  return download.percent !== null
    ? `Downloading ${download.label} · ${download.percent}%`
    : `Downloading ${download.label}…`;
}

export interface LocalModelOfferPillProps {
  enabled: boolean;
  signedOut: boolean;
}

/**
 * Unobtrusive floating pill offering the recommended local transcription model when none is
 * installed yet, with background download progress and automatic activation once ready.
 */
export function LocalModelOfferPill({ enabled, signedOut }: LocalModelOfferPillProps) {
  const platform = useContext(PlatformContext);
  const isDesktop = platform === "tauri" || (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window);
  const recorder = useOptionalRecorder();
  const captureSettingsOpen = useSyncExternalStore(
    subscribeCaptureSettingsOpen,
    isCaptureSettingsOpen,
    isCaptureSettingsOpen,
  );
  const pwaState = useSyncExternalStore(subscribePwa, getPwaState, getPwaState);
  const desktopUpdate = useSyncExternalStore(
    isDesktop ? subscribeDesktopUpdate : noopSubscribe,
    isDesktop ? getDesktopUpdateState : getIdleDesktopUpdateState,
    getIdleDesktopUpdateState,
  );
  const localTranscriptionCap = useSyncExternalStore(
    subscribeCaptureCapabilities,
    getLocalTranscriptionCapability,
    getLocalTranscriptionCapability,
  );
  const desktopWhisperCap = useSyncExternalStore(
    subscribeCaptureCapabilities,
    getDesktopWhisperCapability,
    getDesktopWhisperCapability,
  );
  const extras = useSyncExternalStore(
    isDesktop ? subscribeDesktopCaptureExtras : noopSubscribe,
    isDesktop ? getDesktopCaptureExtras : getNullExtras,
    getNullExtras,
  );
  const shouldUseOnDeviceStore =
    !isDesktop && enabled && !signedOut && (platform !== "web" || localTranscriptionCap);
  const onDeviceStatus = useSyncExternalStore(
    shouldUseOnDeviceStore ? onDeviceSttStore.subscribe : noopSubscribe,
    shouldUseOnDeviceStore ? onDeviceSttStore.snapshot : getEmptyOnDeviceStatus,
    getEmptyOnDeviceStatus,
  );

  const [dismissed, setDismissed] = useState(() => isLocalModelOfferDismissed());
  const [desktopModels, setDesktopModels] = useState<WhisperModelInfo[]>([]);
  const [desktopModelsLoaded, setDesktopModelsLoaded] = useState(false);
  const [liveProgress, setLiveProgress] = useState<ReadonlyMap<string, number | null>>(() => new Map());
  const [starting, setStarting] = useState<{ id: string; label: string } | null>(null);
  const [hiddenDownloadId, setHiddenDownloadId] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<DownloadErrorState | null>(null);
  const [readyLabel, setReadyLabel] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const desktopModelsRef = useRef<WhisperModelInfo[]>([]);
  desktopModelsRef.current = desktopModels;
  const initiatedByPillRef = useRef(new Set<string>());
  const readyShownForRef = useRef(new Set<string>());
  const readyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showReady = useCallback((id: string, label: string) => {
    if (!mountedRef.current || readyShownForRef.current.has(id)) return;
    readyShownForRef.current.add(id);
    if (readyTimerRef.current) clearTimeout(readyTimerRef.current);
    setReadyLabel(label);
    readyTimerRef.current = setTimeout(() => {
      readyTimerRef.current = null;
      if (mountedRef.current) setReadyLabel(null);
    }, READY_TOAST_MS);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (readyTimerRef.current) clearTimeout(readyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!isDesktop || !enabled || signedOut || !extras) return;
    let active = true;
    const refreshModels = () => {
      extras.models
        .list()
        .then((rows) => {
          if (!active) return;
          setDesktopModels(rows);
          setDesktopModelsLoaded(true);
        })
        .catch((error: unknown) => {
          console.warn("[LocalModelOfferPill] Could not list desktop models", error);
        });
    };

    refreshModels();
    const stopProgress = extras.models.onProgress((progress) => {
      if (!active) return;
      if (progress.status === "downloading") {
        setLiveProgress((prev) => {
          const next = new Map(prev);
          next.set(progress.id, Number.isFinite(progress.fraction) ? progress.fraction : null);
          return next;
        });
        return;
      }
      setLiveProgress((prev) => {
        if (!prev.has(progress.id)) return prev;
        const next = new Map(prev);
        next.delete(progress.id);
        return next;
      });
      setStarting((current) => (current?.id === progress.id ? null : current));
      refreshModels();
      if (progress.status === "done") {
        setDownloadError((current) => (current?.target.id === progress.id ? null : current));
      } else if (progress.status === "error" && initiatedByPillRef.current.has(progress.id)) {
        const message = progress.error ? readableError(progress.error) : "Download failed";
        setDownloadError((current) => {
          if (current?.target.id === progress.id) return current;
          const row = desktopModelsRef.current.find((item) => item.id === progress.id);
          if (!row) return current;
          return {
            target: {
              id: row.id,
              label: row.label,
              sizeText: "",
              kind: "desktop",
            },
            message,
          };
        });
      }
    });

    return () => {
      active = false;
      stopProgress();
    };
  }, [isDesktop, enabled, signedOut, extras, desktopWhisperCap]);

  const enableLocalDefault = useCallback(async () => {
    try {
      if (readTranscriberPreference().transcriber !== "on-device") {
        await setDefaultTranscriber("on-device");
      }
    } catch (error) {
      console.warn("[LocalModelOfferPill] Could not switch default transcriber to local", error);
    }
  }, []);

  const startDownload = useCallback(
    (target: LocalModelOfferTarget) => {
      setDownloadError(null);
      setHiddenDownloadId(null);
      readyShownForRef.current.delete(target.id);
      initiatedByPillRef.current.add(target.id);
      setStarting({ id: target.id, label: target.label });

      if (target.kind === "desktop") {
        if (!extras) {
          setStarting(null);
          return;
        }
        void extras.models
          .download(target.id as WhisperModelId)
          .then(async () => {
            const updatedRows = await extras.models.list().catch(() => []);
            if (mountedRef.current && updatedRows.length > 0) {
              setDesktopModels(updatedRows);
              setDesktopModelsLoaded(true);
            }
            const currentSelected = await extras.models.get().catch(() => null);
            if (currentSelected !== target.id) {
              await extras.models.select(target.id as WhisperModelId).catch((error: unknown) => {
                console.warn("[LocalModelOfferPill] Could not select downloaded model", error);
              });
            }
            if (initiatedByPillRef.current.has(target.id)) {
              await enableLocalDefault();
            }
            if (mountedRef.current) {
              setStarting((current) => (current?.id === target.id ? null : current));
              setDownloadError((current) => (current?.target.id === target.id ? null : current));
              showReady(target.id, target.label);
            }
          })
          .catch((error: unknown) => {
            if (!mountedRef.current) return;
            setStarting((current) => (current?.id === target.id ? null : current));
            setDownloadError({ target, message: readableError(error) });
          });
        return;
      }

      if (target.kind === "ios-or-web") {
        void downloadLocalModel(target.id as IosLocalModelId).then(async (error) => {
          if (mountedRef.current) {
            setStarting((current) => (current?.id === target.id ? null : current));
          }
          if (error !== null) {
            if (mountedRef.current) setDownloadError({ target, message: error });
            return;
          }
          const latest = onDeviceSttStore.snapshot();
          const row = latest.models.find((model) => model.id === target.id);
          if (row?.state !== "ready") return;
          if (selectedLocalModelId(latest) !== target.id) {
            await selectLocalModel(target.id as IosLocalModelId).catch((selectError: unknown) => {
              console.warn("[LocalModelOfferPill] Could not select downloaded model", selectError);
            });
          }
          if (initiatedByPillRef.current.has(target.id)) {
            await enableLocalDefault();
          }
          showReady(target.id, target.label);
        });
        return;
      }

      void downloadOnDeviceModel().then(async (error) => {
        if (mountedRef.current) {
          setStarting((current) => (current?.id === target.id ? null : current));
        }
        if (error !== null) {
          if (mountedRef.current) setDownloadError({ target, message: error });
          return;
        }
        if (isOnDeviceReady(onDeviceSttStore.snapshot())) {
          if (initiatedByPillRef.current.has(target.id)) {
            await enableLocalDefault();
          }
          showReady(target.id, target.label);
        }
      });
    },
    [extras, enableLocalDefault, showReady],
  );

  const handleDismiss = useCallback(() => {
    dismissLocalModelOffer();
    setDismissed(true);
    setDownloadError(null);
  }, []);

  const mobilePlatform: "ios" | "android" | "web" =
    platform === "ios" || platform === "android" ? platform : "web";

  const activeDownload = useMemo<ActiveLocalModelDownload | null>(() => {
    const tracked = isDesktop
      ? findActiveDesktopDownload(desktopModels, liveProgress)
      : findActiveOnDeviceDownload(onDeviceStatus, mobilePlatform);
    if (tracked) return tracked;
    if (starting) {
      return {
        id: starting.id,
        label: starting.label,
        phase: "downloading",
        percent: null,
      };
    }
    return null;
  }, [isDesktop, desktopModels, liveProgress, onDeviceStatus, mobilePlatform, starting]);

  const offer = useMemo<LocalModelOfferTarget | null>(() => {
    if (isDesktop) {
      if (!desktopModelsLoaded) return null;
      return selectDesktopOfferModel(desktopModels);
    }
    return selectOnDeviceOfferModel(onDeviceStatus, mobilePlatform);
  }, [isDesktop, desktopModelsLoaded, desktopModels, onDeviceStatus, mobilePlatform]);

  const updateToastShowing =
    pwaState.updateReady ||
    (isDesktop && desktopUpdate.phase === "ready" && !desktopUpdate.recordingBlocked);

  const suppressed =
    !enabled ||
    signedOut ||
    (platform === "web" && !localTranscriptionCap) ||
    Boolean(recorder && (recorderActive(recorder) || recorder.sheetOpen)) ||
    captureSettingsOpen ||
    updateToastShowing;

  if (suppressed) return null;

  let content: React.ReactNode = null;
  let announcement = "";

  if (readyLabel) {
    announcement = `${readyLabel} is ready for local transcription.`;
    content = (
      <div
        data-testid="local-model-ready-pill"
        className="pointer-events-auto flex min-h-10 max-w-full items-center gap-2 rounded-full border border-border bg-popover/95 px-3.5 py-2 text-[13px] font-medium text-foreground shadow-float backdrop-blur-md"
      >
        <CheckIcon className="size-4 shrink-0 text-emerald-500" aria-hidden="true" />
        <span className="truncate">{readyLabel} ready</span>
      </div>
    );
  } else if (downloadError) {
    announcement = `Couldn’t download ${downloadError.target.label}.`;
    content = (
      <div
        data-testid="local-model-error-pill"
        className="pointer-events-auto flex min-h-11 w-full max-w-sm items-center gap-2 rounded-full border border-border bg-popover/95 py-1.5 pl-3.5 pr-2 text-foreground shadow-float backdrop-blur-md max-sm:flex-wrap max-sm:rounded-2xl max-sm:p-2.5"
      >
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium max-sm:basis-full">
          Couldn’t download {downloadError.target.label}
        </span>
        <div className="flex shrink-0 items-center gap-1 max-sm:ml-auto">
          <button
            type="button"
            className="min-h-9 rounded-full px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-7"
            onClick={handleDismiss}
          >
            No thanks
          </button>
          <button
            type="button"
            className="min-h-9 rounded-full bg-foreground px-3 text-xs font-semibold text-background transition-colors hover:bg-foreground/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-7"
            onClick={() => startDownload(downloadError.target)}
          >
            Retry
          </button>
        </div>
      </div>
    );
  } else if (activeDownload && hiddenDownloadId !== activeDownload.id) {
    const label = downloadingLabel(activeDownload);
    announcement = label;
    content = (
      <div
        data-testid="local-model-download-pill"
        className="pointer-events-auto flex min-h-10 w-fit max-w-full sm:max-w-sm items-center gap-2.5 rounded-full border border-border bg-popover/95 py-1.5 pl-3 pr-1.5 text-[13px] font-medium text-foreground shadow-float backdrop-blur-md"
      >
        {activeDownload.phase === "downloading" && activeDownload.percent !== null ? (
          <ProgressRing percent={activeDownload.percent} />
        ) : (
          <Loader2Icon
            className="size-4 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none"
            aria-hidden="true"
          />
        )}
        {activeDownload.phase === "downloading" ? (
          <span className="flex min-w-0 flex-1 items-center gap-1">
            <span className="min-w-0 truncate">
              <span className="max-sm:sr-only">Downloading </span>
              {activeDownload.label}
              {activeDownload.percent === null ? "…" : null}
            </span>
            {activeDownload.percent !== null && (
              <span className="shrink-0 tabular-nums text-muted-foreground">
                {" "}· {activeDownload.percent}%
              </span>
            )}
          </span>
        ) : (
          <span className="min-w-0 flex-1 truncate tabular-nums">{label}</span>
        )}
        <button
          type="button"
          aria-label="Hide download status"
          title="Continues downloading in the background"
          className="flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => setHiddenDownloadId(activeDownload.id)}
        >
          <XIcon className="size-3.5" aria-hidden="true" />
        </button>
      </div>
    );
  } else if (offer && !dismissed) {
    announcement = `${offer.label} available for local transcription (${offer.sizeText}).`;
    content = (
      <div
        data-testid="local-model-offer-pill"
        className="pointer-events-auto flex min-h-12 w-full max-w-md items-center gap-2.5 rounded-full border border-border bg-popover/95 py-1.5 pl-3.5 pr-2 text-foreground shadow-float backdrop-blur-md max-sm:flex-wrap max-sm:rounded-2xl max-sm:px-3.5 max-sm:py-2.5"
      >
        <DownloadIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <div className="min-w-0 flex-1 leading-tight max-sm:basis-[calc(100%-1.75rem)]">
          <span className="block truncate text-[13px] font-medium text-foreground">{offer.label}</span>
          <span className="block truncate text-[11.5px] text-muted-foreground">
            {offer.sizeText ? `Local transcription · ${offer.sizeText}` : "Local transcription"}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1 max-sm:ml-auto">
          <button
            type="button"
            className="min-h-9 rounded-full px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-7"
            onClick={handleDismiss}
          >
            No thanks
          </button>
          <button
            type="button"
            className="min-h-9 rounded-full bg-foreground px-3 text-xs font-semibold text-background transition-colors hover:bg-foreground/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:min-h-7"
            onClick={() => startDownload(offer)}
          >
            Download
          </button>
        </div>
      </div>
    );
  }

  if (!content) return null;

  return (
    <div
      className="pointer-events-none fixed inset-x-0 bottom-[calc(var(--tc-bottom-chrome,0px)+0.875rem)] z-40 flex justify-center px-3 md:justify-end md:px-4 [html[data-keyboard=open]_&]:hidden"
      data-testid="local-model-pill-host"
    >
      {content}
      <span role="status" aria-live="polite" className="sr-only">
        {announcement}
      </span>
    </div>
  );
}
