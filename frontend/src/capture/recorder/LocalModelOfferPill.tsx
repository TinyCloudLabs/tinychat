import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { CheckIcon, DownloadIcon, Loader2Icon } from "lucide-react";

import {
  FloatingPill,
  FloatingPillAction,
  FloatingPillDismissButton,
  FloatingPillHost,
  FloatingPillSecondaryAction,
} from "@/components/FloatingPill";
import { getDesktopUpdateState, subscribeDesktopUpdate, type DesktopUpdateState } from "@/lib/desktopUpdate";
import { PlatformContext } from "@/lib/platform";
import { getPwaState, subscribePwa } from "@/lib/pwa";
import { getPwaPromptVisibility, subscribePwaPromptVisibility } from "@/lib/pwaPromptVisibility";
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
  /**
   * Whether the Recording page is on screen, the only place the pill shows. A download it started
   * keeps running, and still turns local transcription on, after the user leaves the page.
   */
  onRecordingPage?: boolean;
}

/**
 * Unobtrusive floating pill offering the recommended local transcription model when none is
 * installed yet, with background download progress and automatic activation once ready.
 */
export function LocalModelOfferPill({ enabled, signedOut, onRecordingPage = true }: LocalModelOfferPillProps) {
  const platform = useContext(PlatformContext);
  const isDesktop = platform === "tauri" || (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window);
  const recorder = useOptionalRecorder();
  const captureSettingsOpen = useSyncExternalStore(
    subscribeCaptureSettingsOpen,
    isCaptureSettingsOpen,
    isCaptureSettingsOpen,
  );
  const pwaPromptVisible = useSyncExternalStore(
    subscribePwaPromptVisibility,
    getPwaPromptVisibility,
    getPwaPromptVisibility,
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
  // Model state is followed on the Recording page, and anywhere while a download the pill started is running.
  const [downloadsInFlight, setDownloadsInFlight] = useState(0);
  const followModels = onRecordingPage || downloadsInFlight > 0;
  const shouldUseOnDeviceStore =
    !isDesktop && followModels && enabled && !signedOut && (platform !== "web" || localTranscriptionCap);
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
  /** Downloads the pill started, each with the sign-in it belongs to. */
  const initiatedByPillRef = useRef(new Map<string, number>());
  const signInRef = useRef(0);
  const refreshModelsRef = useRef<(() => void) | null>(null);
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

  // The next account starts without anything of this one's: a download that ends later changes nothing for it.
  useEffect(() => {
    if (!signedOut) return;
    signInRef.current += 1;
    if (readyTimerRef.current) clearTimeout(readyTimerRef.current);
    readyTimerRef.current = null;
    setReadyLabel(null);
    setStarting(null);
    setDownloadError(null);
    setHiddenDownloadId(null);
  }, [signedOut]);

  // Back on the page while a download is still followed: read the list again. Otherwise the effect below reads it.
  useEffect(() => {
    if (onRecordingPage) refreshModelsRef.current?.();
  }, [onRecordingPage]);

  useEffect(() => {
    if (!isDesktop || !followModels || !enabled || signedOut || !extras) return;
    let active = true;
    const refreshModels = () => {
      extras.models
        .list()
        .then((rows) => {
          if (!active) return;
          setDesktopModels(rows);
          setDesktopModelsLoaded(true);
          // The model may have arrived another way since, such as from Settings.
          setDownloadError((current) => (rows.some((row) => row.downloaded && row.id === current?.target.id) ? null : current));
        })
        .catch((error: unknown) => {
          console.warn("[LocalModelOfferPill] Could not list desktop models", error);
          // Still an answer: a failed download can show its Retry. Without rows there is nothing to offer.
          if (active) setDesktopModelsLoaded(true);
        });
    };

    refreshModels();
    refreshModelsRef.current = refreshModels;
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
      refreshModels();
      if (progress.status === "done") {
        setDownloadError((current) => (current?.target.id === progress.id ? null : current));
      } else if (progress.status === "error" && initiatedByPillRef.current.get(progress.id) === signInRef.current) {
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
      refreshModelsRef.current = null;
      stopProgress();
      // Models can change while nobody follows them, so coming back starts from a fresh list.
      setDesktopModels([]);
      setDesktopModelsLoaded(false);
      setLiveProgress(new Map());
    };
  }, [isDesktop, followModels, enabled, signedOut, extras, desktopWhisperCap]);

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
      const signIn = signInRef.current;
      const sameSignIn = () => signIn === signInRef.current;
      const attempt = { id: target.id, label: target.label };
      // Only its own attempt: a later one may already be starting.
      const clearStarting = () => {
        if (mountedRef.current) setStarting((current) => (current === attempt ? null : current));
      };
      const fail = (message: string) => {
        if (mountedRef.current && sameSignIn()) setDownloadError({ target, message });
      };
      const follow = (download: Promise<void>) => {
        setDownloadsInFlight((count) => count + 1);
        void download.finally(() => setDownloadsInFlight((count) => count - 1));
      };
      setDownloadError(null);
      setHiddenDownloadId(null);
      readyShownForRef.current.delete(target.id);
      initiatedByPillRef.current.set(target.id, signIn);
      setStarting(attempt);

      if (target.kind === "desktop") {
        if (!extras) {
          setStarting(null);
          return;
        }
        follow(extras.models
          .download(target.id as WhisperModelId)
          .then(async () => {
            if (!sameSignIn()) return;
            const updatedRows = await extras.models.list().catch(() => []);
            if (!sameSignIn()) return;
            if (mountedRef.current && updatedRows.length > 0) {
              setDesktopModels(updatedRows);
              setDesktopModelsLoaded(true);
            }
            const currentSelected = await extras.models.get().catch(() => null);
            if (!sameSignIn()) return;
            if (currentSelected !== target.id) {
              await extras.models.select(target.id as WhisperModelId).catch((error: unknown) => {
                console.warn("[LocalModelOfferPill] Could not select downloaded model", error);
              });
              if (!sameSignIn()) return;
            }
            await enableLocalDefault();
            if (mountedRef.current && sameSignIn()) {
              setDownloadError((current) => (current?.target.id === target.id ? null : current));
              showReady(target.id, target.label);
            }
          })
          .catch((error: unknown) => fail(readableError(error)))
          .finally(clearStarting));
        return;
      }

      if (target.kind === "ios-or-web") {
        follow(downloadLocalModel(target.id as IosLocalModelId).then(async (error) => {
          clearStarting();
          if (!sameSignIn()) return;
          if (error !== null) {
            fail(error);
            return;
          }
          const latest = onDeviceSttStore.snapshot();
          const row = latest.models.find((model) => model.id === target.id);
          if (row?.state !== "ready") return;
          if (selectedLocalModelId(latest) !== target.id) {
            await selectLocalModel(target.id as IosLocalModelId).catch((selectError: unknown) => {
              console.warn("[LocalModelOfferPill] Could not select downloaded model", selectError);
            });
            if (!sameSignIn()) return;
          }
          await enableLocalDefault();
          if (sameSignIn()) showReady(target.id, target.label);
        }));
        return;
      }

      follow(downloadOnDeviceModel().then(async (error) => {
        clearStarting();
        if (!sameSignIn()) return;
        if (error !== null) {
          fail(error);
          return;
        }
        if (isOnDeviceReady(onDeviceSttStore.snapshot())) {
          await enableLocalDefault();
          if (sameSignIn()) showReady(target.id, target.label);
        }
      }));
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

  // The prompt says whether it is on screen; without one mounted, an update that would prompt counts.
  const appPromptShowing =
    pwaPromptVisible ??
    (pwaState.updateReady ||
      (isDesktop && desktopUpdate.phase === "ready" && !desktopUpdate.recordingBlocked));

  const suppressed =
    !onRecordingPage ||
    !enabled ||
    signedOut ||
    (platform === "web" && !localTranscriptionCap) ||
    Boolean(recorder && (recorderActive(recorder) || recorder.sheetOpen)) ||
    captureSettingsOpen ||
    appPromptShowing;

  if (suppressed) return null;

  let content: React.ReactNode = null;
  let announcement = "";

  if (readyLabel) {
    announcement = `${readyLabel} is ready for local transcription.`;
    content = (
      <FloatingPill data-testid="local-model-ready-pill" className="gap-2 px-3.5 py-2">
        <CheckIcon className="size-4 shrink-0 text-emerald-500" aria-hidden="true" />
        <span className="truncate">{readyLabel} ready</span>
      </FloatingPill>
    );
  } else if (downloadError && (!isDesktop || desktopModelsLoaded)) {
    announcement = `Couldn’t download ${downloadError.target.label}.`;
    content = (
      <FloatingPill variant="wrappingAction" data-testid="local-model-error-pill">
        <span className="min-w-0 flex-1 truncate max-sm:basis-full">
          Couldn’t download {downloadError.target.label}
        </span>
        <div className="flex shrink-0 items-center gap-1 max-sm:ml-auto">
          <FloatingPillSecondaryAction onClick={handleDismiss}>No thanks</FloatingPillSecondaryAction>
          <FloatingPillAction onClick={() => startDownload(downloadError.target)}>Retry</FloatingPillAction>
        </div>
      </FloatingPill>
    );
  } else if (activeDownload && hiddenDownloadId !== activeDownload.id) {
    const label = downloadingLabel(activeDownload);
    announcement = label;
    content = (
      <FloatingPill data-testid="local-model-download-pill">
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
        <FloatingPillDismissButton
          label="Hide download status"
          title="Continues downloading in the background"
          onClick={() => setHiddenDownloadId(activeDownload.id)}
        />
      </FloatingPill>
    );
  } else if (offer && !dismissed) {
    announcement = `${offer.label} available for local transcription (${offer.sizeText}).`;
    content = (
      <FloatingPill variant="wrappingAction" data-testid="local-model-offer-pill" className="min-h-12">
        <DownloadIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <div className="min-w-0 flex-1 leading-tight max-sm:basis-[calc(100%-1.75rem)]">
          <span className="block truncate">{offer.label}</span>
          <span className="block truncate text-[11.5px] font-normal text-muted-foreground">
            {offer.sizeText ? `Local transcription · ${offer.sizeText}` : "Local transcription"}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1 max-sm:ml-auto">
          <FloatingPillSecondaryAction onClick={handleDismiss}>No thanks</FloatingPillSecondaryAction>
          <FloatingPillAction onClick={() => startDownload(offer)}>Download</FloatingPillAction>
        </div>
      </FloatingPill>
    );
  }

  if (!content) return null;

  return (
    <FloatingPillHost data-testid="local-model-pill-host" clearsContent>
      {content}
      <span role="status" aria-live="polite" className="sr-only">
        {announcement}
      </span>
    </FloatingPillHost>
  );
}
