// The desktop ⚙︎ Capture settings popover (D4) over a scripted DesktopCaptureExtras, in the Capture header's
// place: the app variant (nothing downloaded, one downloading, Large Turbo selected, Parakeet, a failed download,
// nothing registered, names in the call inside the Mac audio row it needs, the offer to record a call) and the web
// variant. The interactive screen exposes `window.exoCaptureSettings` for test/capture-settings.e2e.test.ts to drive
// the downloads and make calls fail.
import { useEffect, useState, type ReactNode } from "react";
import {
  CaptureSettings,
  type CaptureSettingsVariant,
} from "@/capture/recorder/final/desktop/CaptureSettings";
import type { Downloads } from "@/capture/recorder/final/desktop/captureSettingsModel";
import type { AudioInputsSource } from "@/capture/recorder/final/useAudioInputs";
import { useResolvedTheme } from "@/lib/theme";
import type { WhisperModelId } from "@/lib/voiceNotes/desktopCaptureExtras";
import {
  createFakeDesktopCaptureExtras,
  type FakeCall,
  type FakeDesktopCaptureExtrasOptions,
} from "@/lib/voiceNotes/fakeDesktopCaptureExtras";
import type { HarnessScreen } from "../screen";

declare global {
  interface Window {
    exoCaptureSettings?: {
      calls: string[];
      startExternalDownload: (id: WhisperModelId, fraction?: number | null) => void;
      emitProgress: (id: WhisperModelId, fraction: number) => void;
      finishDownload: (id: WhisperModelId) => void;
      failDownload: (id: WhisperModelId, message: string) => void;
      failNext: (call: FakeCall, message: string) => void;
    };
  }
}

const noop = () => {};

// The ⚙︎ lives on the desktop Capture header, which the rail (768 and up) and desktop layouts place.
const RAIL_MIN_WIDTH = 768;

const MICROPHONE: AudioInputsSource = {
  list: async () => ({
    inputs: [{ id: "mac", name: "MacBook Pro Microphone", kind: "built_in" }],
    selectedId: "mac",
    activeId: "mac",
  }),
  select: async () => {},
  subscribe: () => noop,
};

function Frame({
  children,
  outsideField = false,
}: {
  children: ReactNode;
  outsideField?: boolean;
}) {
  const theme = useResolvedTheme() === "dark" ? "night" : "day";
  return (
    <div
      className={`soft-skin soft-${theme}`}
      data-layout="desktop"
      style={{ position: "fixed", inset: 0, overflow: "hidden" }}
    >
      <header
        style={{
          display: "flex",
          alignItems: "center",
          gap: 12,
          padding: "24px 24px 0",
          maxWidth: 1200,
          margin: "0 auto",
        }}
      >
        <h1
          style={{
            flex: 1,
            margin: 0,
            fontFamily: "var(--soft-title-font)",
            fontVariationSettings: '"SOFT" 100',
            fontWeight: 400,
            fontSize: 40,
            lineHeight: 1,
          }}
        >
          Capture
        </h1>
        {outsideField && (
          <input
            aria-label="Find a note"
            style={{ font: "inherit", padding: "4px 8px" }}
          />
        )}
        {children}
      </header>
    </div>
  );
}

function Settings({
  variant,
  fake,
  noExtras = false,
  initialDownloads,
  interactive = false,
}: {
  variant: CaptureSettingsVariant;
  fake?: FakeDesktopCaptureExtrasOptions;
  noExtras?: boolean;
  initialDownloads?: Downloads;
  interactive?: boolean;
}) {
  const [scripted] = useState(() => createFakeDesktopCaptureExtras(fake));
  useEffect(() => {
    if (!interactive) return;
    window.exoCaptureSettings = {
      calls: scripted.calls,
      startExternalDownload: scripted.startExternalDownload,
      emitProgress: scripted.emitProgress,
      finishDownload: scripted.finishDownload,
      failDownload: scripted.failDownload,
      failNext: scripted.failNext,
    };
  }, [interactive, scripted]);
  return (
    <Frame outsideField={interactive}>
      <span style={{ fontWeight: 600, fontSize: 14, color: "var(--dim)" }}>
        Library
      </span>
      <CaptureSettings
        variant={variant}
        inputs={MICROPHONE}
        extras={noExtras ? null : scripted.extras}
        defaultOpen={!interactive}
        initialDownloads={initialDownloads}
      />
    </Frame>
  );
}

const COHERE_2B: FakeDesktopCaptureExtrasOptions = {
  downloaded: ["cohere-transcribe-2.0"],
  selected: "cohere-transcribe-2.0",
  systemAudio: true,
};

function screen(
  name: string,
  render: () => ReactNode,
  options: { interactive?: boolean; readyWhen?: string; scrollTo?: string } = {},
): HarnessScreen {
  return {
    id: `capture-settings-${name}`,
    group: "recorder",
    layout: "pane",
    displayTitle: false,
    minViewportWidth: RAIL_MIN_WIDTH,
    readyWhen: "[data-testid=settings-mic]",
    ...options,
    render,
  };
}

export const captureSettingsScreens: HarnessScreen[] = [
  screen("app-none", () => (
    <Settings
      variant="app"
      fake={{ downloaded: [], selected: null }}
    />
  )),
  screen("app-downloading", () => (
    <Settings
      variant="app"
      fake={{
        downloaded: ["cohere-transcribe-2.0-nano"],
        selected: "cohere-transcribe-2.0-nano",
        downloading: { "cohere-transcribe-2.0": 0.4 },
      }}
    />
  ), { readyWhen: ".cs-progress" }),
  screen("app-selected", () => <Settings variant="app" fake={COHERE_2B} />),
  screen("app-error", () => (
    <Settings
      variant="app"
      fake={COHERE_2B}
      initialDownloads={{
        "cohere-transcribe-2.0-nano": { status: "error", message: "The network dropped" },
      }}
    />
  )),
  // Parakeet 110M alongside Cohere: selected and on disk; and downloading.
  screen("app-parakeet", () => (
    <Settings variant="app" fake={{ downloaded: ["cohere-transcribe-2.0-nano", "parakeet-tdt-110m-en"],
      selected: "parakeet-tdt-110m-en", systemAudio: true }} />
  )),
  screen("app-parakeet-downloading", () => (
    <Settings variant="app" fake={{ downloaded: ["cohere-transcribe-2.0-nano"], selected: "cohere-transcribe-2.0-nano",
      downloading: { "parakeet-tdt-110m-en": 0.63 } }} />
  ), { readyWhen: ".cs-progress" }),
  screen("app-unavailable", () => <Settings variant="app" noExtras />, {
    readyWhen: "[data-testid=settings-unavailable]",
  }),
  // Names in the call needs the Mac's audio: the names row is nested in that row, here on and waiting for macOS.
  screen("app-call-names", () => (
    <Settings variant="app" fake={{ ...COHERE_2B, callNames: { enabled: true, permission: "missing" } }} />
  ), { readyWhen: "[data-testid=switch-system-audio] ~ div [data-testid=call-names-open-settings]" }),
  // Both off: the nested row with nothing else on it.
  screen("app-call-names-off", () => (
    <Settings variant="app" fake={{ ...COHERE_2B, systemAudio: false, callNames: {} }} />
  ), { readyWhen: "[data-testid=switch-system-audio] ~ div [data-testid=switch-call-names]" }),
  // Offer to record when a call starts: the first row of Meetings, on (its default), beside the other switches.
  screen("app-call-prompt", () => (
    <Settings variant="app" fake={{ ...COHERE_2B, callNames: {}, callPrompt: {} }} />
  ), { readyWhen: "[data-testid=switch-call-prompt][aria-checked=true]", scrollTo: "#cs-meet-h" }),
  screen("web", () => <Settings variant="microphone-only" />),
  screen(
    "interactive",
    () => (
      <Settings
        variant="app"
        interactive
        fake={{
          appleSpeech: true,
          downloaded: ["apple-speech", "cohere-transcribe-2.0-nano"],
          selected: "apple-speech",
        }}
      />
    ),
    { interactive: true, readyWhen: "[data-testid=capture-settings-button]" },
  ),
  screen(
    "interactive-none",
    () => (
      <Settings
        variant="app"
        interactive
        fake={{ downloaded: [], selected: null }}
      />
    ),
    { interactive: true, readyWhen: "[data-testid=capture-settings-button]" },
  ),
];
