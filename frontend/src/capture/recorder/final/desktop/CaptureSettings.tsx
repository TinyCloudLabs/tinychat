import { readableError } from "@/lib/readableError";
import {
  autoStopEnabled,
  readAutoStopChoice,
  readStopAfterPreference,
  readUploadAudioPreference,
  setAutoStopPreference,
  setStopAfterPreference,
  setUploadAudioPreference,
  stopAfterMs,
  subscribeTranscriberPreference,
} from "@/lib/voiceNotes/transcriberPreference";
import {
  AUTO_STOP_OFF_HINT,
  AUTO_STOP_SECTION_HEADING,
  AUTO_STOP_SWITCH_LABEL,
  STOP_AFTER_HINT,
  STOP_AFTER_OPTIONS,
  autoStopOnHint,
} from "../../recorderCopy";
import { useStorageReadOnly } from "@/lib/useStorageReadOnly";
import { InfoTip } from "@/components/ui/info-tip";
import {
  useCallback,
  useEffect,
  useId,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { readCallNamesState, readCallPromptState } from "@/lib/voiceNotes/callSettingsState";
import {
  getDesktopCaptureExtras,
  type CallNames,
  type CallNamesState,
  type DesktopCaptureExtras,
  type WhisperModelId,
  type WhisperModelInfo,
} from "@/lib/voiceNotes/desktopCaptureExtras";
import { commandAbsent } from "@/lib/voiceNotes/desktop/tauriDesktopCaptureExtras";
import { useAudioInputs, type AudioInputsSource } from "../useAudioInputs";
import {
  adjacentRadio,
  downloadedAnnouncement,
  downloadsReducer,
  focusAfterFail,
  focusAfterGet,
  focusAfterSync,
  formatModelSize,
  newlyDownloaded,
  partitionModels,
  pickerModels,
  progressPercent,
  progressText,
  type Downloads,
  type FocusTarget,
} from "./captureSettingsModel";
import type { SettingsTarget } from "./openCaptureSettings";
import { trapTab } from "../focusTrap";
import { getDesktopWhisperQueue, whisperJobNeedsModel } from "@/lib/voiceNotes/desktop/desktopWhisper";
import { withDeadline } from "@/lib/abortTimeout";
import { AudioCacheSettings } from "@/capture/AudioCacheSettings";
import "../soft.css";
import "./captureSettings.css";

export type CaptureSettingsVariant = "app" | "microphone-only";

type SwitchKey = "systemAudio" | "uploadAudio";

interface Loaded {
  models: WhisperModelInfo[];
  selected: WhisperModelId | null;
  systemAudio: boolean;
  uploadAudio: boolean;
}

type Load =
  | { status: "loading" }
  | { status: "ready"; data: Loaded }
  | { status: "error"; message: string };

const messageOf = (caught: unknown) =>
  readableError(caught);

function GearIcon() {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M10.52 4.85L10.88 2.57L13.12 2.57L13.48 4.85A7.3 7.3 0 0 1 16.01 5.90L17.88 4.54L19.46 6.12L18.10 7.99A7.3 7.3 0 0 1 19.15 10.52L21.43 10.88L21.43 13.12L19.15 13.48A7.3 7.3 0 0 1 18.10 16.01L19.46 17.88L17.88 19.46L16.01 18.10A7.3 7.3 0 0 1 13.48 19.15L13.12 21.43L10.88 21.43L10.52 19.15A7.3 7.3 0 0 1 7.99 18.10L6.12 19.46L4.54 17.88L5.90 16.01A7.3 7.3 0 0 1 4.85 13.48L2.57 13.12L2.57 10.88L4.85 10.52A7.3 7.3 0 0 1 5.90 7.99L4.54 6.12L6.12 4.54L7.99 5.90A7.3 7.3 0 0 1 10.52 4.85Z" />
      <circle cx="12" cy="12" r="2.8" />
    </svg>
  );
}

export interface MicrophoneRow {
  name: string | null;
  inputs: { id: string; name: string }[];
  currentId: string | null;
  selectedMissing: string | null;
  select: (id: string) => void;
  /** The shell has no list of inputs to show. */
  unavailable: boolean;
  error: string | null;
  retry: (() => void) | null;
}

/** Names in the call: the setting of this Mac, shown only where the app can read call windows (macOS). */
export interface CallNamesRow {
  enabled: boolean;
  permission: "granted" | "missing";
  pending: boolean;
  error: string | null;
  onToggle: (on: boolean) => void;
  onOpenSettings: () => void;
}

/** "Offer to record when a call starts": the setting of this Mac, shown only where the app can offer (macOS). */
export interface CallPromptRow {
  enabled: boolean;
  pending: boolean;
  error: string | null;
  onToggle: (on: boolean) => void;
}

export interface SettingsPanelProps {
  modelsOnly?: boolean;
  selecting?: boolean;
  variant: CaptureSettingsVariant;
  /** Null: nothing registered a DesktopCaptureExtras, so the app variant has nothing to show. */
  extrasAvailable: boolean;
  load: Load;
  downloads: Downloads;
  microphone: MicrophoneRow;
  modelError: string | null;
  switches: Record<SwitchKey, { pending: boolean; error: string | null }>;
  /** Absent or null: the switch is not shown. */
  callNames?: CallNamesRow | null;
  /** Absent or null: the switch is not shown. */
  callPrompt?: CallPromptRow | null;
  onRetryLoad: () => void;
  onSelectModel: (id: WhisperModelId) => void;
  onGetModel: (id: WhisperModelId) => void;
  onToggle: (key: SwitchKey, on: boolean) => void;
}

function MicrophoneSection({ microphone }: { microphone: MicrophoneRow }) {
  return (
    <section aria-labelledby="cs-mic-h">
      <h3 id="cs-mic-h" className="cs-h">
        Microphone
      </h3>
      {microphone.inputs.length > 0 ? (
        <div role="radiogroup" aria-labelledby="cs-mic-h" data-testid="settings-mic"
          onKeyDown={(event) => {
            const direction = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1
              : event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 0;
            if (!direction) return;
            event.preventDefault();
            const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
            const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
            const next = at < 0 ? (direction > 0 ? 0 : buttons.length - 1)
              : (at + direction + buttons.length) % buttons.length;
            buttons[next]?.focus();
            microphone.select(microphone.inputs[next]!.id);
          }}>
          {microphone.inputs.map((input) => (
            <div className="cs-row" key={input.id}>
              <button type="button" role="radio" aria-checked={input.id === microphone.currentId}
                tabIndex={input.id === microphone.currentId ? 0 : -1}
                className="cs-radio" onClick={() => microphone.select(input.id)}>
                <span className="cs-rb" data-on={input.id === microphone.currentId} aria-hidden="true" />
                <span className="cs-name">{input.name}</span>
              </button>
            </div>
          ))}
          {microphone.selectedMissing && <p className="cs-note" role="status">{microphone.selectedMissing} isn't connected · using {microphone.name}</p>}
        </div>
      ) : (
        <p className="cs-note" data-testid="settings-mic">
          {microphone.unavailable
            ? "Microphone choice isn’t available here."
            : "No microphone found."}
        </p>
      )}
      {microphone.error && (
        <p className="cs-error" role="alert">
          {microphone.error}
          {microphone.retry && (
            <button type="button" className="cs-link" onClick={microphone.retry}>
              Try again
            </button>
          )}
        </p>
      )}
    </section>
  );
}

const MODEL_SUBTITLES: Record<string, string> = {
  "cohere-transcribe-2.0": "Most accurate · Multilingual",
  "cohere-transcribe-2.0-nano": "Fast · Multilingual",
  "parakeet-tdt-110m-en": "Fastest · English only",
  "apple-speech": "English only",
};

function modelSubtitle(id: string): string | null {
  return Object.hasOwn(MODEL_SUBTITLES, id) ? MODEL_SUBTITLES[id]! : null;
}

function ModelSection({
  data,
  selecting,
  downloads,
  modelError,
  onSelectModel,
  onGetModel,
}: {
  data: Loaded;
  selecting?: boolean;
  downloads: Downloads;
  modelError: string | null;
  onSelectModel: (id: WhisperModelId) => void;
  onGetModel: (id: WhisperModelId) => void;
}) {
  const radiosRef = useRef(new Map<WhisperModelId, HTMLElement>());
  const queue = getDesktopWhisperQueue();
  const waiting = useSyncExternalStore(
    (listener) => queue?.subscribe(listener) ?? (() => {}),
    () => {
      if (queue) for (const job of queue.snapshot().values()) if (whisperJobNeedsModel(job)) return true;
      return false;
    },
    () => false,
  );
  const [resuming, setResuming] = useState(false);
  const [resumeError, setResumeError] = useState(false);
  const { radios, available, tabStop } = partitionModels(
    data.models,
    data.selected,
  );

  const selected = radios.find((model) => model.id === data.selected);
  const resume = async () => {
    if (!queue || resuming) return;
    setResuming(true);
    setResumeError(false);
    try {
      await withDeadline(15000, () => queue.modelAvailable());
    } catch {
      setResumeError(true);
    } finally {
      setResuming(false);
    }
  };

  // WAI-ARIA radio group over the models on disk: arrows move focus and select, wrapping.
  const key = (event: KeyboardEvent) => {
    const direction =
      event.key === "ArrowDown" || event.key === "ArrowRight"
        ? 1
        : event.key === "ArrowUp" || event.key === "ArrowLeft"
          ? -1
          : 0;
    if (direction === 0) return;
    if (selecting) { event.preventDefault(); return; }
    const next = adjacentRadio(
      radios,
      (event.target as HTMLElement)
        .closest<HTMLElement>("[data-model]")
        ?.getAttribute("data-model"),
      direction,
    );
    if (!next) return;
    event.preventDefault();
    event.stopPropagation();
    radiosRef.current.get(next.id)?.focus();
    if (next.id !== data.selected) onSelectModel(next.id);
  };

  return (
    <section aria-labelledby="cs-model-h">
      <h3 id="cs-model-h" className="cs-h">
        Local model on this computer
      </h3>
      {selected ? (
        <p className="cs-note" role="status">{selected.label} is ready for local transcription.</p>
      ) : radios.length > 0 ? (
        <p className="cs-note" role="status">Select a downloaded model to transcribe waiting recordings on this computer.</p>
      ) : null}
      {waiting && selected && <>
        <button type="button" className="cs-link" disabled={resuming || selecting} onClick={() => void resume()}>
          {resuming ? "Resuming…" : "Resume local transcription"}
        </button>
        {resumeError && <p role="alert" className="cs-error">Couldn’t resume. Check the selected model and try again.</p>}
      </>}
      {radios.length > 0 ? (
        <div role="radiogroup" aria-labelledby="cs-model-h" onKeyDown={key}>
          {radios.map((model) => {
            const checked = model.id === data.selected;
            const subtitle = modelSubtitle(model.id);
            return (
              <div
                key={model.id}
                className="cs-row cs-model"
                data-model={model.id}
                data-on={checked}
              >
                <button
                  ref={(el) => {
                    if (el) radiosRef.current.set(model.id, el);
                    else radiosRef.current.delete(model.id);
                  }}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  aria-disabled={selecting || undefined}
                  tabIndex={model.id === tabStop ? 0 : -1}
                  className="cs-radio"
                  onClick={() => {
                    if (!checked) onSelectModel(model.id);
                  }}
                >
                  <span className="cs-rb" data-on={checked} aria-hidden="true" />
                  <span className="cs-model-text">
                    <span className="cs-name">{model.label}</span>
                    {subtitle && <span className="cs-sub">{subtitle}</span>}
                  </span>
                  <small>{formatModelSize(model.sizeBytes)}</small>
                </button>
              </div>
            );
          })}
        </div>
      ) : (
        <p className="cs-note" data-testid="no-model">
          {available.length ? "No model on this computer yet. Get one below." : "No local models available. Restart TinyCloud One and check again."}
        </p>
      )}
      {available.length > 0 && (
        <div role="group" aria-label="Available to download">
          {available.map((model) => {
            const download = downloads[model.id];
            const subtitle = modelSubtitle(model.id);
            const percent =
              download?.status === "downloading"
                ? progressPercent(download.fraction)
                : 0;
            return (
              <div
                key={model.id}
                className="cs-row cs-model"
                data-model={model.id}
                data-on="false"
              >
                <div className="cs-radio cs-plain">
                  <span className="cs-model-text">
                    <span className="cs-name">{model.label}</span>
                    {subtitle && <span className="cs-sub">{subtitle}</span>}
                  </span>
                  <small>{formatModelSize(model.sizeBytes)}</small>
                </div>
                {download?.status === "downloading" ? (
                  <span
                    className="cs-progress"
                    role="progressbar"
                    tabIndex={0}
                    aria-label={`${model.label} download`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={percent}
                    aria-valuetext={progressText(download.fraction)}
                  >
                    <span className="cs-bar" aria-hidden="true">
                      <i style={{ width: `${percent}%` }} />
                    </span>
                    <span className="cs-pct" aria-hidden="true">
                      {percent}%
                    </span>
                  </span>
                ) : (
                  <button
                    type="button"
                    className="cs-get"
                    aria-label={`${download?.status === "error" ? "Retry" : "Get"} ${model.label}`}
                    data-testid={`get-${model.id}`}
                    onClick={() => onGetModel(model.id)}
                  >
                    {download?.status === "error" ? "Retry" : "Get"}
                  </button>
                )}
                {download?.status === "error" && (
                  <p className="cs-error cs-rowerror" role="alert">
                    Could not download {model.label}: {download.message}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
      {modelError && (
        <p className="cs-error" role="alert">
          {modelError}
        </p>
      )}
    </section>
  );
}

const UPLOAD_PAUSED = "Paused: storage full";
const CALL_NAMES_LABEL = "Read names from the call window";
const CALL_NAMES_OPEN_SETTINGS = "Open System Settings";
const CALL_PROMPT_LABEL = "Offer to record when a call starts";

function Switch({
  label,
  description,
  checked,
  pending,
  error,
  testId,
  notice,
  action,
  children,
  onToggle,
}: {
  label: string;
  description?: string;
  checked: boolean;
  pending: boolean;
  error: string | null;
  testId: string;
  notice?: string | null;
  /** A control under the label, for what the setting still needs. */
  action?: ReactNode;
  /** A setting that works only while this one is on: its row sits inside this one, under its text. */
  children?: ReactNode;
  onToggle: (on: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="cs-tgl">
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={`${id}-l`}
        aria-describedby={description === undefined ? undefined : `${id}-d`}
        aria-busy={pending}
        disabled={pending}
        className="cs-switch"
        data-testid={testId}
        onClick={() => onToggle(!checked)}
      >
        <span className="cs-sw" aria-hidden="true" />
      </button>
      <div>
        <b id={`${id}-l`}>{label}</b>
        {description !== undefined && <span id={`${id}-d`}>{description}</span>}
        {action}
        {notice && <p role="status">{notice}</p>}
        {error && (
          <p className="cs-error" role="alert">
            {error}
          </p>
        )}
        {children}
      </div>
    </div>
  );
}

/** The default for new recordings. A running recording's own stop time is changed in the recorder, not here. */
function StopSection() {
  const stopAfter = useSyncExternalStore(subscribeTranscriberPreference, readStopAfterPreference, readStopAfterPreference);
  const choice = useSyncExternalStore(subscribeTranscriberPreference, readAutoStopChoice, readAutoStopChoice);
  // Off by default across all layouts; opting in enables the automatic stop timer and duration choices.
  const on = autoStopEnabled(choice);
  return (
    <section aria-labelledby="cs-stop-h" data-testid="settings-stop-after">
      <h3 id="cs-stop-h" className="cs-h">
        {AUTO_STOP_SECTION_HEADING}
      </h3>
      <Switch
        label={AUTO_STOP_SWITCH_LABEL}
        description={on ? autoStopOnHint(stopAfterMs(stopAfter)) : AUTO_STOP_OFF_HINT}
        checked={on}
        pending={false}
        error={null}
        testId="switch-auto-stop"
        onToggle={setAutoStopPreference}
      />
      {on && (
        <div role="radiogroup" aria-labelledby="cs-stop-h" data-testid="settings-stop-after-options">
          {STOP_AFTER_OPTIONS.map((option) => (
            <div className="cs-row" key={option.value}>
              <button type="button" role="radio" aria-checked={option.value === stopAfter}
                className="cs-radio" data-testid={`stop-after-${option.value}`}
                onClick={() => setStopAfterPreference(option.value)}>
                <span className="cs-rb" data-on={option.value === stopAfter} aria-hidden="true" />
                <span className="cs-name">{option.label}</span>
              </button>
            </div>
          ))}
          <p className="cs-note">{STOP_AFTER_HINT}</p>
        </div>
      )}
    </section>
  );
}

export function SettingsPanel({
  modelsOnly,
  selecting,
  variant,
  extrasAvailable,
  load,
  downloads,
  microphone,
  modelError,
  switches,
  callNames = null,
  callPrompt = null,
  onRetryLoad,
  onSelectModel,
  onGetModel,
  onToggle,
}: SettingsPanelProps) {
  const storageFull = useStorageReadOnly();
  if (variant === "microphone-only")
    return (
      <>
        <p className="cs-lede">
          Local transcription and meeting audio need the TinyCloud One app.
        </p>
        <MicrophoneSection microphone={microphone} />
        <StopSection />
        <AudioCacheSettings showHeading />
      </>
    );
  if (!extrasAvailable)
    return (
      <p className="cs-error" role="alert" data-testid="settings-unavailable">
        Capture settings aren’t available in this build. Open the desktop app with local transcription enabled.
      </p>
    );
  const modelPanel = (
    <>
      <p className="cs-lede">
        {modelsOnly
          ? "Choose a model to transcribe waiting recordings on this Mac. Downloads continue if you close this window."
          : "Desktop only. The scale picks where each recording is transcribed; these are the details behind it."}
      </p>
      {selecting && <p className="cs-note" role="status">Selecting model…</p>}
      {load.status === "loading" && (
        <p className="cs-note" role="status">
          Loading…
        </p>
      )}
      {load.status === "error" && (
        <p className="cs-error" role="alert">
          {load.message}
          <button type="button" className="cs-link" onClick={onRetryLoad}>
            Try again
          </button>
        </p>
      )}
      {load.status === "ready" && (
        <ModelSection
          data={load.data}
          selecting={selecting}
          downloads={downloads}
          modelError={modelError}
          onSelectModel={onSelectModel}
          onGetModel={onGetModel}
        />
      )}
    </>
  );
  if (modelsOnly) return modelPanel;
  return (
    <>
      {modelPanel}
      <MicrophoneSection microphone={microphone} />
      <StopSection />
      <AudioCacheSettings showHeading />
      {load.status === "ready" && (
        <section aria-labelledby="cs-meet-h">
          <h3 id="cs-meet-h" className="cs-h">
            Meetings
          </h3>
          {callPrompt && (
            <Switch
              label={CALL_PROMPT_LABEL}
              checked={callPrompt.enabled}
              pending={callPrompt.pending}
              error={callPrompt.error}
              testId="switch-call-prompt"
              onToggle={callPrompt.onToggle}
            />
          )}
          <Switch
            label="Also record this Mac's audio"
            description="Records everything this Mac plays as Them, with your mic as Me. Turning it off applies when you resume. Turning it on applies to your next recording. macOS asks for permission once."
            checked={load.data.systemAudio}
            pending={switches.systemAudio.pending}
            error={switches.systemAudio.error}
            testId="switch-system-audio"
            onToggle={(on) => onToggle("systemAudio", on)}
          >
            {/* Names are read only while this Mac's audio is recorded too: the row sits inside this one. */}
            {callNames && (
              <Switch
                label={CALL_NAMES_LABEL}
                checked={callNames.enabled}
                pending={callNames.pending}
                error={callNames.error}
                testId="switch-call-names"
                action={callNames.enabled && callNames.permission === "missing" && (
                  <button type="button" className="cs-get" data-testid="call-names-open-settings" onClick={callNames.onOpenSettings}>
                    {CALL_NAMES_OPEN_SETTINGS}
                  </button>
                )}
                onToggle={callNames.onToggle}
              />
            )}
          </Switch>
          <Switch
            label="Upload audio to TinyCloud"
            description="Audio stays on this Mac. Transcripts and notes still sync to your TinyCloud space. Private transcription still sends audio to be transcribed, then deletes it."
            checked={load.data.uploadAudio}
            pending={switches.uploadAudio.pending}
            error={switches.uploadAudio.error}
            testId="switch-upload-audio"
            notice={storageFull ? UPLOAD_PAUSED : null}
            onToggle={(on) => onToggle("uploadAudio", on)}
          />
          <InfoTip label="About audio storage">Other devices cannot play or transcribe local-only audio. This Mac holds the only copy. Local transcription, chat and quota still work. You can upload an individual note later.</InfoTip>
        </section>
      )}
    </>
  );
}

export interface CaptureSettingsProps {
  dialog?: SettingsTarget;
  variant: CaptureSettingsVariant;
  /** Where the microphones come from; null when the shell has none to list. */
  inputs: AudioInputsSource | null;
  /** Defaults to what the desktop app registered. Null renders the "not available in this build" state. */
  extras?: DesktopCaptureExtras | null;
  defaultOpen?: boolean;
  /** Download rows to show before anything is clicked: for the harness. */
  initialDownloads?: Downloads;
}

const NO_SWITCH = { pending: false, error: null };

export function CaptureSettings({
  dialog,
  variant,
  inputs,
  extras: extrasProp,
  defaultOpen = false,
  initialDownloads = {},
}: CaptureSettingsProps) {
  const extras =
    variant === "app"
      ? extrasProp === undefined
        ? getDesktopCaptureExtras()
        : extrasProp
      : null;
  const [open, setOpen] = useState(defaultOpen || !!dialog);
  const modelsOnly = dialog === "models";
  const [selecting, setSelecting] = useState(false);
  const inFlight = useRef(new Map<WhisperModelId, symbol>());
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [downloads, dispatch] = useReducer(downloadsReducer, initialDownloads);
  const [modelError, setModelError] = useState<string | null>(null);
  const [switches, setSwitches] = useState<
    Record<SwitchKey, { pending: boolean; error: string | null }>
  >({ systemAudio: NO_SWITCH, uploadAudio: NO_SWITCH });
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const request = useRef(0);
  const focusTarget = useRef<FocusTarget | null>(null);
  const loadedModels = useRef<WhisperModelInfo[] | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const titleId = useId();
  const panelId = useId();
  const audio = useAudioInputs(inputs);
  const storageFull = useStorageReadOnly();
  useEffect(() => { if (open) audio.refresh(); }, [open, audio.refresh]);

  // "Also record this Mac's audio", changed as its own switch changes it (pending, error, value). Resolves to
  // whether the change landed.
  const setSystemAudio = (on: boolean): Promise<boolean> => {
    if (!extras) return Promise.resolve(false);
    setSwitches((s) => ({ ...s, systemAudio: { pending: true, error: null } }));
    return extras.systemAudio.set(on).then(
      () => {
        setSwitches((s) => ({ ...s, systemAudio: NO_SWITCH }));
        setLoad((current) =>
          current.status === "ready"
            ? { status: "ready", data: { ...current.data, systemAudio: on } }
            : current,
        );
        return true;
      },
      (caught: unknown) => {
        console.error("[CaptureSettings] Could not change the setting", caught);
        setSwitches((s) => ({
          ...s,
          systemAudio: {
            pending: false,
            error: `Could not change this setting: ${messageOf(caught)}`,
          },
        }));
        return false;
      },
    );
  };
  const systemAudioOn = load.status === "ready" && load.data.systemAudio;

  // Names in the call: read when the popover opens; hidden off macOS, where the app has no such setting, and where
  // its answer is not the agreed one. While it is on and macOS has not allowed it yet, checked every second.
  // The names are read only while this Mac's audio is recorded too (only then is there a Them to name), so the
  // two settings move together: names on turns the Mac's audio on first, and the Mac's audio off turns names off.
  const callNamesApi = modelsOnly ? null : extras?.callNames ?? null;
  const [callNames, setCallNames] = useState<CallNamesState | null>(null);
  const [callNamesSwitch, setCallNamesSwitch] = useState<{ pending: boolean; error: string | null }>(NO_SWITCH);
  // Every read and every change takes the next turn, and an answer counts only while its turn is the latest: one
  // that comes late (after a newer change, or after the popover closed) never shows a stale value.
  const callNamesTurn = useRef(0);
  const readCallNames = useCallback((api: CallNames, firstRead: boolean) => {
    const turn = ++callNamesTurn.current;
    api.get().then((answer) => {
      if (turn !== callNamesTurn.current) return;
      const state = readCallNamesState(answer);
      setCallNames(state === null || state.permission === "unsupported" ? null : state);
    }, (caught: unknown) => {
      // A later read that fails keeps what is shown. The first one hides the switch: a build without the setting
      // has by now dropped it from the extras and said so once; anything else is worth a line here.
      if (turn !== callNamesTurn.current || !firstRead) return;
      if (extras?.callNames) console.error("[CaptureSettings] Could not read the call names setting", caught);
      setCallNames(null);
    });
  }, [extras]);
  useEffect(() => {
    if (!open || !callNamesApi) return;
    setCallNamesSwitch(NO_SWITCH);
    readCallNames(callNamesApi, true);
    return () => { callNamesTurn.current++; };
  }, [open, callNamesApi, readCallNames]);
  // What the names switch shows: on only with the Mac's audio on.
  const callNamesOn = callNames?.enabled === true && systemAudioOn;
  const awaitingPermission = callNamesOn && callNames?.permission === "missing";
  useEffect(() => {
    if (!open || !callNamesApi || !awaitingPermission) return;
    const timer = setInterval(() => readCallNames(callNamesApi, false), 1000);
    return () => clearInterval(timer);
  }, [open, callNamesApi, awaitingPermission, readCallNames]);
  // The app says names are on while the Mac's audio is off: its switch just went off, or the state is an old or
  // an outside one. The names switch already shows off; the app is told once, and a failure changes nothing here.
  const namesWithoutAudio = load.status === "ready" && !load.data.systemAudio && callNames?.enabled === true
    && !switches.systemAudio.pending && !callNamesSwitch.pending;
  useEffect(() => {
    if (!open || !callNamesApi || !namesWithoutAudio) return;
    callNamesTurn.current++; // Answers to reads made before this change are out of date.
    callNamesApi.set(false).then(() => setCallNames((current) => current && { ...current, enabled: false }), () => {});
  }, [open, callNamesApi, namesWithoutAudio]);
  const onToggleCallNames = (on: boolean) => {
    if (!callNamesApi) return;
    callNamesTurn.current++; // Answers to reads made before this change are out of date.
    setCallNamesSwitch({ pending: true, error: null });
    // Turning names on turns the Mac's audio on first, as its own switch would. If that fails, its row says so
    // and names stay off.
    const audioReady = on && !systemAudioOn ? setSystemAudio(true) : Promise.resolve(true);
    void audioReady.then((ready) => {
      if (!ready) { setCallNamesSwitch(NO_SWITCH); return; }
      callNamesApi.set(on).then(() => {
        setCallNamesSwitch(NO_SWITCH);
        setCallNames((current) => current && { ...current, enabled: on });
        // Turning it on can have macOS ask for the permission: read what it is now. This read takes a new turn, so
        // one made while the change was on its way (the every-second check) cannot put the old value back.
        readCallNames(callNamesApi, false);
      }, (caught: unknown) => {
        console.error("[CaptureSettings] Could not change the call names setting", caught);
        setCallNamesSwitch({ pending: false, error: `Could not change this setting: ${messageOf(caught)}` });
      });
    });
  };
  const onOpenCallNamesSettings = () => {
    callNamesApi?.openSettings().catch((caught: unknown) => {
      console.error("[CaptureSettings] Could not open System Settings", caught);
      setCallNamesSwitch({ pending: false, error: `Could not open System Settings: ${messageOf(caught)}` });
    });
  };

  // Offer to record when a call starts: read each time the popover opens. Shown only when the app answers
  // `{ enabled, supported: true }`. `supported: false`, or a build without the command, hides it until the app
  // restarts; any other answer or failure hides it for this opening only, and the next opening asks again.
  // Independent of the other switches.
  const callPromptApi = modelsOnly ? null : extras?.callPrompt ?? null;
  const [callPromptOn, setCallPromptOn] = useState<boolean | null>(null);
  const [callPromptSwitch, setCallPromptSwitch] = useState<{ pending: boolean; error: string | null }>(NO_SWITCH);
  const callPromptGone = useRef(false);
  // As for names: an answer counts only while its turn is the latest, so a late one never shows a stale value.
  const callPromptTurn = useRef(0);
  useEffect(() => {
    if (!open || !callPromptApi || callPromptGone.current) return;
    const turn = ++callPromptTurn.current;
    setCallPromptSwitch(NO_SWITCH);
    const hide = (forSession: boolean) => {
      if (forSession) callPromptGone.current = true;
      setCallPromptOn(null);
    };
    callPromptApi.get().then((answer) => {
      if (turn !== callPromptTurn.current) return;
      const state = readCallPromptState(answer);
      if (state?.supported) setCallPromptOn(state.enabled);
      else hide(state?.supported === false);
    }, (caught: unknown) => {
      if (turn !== callPromptTurn.current) return;
      // The Tauri extras drop the member once the command is refused as absent; they have said so once already.
      const absent = !extras?.callPrompt || commandAbsent("call_prompt_get", caught);
      if (!absent) console.error("[CaptureSettings] Could not read the call prompt setting", caught);
      hide(absent);
    });
    return () => { callPromptTurn.current++; };
  }, [open, callPromptApi, extras]);
  const onToggleCallPrompt = (on: boolean) => {
    if (!callPromptApi) return;
    callPromptTurn.current++; // Answers to reads made before this change are out of date.
    setCallPromptSwitch({ pending: true, error: null });
    callPromptApi.set(on).then(() => {
      setCallPromptSwitch(NO_SWITCH);
      setCallPromptOn(on);
    }, (caught: unknown) => {
      console.error("[CaptureSettings] Could not change the call prompt setting", caught);
      setCallPromptSwitch({ pending: false, error: `Could not change this setting: ${messageOf(caught)}` });
    });
  };

  // The model whose progress element has focus, if one does: read before a row changes shape under it.
  const focusedProgress = useCallback((): WhisperModelId | null => {
    const active = document.activeElement;
    if (
      !active ||
      !panel.current?.contains(active) ||
      active.getAttribute("role") !== "progressbar"
    )
      return null;
    return active
      .closest<HTMLElement>("[data-model]")
      ?.getAttribute("data-model") as WhisperModelId | null;
  }, []);

  const fail = useCallback(
    (id: WhisperModelId, message: string) => {
      focusTarget.current =
        focusAfterFail(focusedProgress(), id) ?? focusTarget.current;
      dispatch({ type: "fail", id, message });
    },
    [focusedProgress],
  );

  const reload = useCallback(
    async (showLoading: boolean) => {
      if (!extras) return;
      const mine = ++request.current;
      if (showLoading) setLoad({ status: "loading" });
      try {
        const [catalog, selected, systemAudio] = await withDeadline(15000, () => Promise.all([
          extras.models.list(),
          extras.models.get(),
          modelsOnly ? false : extras.systemAudio.get(),
        ]));
        const models = pickerModels(catalog, selected);
        if (mine === request.current) {
          focusTarget.current =
            focusAfterSync(focusedProgress(), models) ?? focusTarget.current;
          const finished = newlyDownloaded(loadedModels.current, models);
          if (finished.length > 0)
            setAnnouncement(
              downloadedAnnouncement(finished.map((m) => m.label)),
            );
          loadedModels.current = models;
          for (const model of models) {
            if (!model.downloading) inFlight.current.delete(model.id);
          }
          dispatch({ type: "sync", models });
          setLoad({
            status: "ready",
            data: { models, selected, systemAudio, uploadAudio: readUploadAudioPreference() },
          });
        }
      } catch (caught) {
        console.error("[CaptureSettings] Could not load the settings", caught);
        if (mine === request.current)
          setLoad({
            status: "error",
            message: `Could not load the capture settings: ${messageOf(caught)}`,
          });
      }
    },
    [extras, focusedProgress, modelsOnly],
  );

  useEffect(() => {
    if (!open || !extras) return;
    setModelError(null);
    loadedModels.current = null;
    setAnnouncement("");
    void reload(true);
    return () => {
      request.current++;
    };
  }, [open, extras, reload]);

  // Every model's events count, including downloads this popover did not start. A terminal event re-reads
  // list(): that, not the event, says whether the model is on disk and so selectable.
  useEffect(() => {
    if (!extras || !open) return;
    return extras.models.onProgress(({ id, fraction, status, error }) => {
      if (status === "error") {
        fail(id, error ?? "The download did not finish.");
        void reload(false);
      } else {
        dispatch({ type: "progress", id, fraction });
        if (status === "done") void reload(false);
      }
    });
  }, [extras, open, reload, fail]);

  // A reopened window can miss a terminal event. Reconcile with disk after a quiet interval,
  // not a fixed download deadline: a large model can legitimately take many minutes.
  useEffect(() => {
    if (!open || load.status !== "ready" || !Object.values(downloads).some((row) => row?.status === "downloading")) return;
    const timer = setTimeout(() => void reload(false), 15000);
    return () => clearTimeout(timer);
  }, [open, downloads, load.status, reload]);

  // Escape closes with focus returned to ⚙︎ at once. A click outside goes the same way, after the click has
  // finished moving focus: if it landed on another control, that control keeps it; if it landed nowhere,
  // focus comes back to ⚙︎.
  const close = useCallback((source: "key" | "pointer") => {
    setOpen(false);
    const restore = () => {
      const active = document.activeElement;
      if (!active || active === document.body || root.current?.contains(active))
        button.current?.focus();
    };
    if (source === "key") restore();
    else setTimeout(restore, 0);
  }, []);

  useEffect(() => {
    if (!open || dialog) return;
    (
      panel.current?.querySelector<HTMLElement>('[role="radio"][tabindex="0"]') ??
      panel.current
    )?.focus();
    const outside = (event: globalThis.PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) close("pointer");
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [open, close, dialog]);

  const radioReady = load.status === "ready";
  useEffect(() => {
    if (open && radioReady) {
      const radio = panel.current?.querySelector<HTMLElement>('[role="radio"][tabindex="0"]');
      (radio ?? panel.current?.querySelector<HTMLElement>(".cs-get"))?.focus();
    }
  }, [open, radioReady]);

  // Runs after every commit: a target set alongside the state change that moves focus lands on the element
  // that state change just rendered, and is spent either way.
  useEffect(() => {
    const target = focusTarget.current;
    if (!target) return;
    focusTarget.current = null;
    const row = panel.current?.querySelector<HTMLElement>(
      `[data-model="${target.id}"]`,
    );
    const element =
      target.to === "progress"
        ? row?.querySelector<HTMLElement>('[role="progressbar"]')
        : target.to === "retry"
          ? row?.querySelector<HTMLElement>(".cs-get")
          : row?.querySelector<HTMLElement>('[role="radio"]');
    element?.focus();
  });

  const key = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      event.preventDefault();
      close("key");
      return;
    }
    if (panel.current) trapTab(event, panel.current);
  };

  const onSelectModel = async (id: WhisperModelId) => {
    if (!extras || selecting) return;
    setSelecting(true);
    setModelError(null);
    try {
      await withDeadline(15000, () => extras.models.select(id));
      await reload(false);
    } catch (caught) {
      setModelError(`Could not select the model: ${messageOf(caught)}. Try again.`);
    } finally {
      setSelecting(false);
    }
  };

  const onGetModel = (id: WhisperModelId) => {
    if (!extras || inFlight.current.has(id)) return;
    const attempt = Symbol();
    inFlight.current.set(id, attempt);
    request.current++;
    focusTarget.current = focusAfterGet(id);
    dispatch({ type: "start", id });
    void extras.models.download(id).then(
      () => {
        if (inFlight.current.get(id) !== attempt) return;
        inFlight.current.delete(id);
        void reload(false);
      },
      (caught: unknown) => {
        if (inFlight.current.get(id) !== attempt) return;
        inFlight.current.delete(id);
        fail(id, messageOf(caught));
      },
    );
  };

  const onToggle = (switchKey: SwitchKey, on: boolean) => {
    if (switchKey === "uploadAudio") {
      setSwitches((s) => ({ ...s, uploadAudio: { pending: true, error: null } }));
      void setUploadAudioPreference(on).then(() => {
        setSwitches((s) => ({ ...s, uploadAudio: NO_SWITCH }));
        setLoad((current) => current.status === "ready"
          ? { status: "ready", data: { ...current.data, uploadAudio: on } } : current);
      }, (caught: unknown) => {
        setSwitches((s) => ({ ...s, uploadAudio: { pending: false,
          error: `Could not change this setting: ${messageOf(caught)}` } }));
      });
      return;
    }
    // Turning it off also turns names in the call off: see `namesWithoutAudio` above.
    void setSystemAudio(on);
  };

  const content = open && (
    <>
          <SettingsPanel
            modelsOnly={modelsOnly}
            selecting={selecting}
            variant={variant}
            extrasAvailable={extras !== null}
            load={load}
            downloads={downloads}
            microphone={{
              name: audio.current?.name ?? null,
              inputs: audio.inputs,
              currentId: audio.current?.id ?? null,
              selectedMissing: audio.selectedMissing,
              select: (id) => void audio.select(id),
              unavailable: inputs === null,
              error: audio.error,
              retry: audio.retry,
            }}
            modelError={modelError}
            switches={switches}
            callNames={callNamesApi === null || callNames === null || callNames.permission === "unsupported" ? null : {
              enabled: callNamesOn, permission: callNames.permission, error: callNamesSwitch.error,
              pending: callNamesSwitch.pending || switches.systemAudio.pending,
              onToggle: onToggleCallNames, onOpenSettings: onOpenCallNamesSettings }}
            callPrompt={callPromptApi === null || callPromptOn === null ? null : {
              enabled: callPromptOn, pending: callPromptSwitch.pending, error: callPromptSwitch.error,
              onToggle: onToggleCallPrompt }}
            onRetryLoad={() => void reload(true)}
            onSelectModel={onSelectModel}
            onGetModel={onGetModel}
            onToggle={onToggle}
          />
          <div className="cs-sr" role="status" aria-live="polite">
            {announcement}
          </div>
    </>
  );
  if (dialog) return <div ref={panel} className="cs cs-dialog" data-testid="capture-settings">{content}</div>;
  return (
    <div ref={root} className="cs" onKeyDown={key}>
      <button ref={button} type="button" className="cs-btn" aria-label="Capture settings"
        aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? panelId : undefined}
        data-testid="capture-settings-button" onClick={() => setOpen((o) => !o)}>
        <GearIcon />
      </button>
      {storageFull && <span role="img" aria-label="Storage full" className="absolute right-0 top-0 size-2.5 rounded-full bg-destructive ring-2 ring-background" />}
      {open && (
        <div ref={panel} id={panelId} className="cs-pop" role="dialog" aria-labelledby={titleId}
          tabIndex={-1} data-variant={variant} data-testid="capture-settings">
          <h2 id={titleId} className="cs-title">Capture settings</h2>
          {content}
        </div>
      )}
    </div>
  );
}
