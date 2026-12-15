import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { StaticRecorderProvider } from "@/capture/recorder/RecorderProvider";
import type { VoiceNoteTranscriptionProps } from "@/capture/recorder/transcriptionProps";
import { createFakeVoiceNotes } from "@/harness/fakeVoiceNotes";
import { PlatformContext } from "@/lib/platform";
import {
  __resetCaptureEngineForTests,
  __setInstalledEngineForTests,
  captureEngineAvailable,
  type CaptureCapabilities,
} from "@/lib/voiceNotes/captureEngine";
import { createFakeOnDeviceStt } from "@/lib/voiceNotes/fakeOnDeviceStt";
import { __setVoiceNotesForTests } from "@/lib/voiceNotes/nativeVoiceNotes";
import { __setOnDeviceSttForTests, OnDeviceStt } from "@/lib/voiceNotes/onDeviceStt";
import {
  __resetOnDeviceSttStoreForTests,
  __setDownloadPollMsForTests,
  onDeviceSttStore,
} from "@/lib/voiceNotes/onDeviceSttStore";
import { installDom } from "@/test/dom";
import { VoiceNotesTranscriberSettings } from "./VoiceNotesTranscriberSettings";

const WEB_LOCAL_CAPS: CaptureCapabilities = {
  nativeShortcuts: false,
  presentRecorder: false,
  openSettings: false,
  micDeniedPresentation: false,
  background: false,
  localTranscription: true,
  desktopWhisper: false,
  offlineRecorder: false,
  nativeFileUpload: false,
};

function availableTranscription(): VoiceNoteTranscriptionProps {
  const noop = () => {};
  return {
    availability: "available",
    consented: false,
    maxSeconds: 3600,
    jobs: new Map(),
    onTranscribe: noop,
    onConsent: noop,
    onTurnOff: noop,
    onRecheck: noop,
  };
}

describe("desktop web single local model controls", () => {
  let cleanDom: (() => void) | undefined;
  let root: Root | null = null;
  let host: HTMLElement;
  let previousStorage: PropertyDescriptor | undefined;
  const savedOnDevice = OnDeviceStt;
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const settle = () => act(async () => { for (let i = 0; i < 4; i++) await tick(); });

  beforeEach(() => {
    cleanDom = installDom();
    previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: window.localStorage });
    __resetOnDeviceSttStoreForTests();
    __setDownloadPollMsForTests(5);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    root = null;
    __resetCaptureEngineForTests();
    __setVoiceNotesForTests(null, { available: null });
    __setOnDeviceSttForTests(savedOnDevice);
    __resetOnDeviceSttStoreForTests();
    __setDownloadPollMsForTests(2000);
    if (previousStorage) Object.defineProperty(globalThis, "localStorage", previousStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
    cleanDom?.();
  });

  test("renders Download, Cancel, and Remove controls for Cohere Nano on desktop web", async () => {
    const voiceNotes = createFakeVoiceNotes();
    __setVoiceNotesForTests(voiceNotes.plugin, { available: false });
    await voiceNotes.plugin.setCaptureDefaults({
      accountDid: "did:example:web",
      transitionGen: 1,
      transcriber: "on-device",
      identifySpeakers: false,
    });
    __setInstalledEngineForTests("web", WEB_LOCAL_CAPS);
    expect(captureEngineAvailable()).toBe(true);

    const fakeStt = createFakeOnDeviceStt();
    let modelState: "absent" | "downloading" | "ready" = "absent";
    let modelBytes = 0;
    const totalBytes = 257_251_836;
    let cancelReject: ((err: Error) => void) | null = null;
    const statusSnapshot = () => ({
      models: [
        {
          id: "cohere-transcribe-2.0-nano" as const,
          label: "Cohere Transcribe 2.0 Nano",
          builtIn: false,
          foregroundOnly: false,
          state: modelState,
          bytes: modelBytes,
          totalBytes,
          error: null,
        },
      ],
      pack: "full" as const,
      autoDownload: true,
      download: { policy: "wifi" as const, state: modelState === "downloading" ? ("running" as const) : ("idle" as const) },
      engine: "cohere" as const,
      appleSpeech: "unsupported" as const,
      selectedModel: "cohere-transcribe-2.0-nano" as const,
      pausedReason: null,
      queue: [],
    });

    const plugin = {
      ...fakeStt.plugin,
      status: async () => statusSnapshot(),
      downloadModel: async () => {
        modelState = "downloading";
        modelBytes = 128_000_000;
        await new Promise<void>((_, reject) => {
          cancelReject = reject;
        });
      },
      cancelDownload: async () => {
        modelState = "absent";
        modelBytes = 0;
        cancelReject?.(Object.assign(new Error("Download cancelled"), { code: "download_cancelled" }));
        cancelReject = null;
      },
      deleteModel: async () => {
        modelState = "absent";
        modelBytes = 0;
      },
    };
    __setOnDeviceSttForTests(plugin);
    await act(async () => {
      await onDeviceSttStore.refresh();
      root!.render(
        <PlatformContext.Provider value="web">
          <StaticRecorderProvider value={{ signedIn: true, transcription: availableTranscription() }}>
            <VoiceNotesTranscriberSettings />
          </StaticRecorderProvider>
        </PlatformContext.Provider>,
      );
      await tick();
      await tick();
    });
    await settle();

    const getBtn = (label: string) =>
      Array.from(host.querySelectorAll('[data-testid="voice-notes-on-device-model"] button')).find(
        (el) => el.textContent === label,
      ) as HTMLButtonElement | undefined;

    expect(host.querySelector('[data-testid="ios-local-model-picker"]')).toBeNull();
    expect(getBtn("Get model")).toBeDefined();

    await act(async () => {
      getBtn("Get model")!.click();
      await tick();
    });
    await settle();
    expect(getBtn("Cancel")).toBeDefined();

    await act(async () => {
      getBtn("Cancel")!.click();
      await tick();
    });
    await settle();
    expect(getBtn("Get model")).toBeDefined();

    modelState = "ready";
    modelBytes = totalBytes;
    await act(async () => {
      await onDeviceSttStore.refresh();
      await tick();
    });
    await settle();
    expect(host.querySelector('[data-testid="voice-notes-on-device-model"]')?.textContent).toContain(
      "Cohere Transcribe 2.0 Nano: Ready",
    );
    expect(getBtn("Remove")).toBeDefined();

    await act(async () => {
      getBtn("Remove")!.click();
      await tick();
    });
    await settle();
    expect(getBtn("Get model")).toBeDefined();
  });
});
