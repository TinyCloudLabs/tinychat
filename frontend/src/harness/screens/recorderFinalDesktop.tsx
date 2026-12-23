// The final desktop recorder (D1) in the real app shell: the ring view fills the main region and the
// sidebar (1280 wide) or rail (900 wide) stays visible. The static screens run over a fixed recorder on
// the frozen clock; the interactive one runs the real recorder over the fake native plugin, for
// test/recorder-final-desktop.e2e.test.ts. DesktopRecorderSeedContext opens the surfaces that start closed.
import { useContext, useEffect, useMemo, useRef } from "react";

import {
  DesktopRecorderSeedContext,
  type DesktopRecorderSeed,
} from "@/capture/recorder/final/desktop/DesktopRecorder";
import {
  NoteViewSeedContext,
  type NoteViewSeed,
} from "@/capture/recorder/final/desktop/noteViewSeed";
import type { LiveTranscriptSnapshot } from "@/capture/recorder/final/desktop/useLiveTranscript";
import type { AudioInputsSnapshot } from "@/capture/recorder/final/useAudioInputs";
import {
  clearNotesUi,
  updateNotesUi,
  type NotesUiFields,
} from "@/capture/recorder/final/notes";
import { useRecorder, type RecorderValue } from "@/capture/recorder/RecorderProvider";
import type { VoiceNoteTranscriptionProps } from "@/capture/recorder/transcriptionProps";
import { PlatformContext } from "@/lib/platform";
import { __setInstalledEngineForTests } from "@/lib/voiceNotes/captureEngine";
import { registerDesktopCaptureExtras, type DesktopCaptureExtras } from "@/lib/voiceNotes/desktopCaptureExtras";
import {
  createFakeDesktopCaptureExtras,
  type FakeDesktopCaptureExtras,
  type FakeDesktopCaptureExtrasOptions,
} from "@/lib/voiceNotes/fakeDesktopCaptureExtras";
import { createFakeVoiceNotes } from "@/lib/voiceNotes/fakeVoiceNotes";
import {
  __setVoiceNotesForTests,
  type VoiceNotesPlugin,
} from "@/lib/voiceNotes/nativeVoiceNotes";
import {
  __setOnDeviceSttForTests,
  type OnDeviceSttPlugin,
  type OnDeviceSttStatus,
} from "@/lib/voiceNotes/onDeviceStt";
import { createRuntimeShim } from "../runtimeShim";
import type { HarnessScreen } from "../screen";
import { ShellApp } from "../ShellApp";
import { FROZEN_NOW } from "../stubs";

declare global {
  interface Window {
    /** The real recorder over the fake native plugin: the control calls in order. */
    exoDesktop?: { calls: string[] };
  }
}

const noop = () => {};

// A steady moderate level, re-sent so the ring stays active (it goes quiet 450ms after the last sample).
const STEADY_LEVEL = 0.15;
export const steadyLevel: RecorderValue["subscribeLevel"] = (listener) => {
  listener(STEADY_LEVEL);
  const timer = setInterval(() => listener(STEADY_LEVEL), 100);
  return () => clearInterval(timer);
};

const steadySystemLevels: RecorderValue["subscribeLevels"] = (listener) => {
  const sample = {
    level: 0.22,
    peak: 0.31,
    sources: {
      mic: { level: 0.15, peak: 0.25 },
      system: { level: 0.22, peak: 0.31 },
    },
  };
  listener(sample);
  const timer = setInterval(() => listener(sample), 100);
  return () => clearInterval(timer);
};

const PRIVATE_CLOUD_ON: VoiceNoteTranscriptionProps = {
  availability: "available",
  consented: true,
  maxSeconds: 600,
  jobs: new Map(),
  onTranscribe: noop,
  onTranscribePrivately: noop,
  onConsent: noop,
  onTurnOff: noop,
  onRecheck: noop,
};

const minutes = (m: number, s = 0) => (m * 60 + s) * 1000;

export const LIVE: Partial<RecorderValue> = {
  phase: "recording",
  mic: { state: "recording", reason: null },
  startedAt: FROZEN_NOW - minutes(12, 48),
  recordingId: "rec-harness",
  audioMs: minutes(12, 48),
  elapsedMs: minutes(12, 48),
  transcription: PRIVATE_CLOUD_ON,
  transcriber: {
    id: "private-cloud",
    identifySpeakers: false,
    source: "recording",
  },
  noteStatus: "ready",
  sheetOpen: true,
};

const SNAPSHOT: AudioInputsSnapshot = {
  inputs: [
    { id: "mac", name: "MacBook Pro Microphone", kind: "built_in" },
    { id: "airpods", name: "AirPods Pro", kind: "bluetooth" },
    { id: "usb", name: "USB Audio", kind: "usb" },
  ],
  selectedId: "mac",
  activeId: "mac",
};

export const INPUTS: NonNullable<DesktopRecorderSeed["inputs"]> = {
  list: async () => SNAPSHOT,
  select: async () => {},
  subscribe: () => noop,
};

const MODEL_READY: OnDeviceSttStatus = {
  models: [
    {
      id: "parakeet-tdt-0.6b-v3-int8",
      state: "ready",
      bytes: 1,
      totalBytes: 1,
      error: null,
    },
    { id: "silero-vad", state: "ready", bytes: 1, totalBytes: 1, error: null },
  ],
  pack: "full",
  autoDownload: true,
  download: { policy: "wifi", state: "idle" },
  engine: "parakeet",
  appleSpeech: "ready",
  queue: [],
};

export const ON_DEVICE_STT: OnDeviceSttPlugin = {
  status: async () => MODEL_READY,
  setAutoDownload: async () => {},
  downloadNow: async () => {},
  cancelDownload: async () => {},
  selectModel: async () => {},
  downloadModel: async () => {},
  deleteModel: async () => {},
  deleteModels: async () => {},
  installSpeechAssets: async () => {},
  enqueue: async () => {},
  enqueueAgain: async () => {},
  cancel: async () => {},
  addListener: async () => ({ remove: async () => {} }),
};

export function Frame({
  seed,
  recorder,
  start = false,
  noteSeed = {},
}: {
  seed: DesktopRecorderSeed;
  recorder?: Partial<RecorderValue>;
  start?: boolean;
  noteSeed?: NoteViewSeed;
}) {
  const platform = useContext(PlatformContext);
  const shim = useMemo(() => createRuntimeShim(), []);
  return (
    <NoteViewSeedContext.Provider value={noteSeed}>
      <DesktopRecorderSeedContext.Provider value={seed}>
        <ShellApp
          platform={platform}
          shim={shim}
          state="ready"
          recorder={recorder}
          inside={
            start ? <StartRecording /> : null
          }
        />
      </DesktopRecorderSeedContext.Provider>
    </NoteViewSeedContext.Provider>
  );
}

function screen(
  id: string,
  value: Partial<RecorderValue>,
  seed: DesktopRecorderSeed = {},
  platform: HarnessScreen["platform"] = "tauri",
  notes?: Partial<NotesUiFields>,
  noteSeed: NoteViewSeed = {},
): HarnessScreen {
  return {
    id: `recorder-final-desktop-${id}`,
    group: "recorder",
    layout: "pane",
    displayTitle: false,
    path: "/chat/capture",
    platform,
    render: () => {
      __setOnDeviceSttForTests(ON_DEVICE_STT);
      clearNotesUi();
      if (notes) updateNotesUi("rec-harness", () => notes);
      return (
        <Frame
          seed={{ inputs: INPUTS, ...seed }}
          recorder={{ subscribeLevel: steadyLevel, ...LIVE, ...value }}
          noteSeed={noteSeed}
        />
      );
    },
  };
}

// The Mac's Whisper as the engine and the ⚙︎ extras report it: a selected, downloaded model (or none).
function macWhisper(model: "ready" | "none", systemAudio = false): HarnessScreen["render"] {
  return () => {
    // The engine being installed makes the home read the parked recordings; the app's own engine answers that, here the fake plugin does.
    __setVoiceNotesForTests(createFakeVoiceNotes().plugin, { available: false });
    __setInstalledEngineForTests("tauri", {
      nativeShortcuts: false, presentRecorder: false, openSettings: false, micDeniedPresentation: false,
      background: true, localTranscription: false, desktopWhisper: model === "ready", offlineRecorder: true,
      nativeFileUpload: true,
    });
    const models = [{
      id: "LargeTurbo", label: "Whisper Large Turbo (Multilingual)", sizeBytes: 1_600_000_000,
      downloaded: model === "ready", selected: model === "ready", downloading: false, progress: null,
    }];
    registerDesktopCaptureExtras({
      models: {
        list: async () => models,
        get: async () => (model === "ready" ? "LargeTurbo" : null),
        select: async () => {},
        download: async () => {},
        onProgress: () => noop,
      },
      systemAudio: { get: async () => systemAudio, set: async () => {} },
      systemAudioConsent: { get: async () => true, set: async () => {} },
    } as unknown as DesktopCaptureExtras);
    return null;
  };
}

function whisperScreen(
  id: string,
  model: "ready" | "none",
  value: Partial<RecorderValue>,
  seed: DesktopRecorderSeed = {},
  systemAudio = false,
): HarnessScreen {
  const base = screen(id, { ...value, ...(systemAudio ? { subscribeLevels: steadySystemLevels } : {}) }, seed);
  const setUp = macWhisper(model, systemAudio);
  return { ...base, render: () => { setUp(); return base.render(); } };
}

/** `base` in the desktop app, which has live transcripts to offer; `after` runs once the view follows the downloads. */
function transcriptScreen(
  base: HarnessScreen,
  options: FakeDesktopCaptureExtrasOptions,
  after?: (fake: FakeDesktopCaptureExtras) => void,
): HarnessScreen {
  return {
    ...base,
    render: () => {
      const fake = createFakeDesktopCaptureExtras({ appleSpeech: true, ...options });
      const { models } = fake.extras;
      let ran = false;
      registerDesktopCaptureExtras({
        ...fake.extras,
        models: {
          ...models,
          onProgress: (listener) => {
            const stop = models.onProgress(listener);
            if (after && !ran) {
              ran = true;
              setTimeout(() => after(fake), 0);
            }
            return stop;
          },
        },
      });
      return base.render();
    },
  };
}

/** The Transcript tab with no live transcript running, in setup state `state`. */
function setupScreen(
  id: string,
  state: string,
  options: FakeDesktopCaptureExtrasOptions,
  after?: (fake: FakeDesktopCaptureExtras) => void,
  value: Partial<RecorderValue> = {},
): HarnessScreen {
  return transcriptScreen(
    {
      ...screen(id, { ...NOTED, ...value }, {}, "tauri", { open: true, view: "write", tab: "transcript" }, {
        inputs: INPUTS,
        liveTranscript: NO_LIVE_TRANSCRIPT,
      }),
      viewports: NOTE_VIEWPORTS,
      readyWhen: `[data-testid="live-transcript-setup"][data-state="${state}"]`,
    },
    options,
    after,
  );
}

// The real recorder over the fake native plugin, with each control call recorded for the test.
export function installNativePlugin(): VoiceNotesPlugin {
  registerDesktopCaptureExtras(createFakeDesktopCaptureExtras({ systemAudio: false, systemAudioConsent: true }).extras);
  const log = (window.exoDesktop ??= { calls: [] });
  const fake = createFakeVoiceNotes();
  const plugin: VoiceNotesPlugin = { ...fake.plugin };
  for (const name of ["pause", "resume", "stop", "discard"] as const) {
    const call = fake.plugin[name].bind(fake.plugin) as () => Promise<unknown>;
    (plugin as unknown as Record<string, () => Promise<unknown>>)[name] =
      async () => {
        log.calls.push(name);
        return call();
      };
  }
  __setVoiceNotesForTests(plugin, { available: true });
  return plugin;
}

// Starts a recording once the provider is ready and leaves the ring view open.
function StartRecording() {
  const recorder = useRecorder();
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    if (!recorder.ready || recorder.phase !== "idle") return;
    started.current = true;
    recorder.record();
  }, [recorder]);
  return null;
}

const interactiveScreen: HarnessScreen = {
  id: "recorder-final-desktop-interactive",
  group: "recorder",
  layout: "pane",
  displayTitle: false,
  path: "/chat/capture",
  platform: "tauri",
  interactive: true,
  render: () => {
    installNativePlugin();
    __setOnDeviceSttForTests(ON_DEVICE_STT);
    return <Frame seed={{ inputs: INPUTS }} start />;
  },
};

const NOTE_MD = [
  "# Sync with Hunter",
  "",
  "- **0:08** Hunter mentions the TTL setting",
  "- **0:20** Decision: ship the cache behind a flag",
  "",
  "Follow-ups:",
  "",
  "- [ ] Send the **benchmark** numbers",
  "- [ ] Write up the _rollout_ plan",
].join("\n");
const NOTED: Partial<RecorderValue> = {
  note: { md: NOTE_MD, moments: [] },
  noteStatus: "ready",
};

const SAMPLE_LIVE_TRANSCRIPT: LiveTranscriptSnapshot = {
  recordingId: "rec-harness",
  status: "live",
  provider: "Cohere Transcribe 2.0 Nano",
  reason: null,
  segments: [
    {
      id: "seg-1:1",
      channel: "remote",
      startMs: 2_000,
      endMs: 7_000,
      text: "Can we make the desktop floating bar smaller and let people drag it?",
    },
    // One sentence of 20 seconds without a pause, which the local model cuts in two.
    {
      id: "seg-1:2",
      channel: "mic",
      startMs: 8_000,
      endMs: 23_480,
      text: "Yes, and while we are at it I would like the transcript to follow the way people really talk, so when somebody explains a longer idea without stopping",
    },
    {
      id: "seg-1:3",
      channel: "mic",
      startMs: 23_480,
      endMs: 28_000,
      text: "it stays together in one bubble until they finish.",
    },
    // A real pause.
    {
      id: "seg-1:4",
      channel: "mic",
      startMs: 29_100,
      endMs: 32_000,
      text: "Then the next thought starts on its own line.",
    },
    {
      id: "seg-1:5",
      channel: "remote",
      startMs: 33_000,
      endMs: 36_000,
      text: "Good, that is much easier to read.",
    },
  ],
  partials: [
    {
      channel: "remote",
      startMs: 36_900,
      endMs: 38_500,
      text: "Let me also check",
    },
    {
      channel: "mic",
      startMs: 39_000,
      endMs: 41_000,
      text: "I will share the new version after",
    },
  ],
};

const NO_LIVE_TRANSCRIPT: LiveTranscriptSnapshot = {
  recordingId: "rec-harness",
  status: "unavailable",
  provider: null,
  reason: "Live transcripts are unavailable on this device. Your recording still transcribes when you stop.",
  segments: [],
  partials: [],
};

// The note view is drawn at desktop layouts only; the phone viewports show the phone recorder's notes sheet instead.
const NOTE_VIEWPORTS = ["tablet", "tablet-land", "desktop-min", "desktop", "text200-desktop"];

// The same recorder on a Mac that can download the live transcript: the download ends as soon as it is asked for.
const interactiveTranscriptScreen: HarnessScreen = {
  ...interactiveScreen,
  id: "recorder-final-desktop-interactive-transcript",
  render: () => {
    const rendered = interactiveScreen.render();
    const fake = createFakeDesktopCaptureExtras({ appleSpeech: true, systemAudioConsent: true });
    const { models } = fake.extras;
    registerDesktopCaptureExtras({
      ...fake.extras,
      models: {
        ...models,
        download: (id) => {
          const done = models.download(id);
          setTimeout(() => fake.finishDownload(id), 200);
          return done;
        },
      },
    });
    return rendered;
  },
};

export const recorderFinalDesktopScreens: HarnessScreen[] = [
  interactiveScreen,
  interactiveTranscriptScreen,
  screen("recording", {}),
  { ...whisperScreen("recording-system-audio", "ready", {}, {}, true), readyWhen: '[data-testid="desktop-system-audio-label"]', viewports: ["phone-land", "tablet", "tablet-land", "desktop-min", "desktop", "text200-desktop"] },
  screen("recording-web", {}, {}, "web"),
  screen("recording-notes", {
    note: { md: "Ask Dana about the launch date.", moments: [] },
  }),
  {
    ...transcriptScreen(screen("recording-transcript", {
      note: { md: "Ask Dana about the launch date.", moments: [] },
    }), {}),
    viewports: NOTE_VIEWPORTS,
  },
  screen("paused", { mic: { state: "paused", reason: "user" } }),
  screen("interrupted", {
    mic: { state: "needs_user", reason: "resume_not_allowed" },
  }),
  screen(
    "silenced",
    { mic: { state: "silenced", reason: "no_signal" } },
    { silencedSinceMs: FROZEN_NOW - 6000 },
  ),
  screen("countdown", {
    elapsedMs: minutes(170, 12),
    audioMs: minutes(170, 12),
    startedAt: FROZEN_NOW - minutes(170, 12),
  }),
  screen("mic-revoked", {
    mic: { state: "needs_user", reason: "permission_revoked" },
  }),
  screen("mic-denied", {
    phase: "idle",
    mic: { state: "idle", reason: null },
    permissionDenied: true,
    startedAt: null,
    audioMs: 0,
    elapsedMs: 0,
  }),
  {
    ...screen("note-write", NOTED, {}, "tauri", { open: true, view: "write" }, {
      inputs: INPUTS,
      liveTranscript: SAMPLE_LIVE_TRANSCRIPT,
    }),
    viewports: NOTE_VIEWPORTS,
    readyWhen: ".nv textarea",
  },
  {
    ...screen("note-audio-menu", NOTED, {}, "tauri", { open: true, view: "write" }, {
      inputs: INPUTS,
      defaultAudioMenuOpen: true,
      liveTranscript: SAMPLE_LIVE_TRANSCRIPT,
    }),
    viewports: NOTE_VIEWPORTS,
    readyWhen: '[data-testid="desktop-audio-menu"] [data-input-id="usb"]',
  },
  {
    ...screen("note-transcript", NOTED, {}, "tauri", { open: true, view: "write" }, {
      inputs: INPUTS,
      defaultTab: "transcript",
      liveTranscript: SAMPLE_LIVE_TRANSCRIPT,
    }),
    viewports: NOTE_VIEWPORTS,
    readyWhen: '[data-testid="desktop-live-transcript"]',
  },
  setupScreen("transcript-download", "available", {}),
  setupScreen("transcript-downloading", "downloading", { downloading: { "cohere-transcribe-2.0-nano": 0.42 } }),
  setupScreen("transcript-failed", "failed", { downloading: { "cohere-transcribe-2.0-nano": 0.42 } },
    (fake) => fake.failDownload("cohere-transcribe-2.0-nano", "offline")),
  setupScreen("transcript-ready", "ready", { downloaded: ["cohere-transcribe-2.0-nano"] }),
  setupScreen("transcript-ready-paused", "ready", { downloaded: ["cohere-transcribe-2.0-nano"] }, undefined,
    { mic: { state: "paused", reason: "user" } }),
  {
    ...screen("note-preview", NOTED, {}, "tauri", { open: true, view: "preview" }),
    viewports: NOTE_VIEWPORTS,
    readyWhen: ".nv textarea",
  },
  {
    ...screen("note-save-failed", NOTED, {}, "tauri", {
      open: true,
      view: "write",
      saveFailed: true,
    }),
    viewports: NOTE_VIEWPORTS,
    readyWhen: ".nv .nv-err",
  },
  {
    ...screen("note-loading", { noteStatus: "loading", note: null }, {}, "tauri", {
      open: true,
      view: "write",
    }),
    viewports: NOTE_VIEWPORTS,
    readyWhen: ".nv .pr-nwait",
  },
  screen("modes", {}, { defaultOpen: "modes" }),
  screen("via", {}, { defaultOpen: "via" }),
  whisperScreen("whisper-signed-out", "ready", { signedIn: false, transcriber: { id: "on-device", identifySpeakers: false, source: "default" } }),
  whisperScreen("whisper-signed-out-modes", "ready", { signedIn: false, transcriber: { id: "on-device", identifySpeakers: false, source: "default" } }, { defaultOpen: "modes" }),
  whisperScreen("whisper-signed-in-modes", "ready", { signedIn: true, transcriber: { id: "on-device", identifySpeakers: false, source: "default" } }, { defaultOpen: "modes" }),
  whisperScreen("whisper-no-model-modes", "none", { signedIn: true }, { defaultOpen: "modes" }),
  screen("discard", {}, { defaultOpen: "discard" }),
];
