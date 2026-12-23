import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { __resetDesktopUpdateForTests, __setDesktopUpdateForTests } from "@/lib/desktopUpdate";
import { PlatformContext } from "@/lib/platform";
import { __resetPwaForTests } from "@/lib/pwa";
import { __setPwaStateForTests } from "@/lib/pwa";
import { __resetPwaPromptVisibilityForTests } from "@/lib/pwaPromptVisibility";
import { installPillHeights } from "@/test/pillHeights";
import { PwaPrompts } from "@/components/pwa-prompts";
import { setSignedIn } from "@/lib/signedIn";
import { readTranscriberPreference } from "@/lib/voiceNotes/transcriberPreference";
import { __resetCaptureEngineForTests, __setInstalledEngineForTests, type CaptureCapabilities } from "@/lib/voiceNotes/captureEngine";
import { registerDesktopCaptureExtras } from "@/lib/voiceNotes/desktopCaptureExtras";
import { createFakeDesktopCaptureExtras } from "@/lib/voiceNotes/fakeDesktopCaptureExtras";
import { createFakeOnDeviceStt } from "@/lib/voiceNotes/fakeOnDeviceStt";
import { createFakeVoiceNotes } from "@/lib/voiceNotes/fakeVoiceNotes";
import { __setVoiceNotesForTests } from "@/lib/voiceNotes/nativeVoiceNotes";
import { __setOnDeviceSttForTests, type OnDeviceSttPlugin, type OnDeviceSttStatus } from "@/lib/voiceNotes/onDeviceStt";
import {
  __resetOnDeviceSttStoreForTests,
  __setDownloadPollMsForTests,
  onDeviceSttStore,
} from "@/lib/voiceNotes/onDeviceSttStore";
import { installDom } from "@/test/dom";
import { setCaptureSettingsOpen } from "./final/desktop/openCaptureSettings";
import { __resetLocalModelOfferDismissedForTests } from "./localModelOffer";
import { LocalModelOfferPill } from "./LocalModelOfferPill";

const DESKTOP_CAPS: CaptureCapabilities = {
  nativeShortcuts: false,
  presentRecorder: false,
  openSettings: false,
  micDeniedPresentation: false,
  background: false,
  localTranscription: false,
  desktopWhisper: false,
  offlineRecorder: true,
  nativeFileUpload: false,
};

const MOBILE_CAPS: CaptureCapabilities = {
  nativeShortcuts: true,
  presentRecorder: true,
  openSettings: true,
  micDeniedPresentation: true,
  background: true,
  localTranscription: true,
  desktopWhisper: false,
  offlineRecorder: true,
  nativeFileUpload: true,
};

const WEB_NO_LOCAL_CAPS: CaptureCapabilities = {
  nativeShortcuts: false,
  presentRecorder: false,
  openSettings: false,
  micDeniedPresentation: false,
  background: false,
  localTranscription: false,
  desktopWhisper: false,
  offlineRecorder: true,
  nativeFileUpload: false,
};

const WEB_LOCAL_CAPS: CaptureCapabilities = {
  ...WEB_NO_LOCAL_CAPS,
  localTranscription: true,
};

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let restoreDom: (() => void) | null = null;
let previousStorage: PropertyDescriptor | undefined;

const settle = (ms = 25) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

function buttonByText(container: ParentNode, text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find((button) => button.textContent?.trim() === text);
}

async function mount(
  platform: "tauri" | "ios" | "android" | "web",
  props: { enabled?: boolean; signedOut?: boolean } = {},
) {
  await act(async () => {
    root!.render(
      <PlatformContext.Provider value={platform}>
        <LocalModelOfferPill enabled={props.enabled ?? true} signedOut={props.signedOut ?? false} />
      </PlatformContext.Provider>,
    );
  });
  await settle();
}

beforeEach(() => {
  restoreDom = installDom();
  previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: window.localStorage });
  window.localStorage.clear();
  __resetLocalModelOfferDismissedForTests();
  __resetOnDeviceSttStoreForTests();
  __resetCaptureEngineForTests();
  __resetDesktopUpdateForTests();
  __resetPwaForTests();
  __setDownloadPollMsForTests(5);
  registerDesktopCaptureExtras(null);
  setCaptureSettingsOpen(false);
  const voiceNotes = createFakeVoiceNotes();
  __setVoiceNotesForTests(voiceNotes.plugin, { available: true });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  host?.remove();
  host = null;
  registerDesktopCaptureExtras(null);
  setCaptureSettingsOpen(false);
  __resetOnDeviceSttStoreForTests();
  __resetCaptureEngineForTests();
  __resetDesktopUpdateForTests();
  __resetPwaForTests();
  __resetLocalModelOfferDismissedForTests();
  if (previousStorage) Object.defineProperty(globalThis, "localStorage", previousStorage);
  restoreDom?.();
  restoreDom = null;
});

describe("LocalModelOfferPill on desktop (tauri)", () => {
  test("offers Cohere Transcribe 2.0, downloads in background, hides status without cancelling, selects model, and shows ready", async () => {
    __setInstalledEngineForTests("tauri", DESKTOP_CAPS);
    const fake = createFakeDesktopCaptureExtras({
      appleSpeech: true,
      cohere2B: true,
      cohereNano: true,
      parakeet: true,
      downloaded: [],
      selected: null,
    });
    registerDesktopCaptureExtras(fake.extras);

    await mount("tauri");

    const pill = host!.querySelector('[data-testid="local-model-offer-pill"]');
    expect(pill).not.toBeNull();
    expect(pill!.textContent).toContain("Cohere Transcribe 2.0");
    expect(pill!.textContent).toContain("Local transcription · 2.1 GB");

    await act(async () => {
      buttonByText(pill!, "Download")!.click();
    });
    await settle();

    expect(fake.calls).toContain("models.download:cohere-transcribe-2.0");
    expect(host!.querySelector('[data-testid="local-model-download-pill"]')).not.toBeNull();

    await act(async () => {
      fake.emitProgress("cohere-transcribe-2.0", 0.42);
    });
    await settle();
    expect(host!.querySelector('[data-testid="local-model-download-pill"]')!.textContent).toContain(
      "Downloading Cohere Transcribe 2.0 · 42%",
    );

    // Clicking X hides only the status pill; download continues in background.
    await act(async () => {
      host!.querySelector<HTMLButtonElement>('button[aria-label="Hide download status"]')!.click();
    });
    await settle();
    expect(host!.querySelector('[data-testid="local-model-download-pill"]')).toBeNull();

    await act(async () => {
      fake.finishDownload("cohere-transcribe-2.0");
    });
    await settle();

    expect(fake.calls).toContain("models.select:cohere-transcribe-2.0");
    const readyPill = host!.querySelector('[data-testid="local-model-ready-pill"]');
    expect(readyPill).not.toBeNull();
    expect(readyPill!.textContent).toContain("Cohere Transcribe 2.0 ready");
  });

  test("offers Cohere Transcribe 2.0 Nano when desktop omits 2.0 (< 12 GiB RAM)", async () => {
    __setInstalledEngineForTests("tauri", DESKTOP_CAPS);
    const fake = createFakeDesktopCaptureExtras({
      cohere2B: false,
      cohereNano: true,
      parakeet: true,
      downloaded: [],
      selected: null,
    });
    registerDesktopCaptureExtras(fake.extras);

    await mount("tauri");

    const pill = host!.querySelector('[data-testid="local-model-offer-pill"]');
    expect(pill).not.toBeNull();
    expect(pill!.textContent).toContain("Cohere Transcribe 2.0 Nano");
    expect(pill!.textContent).toContain("Local transcription · 446 MB");
  });

  test("persists No thanks dismissal across remount", async () => {
    __setInstalledEngineForTests("tauri", DESKTOP_CAPS);
    const fake = createFakeDesktopCaptureExtras({ downloaded: [], selected: null });
    registerDesktopCaptureExtras(fake.extras);

    await mount("tauri");
    await act(async () => {
      buttonByText(host!, "No thanks")!.click();
    });
    await settle();
    expect(host!.querySelector('[data-testid="local-model-offer-pill"]')).toBeNull();

    await act(async () => { root!.unmount(); });
    root = createRoot(host!);
    await mount("tauri");
    expect(host!.querySelector('[data-testid="local-model-offer-pill"]')).toBeNull();
  });

  test("shows retryable error pill on download failure and supports Retry and No thanks", async () => {
    __setInstalledEngineForTests("tauri", DESKTOP_CAPS);
    const fake = createFakeDesktopCaptureExtras({ downloaded: [], selected: null });
    registerDesktopCaptureExtras(fake.extras);

    await mount("tauri");
    await act(async () => {
      buttonByText(host!, "Download")!.click();
    });
    await settle();

    await act(async () => {
      fake.failDownload("cohere-transcribe-2.0", "Network lost");
    });
    await settle();

    const errorPill = host!.querySelector('[data-testid="local-model-error-pill"]');
    expect(errorPill).not.toBeNull();
    expect(errorPill!.textContent).toContain("Couldn’t download Cohere Transcribe 2.0");

    await act(async () => {
      buttonByText(errorPill!, "Retry")!.click();
    });
    await settle();
    expect(fake.calls.filter((call) => call === "models.download:cohere-transcribe-2.0").length).toBe(2);
    expect(host!.querySelector('[data-testid="local-model-download-pill"]')).not.toBeNull();
  });
});

describe("LocalModelOfferPill on mobile and web", () => {
  test("offers Cohere Transcribe 2.0 Nano on iOS, downloads, and selects when ready", async () => {
    __setInstalledEngineForTests("native", MOBILE_CAPS);
    const fake = createFakeOnDeviceStt("full");
    const calls: string[] = [];
    const wrapped: OnDeviceSttPlugin = {
      ...fake.plugin,
      async downloadModel(options) {
        calls.push(`downloadModel:${options.id}`);
        return fake.plugin.downloadModel(options);
      },
      async selectModel(options) {
        calls.push(`selectModel:${options.id}`);
        return fake.plugin.selectModel(options);
      },
    };
    __setOnDeviceSttForTests(wrapped);
    fake.controls.useIosModels({
      ramBytes: 8_000_000_000,
      appleSpeech: "asset_missing",
      selected: "apple-speech",
      ready: [],
    });
    await onDeviceSttStore.refresh();

    await mount("ios");

    const pill = host!.querySelector('[data-testid="local-model-offer-pill"]');
    expect(pill).not.toBeNull();
    expect(pill!.textContent).toContain("Cohere Transcribe 2.0 Nano");
    expect(pill!.textContent).toContain("Local transcription · 446 MB");

    await act(async () => {
      buttonByText(pill!, "Download")!.click();
    });
    await settle();
    expect(calls).toContain("downloadModel:cohere-transcribe-2.0-nano");

    await act(async () => {
      fake.controls.downloadProgress("cohere-transcribe-2.0-nano", 222_782_654);
    });
    await settle();
    expect(host!.querySelector('[data-testid="local-model-download-pill"]')!.textContent).toContain(
      "Downloading Cohere Transcribe 2.0 Nano · 50%",
    );

    await act(async () => {
      fake.controls.completeDownload("cohere-transcribe-2.0-nano");
    });
    await settle();
    expect(calls).toContain("selectModel:cohere-transcribe-2.0-nano");
    expect(host!.querySelector('[data-testid="local-model-ready-pill"]')!.textContent).toContain(
      "Cohere Transcribe 2.0 Nano ready",
    );
  });

  test("offers Android native pack, invokes downloadNow({ allowCellular: false }), and shows Waiting for Wi-Fi", async () => {
    __setInstalledEngineForTests("native", MOBILE_CAPS);
    const fake = createFakeOnDeviceStt("full");
    let downloadNowArgs: { allowCellular: boolean } | null = null;
    const statusListeners = new Set<(status: OnDeviceSttStatus) => void>();
    const makeStatus = (downloadState: OnDeviceSttStatus["download"]["state"]): OnDeviceSttStatus => ({
      models: [
        { id: "parakeet-tdt-0.6b-v3-int8", state: "absent", bytes: 0, totalBytes: 670_478_772, error: null },
        { id: "parakeet-tdt-110m-en-int8", state: "absent", bytes: 0, totalBytes: 136_490_421, error: null },
        { id: "silero-vad", state: "absent", bytes: 0, totalBytes: 643_854, error: null },
      ],
      pack: "full",
      autoDownload: false,
      download: { policy: "wifi", state: downloadState },
      engine: "none",
      appleSpeech: "unsupported",
      queue: [],
    });
    let current = makeStatus("idle");
    let resolveDownload: (() => void) | null = null;
    const wrapped: OnDeviceSttPlugin = {
      ...fake.plugin,
      async status() { return current; },
      async downloadNow(options) {
        downloadNowArgs = options;
        current = makeStatus("waiting_for_network");
        for (const listener of statusListeners) listener(current);
        await new Promise<void>((resolve) => { resolveDownload = resolve; });
      },
      async addListener(event: string, listener: unknown) {
        if (event === "status") {
          const cb = listener as (status: OnDeviceSttStatus) => void;
          statusListeners.add(cb);
          return { remove: async () => { statusListeners.delete(cb); } };
        }
        return { remove: async () => {} };
      },
    } as OnDeviceSttPlugin;
    __setOnDeviceSttForTests(wrapped);
    await onDeviceSttStore.refresh();

    await mount("android");

    const pill = host!.querySelector('[data-testid="local-model-offer-pill"]');
    expect(pill).not.toBeNull();
    expect(pill!.textContent).toContain("Parakeet TDT 0.6B v3");
    expect(pill!.textContent).toContain("671 MB");

    await act(async () => {
      buttonByText(pill!, "Download")!.click();
    });
    await settle();
    expect(downloadNowArgs).toEqual({ allowCellular: false });
    expect(host!.querySelector('[data-testid="local-model-download-pill"]')!.textContent).toContain(
      "Waiting for Wi-Fi · Parakeet TDT 0.6B v3",
    );
    await act(async () => {
      resolveDownload?.();
    });
    await settle();
  });

  test("hides on unsupported web and shows Cohere Transcribe 2.0 Nano when web local transcription is enabled", async () => {
    __setInstalledEngineForTests("web", WEB_NO_LOCAL_CAPS);
    await mount("web");
    expect(host!.querySelector('[data-testid="local-model-offer-pill"]')).toBeNull();

    __setInstalledEngineForTests("web", WEB_LOCAL_CAPS);
    const webPlugin: OnDeviceSttPlugin = {
      async status() {
        return {
          models: [
            {
              id: "cohere-transcribe-2.0-nano",
              label: "Cohere Transcribe 2.0 Nano",
              builtIn: false,
              foregroundOnly: false,
              state: "absent",
              bytes: 0,
              totalBytes: 445_565_308,
              error: null,
            },
          ],
          pack: "full",
          autoDownload: true,
          download: { policy: "wifi", state: "idle" },
          engine: "cohere",
          appleSpeech: "unsupported",
          selectedModel: "cohere-transcribe-2.0-nano",
          queue: [],
        };
      },
      async installSpeechAssets() {},
      async setAutoDownload() {},
      async downloadNow() {},
      async cancelDownload() {},
      async deleteModels() {},
      async selectModel() {},
      async downloadModel() {},
      async deleteModel() {},
      async enqueue() {},
      async enqueueAgain() {},
      async cancel() {},
      async addListener() { return { remove: async () => {} }; },
    };
    __setOnDeviceSttForTests(webPlugin);
    await onDeviceSttStore.refresh();

    await mount("web");
    const pill = host!.querySelector('[data-testid="local-model-offer-pill"]');
    expect(pill).not.toBeNull();
    expect(pill!.textContent).toContain("Cohere Transcribe 2.0 Nano");
  });
});

describe("LocalModelOfferPill suppression guards", () => {
  test("hides when signed out, when Capture settings is open, or when a desktop update toast is ready", async () => {
    __setInstalledEngineForTests("tauri", DESKTOP_CAPS);
    const fake = createFakeDesktopCaptureExtras({ downloaded: [], selected: null });
    registerDesktopCaptureExtras(fake.extras);

    await mount("tauri", { signedOut: true });
    expect(host!.querySelector('[data-testid="local-model-offer-pill"]')).toBeNull();

    await mount("tauri", { signedOut: false });
    expect(host!.querySelector('[data-testid="local-model-offer-pill"]')).not.toBeNull();

    await act(async () => { setCaptureSettingsOpen(true); });
    await settle();
    expect(host!.querySelector('[data-testid="local-model-offer-pill"]')).toBeNull();

    await act(async () => { setCaptureSettingsOpen(false); });
    await settle();
    expect(host!.querySelector('[data-testid="local-model-offer-pill"]')).not.toBeNull();

    await act(async () => {
      __setDesktopUpdateForTests({ phase: "ready", version: "0.35.0", recordingBlocked: false });
    });
    await settle();
    expect(host!.querySelector('[data-testid="local-model-offer-pill"]')).toBeNull();
  });
});

const PILLS = '[data-testid^="local-model-"]';
const pillText = () => host!.querySelector('[data-testid="local-model-pill-host"]')?.textContent ?? null;

async function mountAt(platform: "tauri" | "ios", onRecordingPage: boolean, withPrompts = false, signedOut = false) {
  await act(async () => {
    root!.render(
      <PlatformContext.Provider value={platform}>
        <LocalModelOfferPill enabled signedOut={signedOut} onRecordingPage={onRecordingPage} />
        {withPrompts && <PwaPrompts />}
      </PlatformContext.Provider>,
    );
  });
  await settle();
}

async function click(text: string) {
  await act(async () => { buttonByText(host!, text)!.click(); });
  await settle();
}

describe("LocalModelOfferPill shows only on the Recording page", () => {
  const nano = "cohere-transcribe-2.0-nano";
  const desktop = () => {
    __setInstalledEngineForTests("tauri", DESKTOP_CAPS);
    const fake = createFakeDesktopCaptureExtras({ cohere2B: false, downloaded: [], selected: null });
    registerDesktopCaptureExtras(fake.extras);
    return fake;
  };

  test("the offer is hidden elsewhere, without reading the model list, and shows on the page", async () => {
    const fake = desktop();
    await mountAt("tauri", false);
    expect(host!.querySelector(PILLS)).toBeNull();
    expect(fake.calls).not.toContain("models.list");

    await mountAt("tauri", true);
    expect(host!.querySelector('[data-testid="local-model-offer-pill"]')).not.toBeNull();

    await mountAt("tauri", false);
    expect(host!.querySelector(PILLS)).toBeNull();
  });

  test("a download hides on another page and shows its latest progress on return", async () => {
    const fake = desktop();
    await mountAt("tauri", true);
    await click("Download");
    await act(async () => { fake.emitProgress(nano, 0.4); });
    expect(pillText()).toContain("Downloading Cohere Transcribe 2.0 Nano · 40%");

    await mountAt("tauri", false);
    expect(host!.querySelector(PILLS)).toBeNull();
    await act(async () => { fake.emitProgress(nano, 0.98); });
    expect(host!.querySelector(PILLS)).toBeNull();

    await mountAt("tauri", true);
    expect(pillText()).toContain("Downloading Cohere Transcribe 2.0 Nano · 98%");
  });

  test("a download that finishes on another page is selected and made the default, with no pill there", async () => {
    window.localStorage.setItem("exo.voiceNotes.transcriber", "private-cloud");
    const fake = desktop();
    await mountAt("tauri", true);
    await click("Download");
    await mountAt("tauri", false);
    expect(readTranscriberPreference().transcriber).toBe("private-cloud");

    await act(async () => { fake.finishDownload(nano); });
    await settle();
    expect(fake.calls).toContain(`models.select:${nano}`);
    expect(readTranscriberPreference().transcriber).toBe("on-device");
    expect(host!.querySelector(PILLS)).toBeNull();

    // Back within the ready note's few seconds: it says ready, and never offers the model again.
    await mountAt("tauri", true);
    expect(host!.querySelector('[data-testid="local-model-ready-pill"]')).not.toBeNull();
    expect(host!.querySelector('[data-testid="local-model-offer-pill"]')).toBeNull();
    await mountAt("tauri", false);
    expect(host!.querySelector(PILLS)).toBeNull();
  });

  test("a download that fails on another page offers Retry on return", async () => {
    const fake = desktop();
    await mountAt("tauri", true);
    await click("Download");
    await mountAt("tauri", false);
    await act(async () => { fake.failDownload(nano, "Network lost"); });
    await settle();
    expect(host!.querySelector(PILLS)).toBeNull();

    await mountAt("tauri", true);
    expect(host!.querySelector('[data-testid="local-model-error-pill"]')).not.toBeNull();
    expect(buttonByText(host!, "Retry")).toBeDefined();
  });

  test("a download that ended elsewhere leaves no stale progress behind", async () => {
    const fake = desktop();
    await mountAt("tauri", true);
    await act(async () => {
      void fake.extras.models.download(nano);
      fake.emitProgress(nano, 0.5);
    });
    await settle();
    expect(pillText()).toContain("50%");

    await mountAt("tauri", false);
    await act(async () => { fake.finishDownload(nano); });
    await mountAt("tauri", true);
    expect(host!.querySelector(PILLS)).toBeNull();
  });

  const lists = (fake: ReturnType<typeof desktop>) => fake.calls.filter((call) => call === "models.list").length;

  test("once its download is over, other pages never read the model list, not even after signing out and in", async () => {
    for (const end of ["finish", "fail"] as const) {
      const fake = desktop();
      await mountAt("tauri", true);
      await click("Download");
      await mountAt("tauri", false);
      await act(async () => {
        if (end === "finish") fake.finishDownload(nano);
        else fake.failDownload(nano, "Network lost");
      });
      await settle();

      // A later download from Settings is not the pill's to follow here.
      const before = lists(fake);
      await act(async () => {
        void fake.extras.models.download(nano);
        fake.emitProgress(nano, 0.5);
        fake.finishDownload(nano);
      });
      await mountAt("tauri", false, false, true);
      await mountAt("tauri", false);
      expect(lists(fake)).toBe(before);
      await act(async () => root!.render(null));
    }
  });

  test("coming back reads the model list again: a model that Settings downloaded since is neither offered nor failed", async () => {
    const fake = desktop();
    await mountAt("tauri", true);
    await click("Download");
    await act(async () => { fake.failDownload(nano, "Network lost"); });
    await settle();
    await mountAt("tauri", false);
    await act(async () => {
      void fake.extras.models.download(nano);
      fake.finishDownload(nano);
    });

    const before = lists(fake);
    await mountAt("tauri", true);
    expect(lists(fake)).toBe(before + 1);
    expect(host!.querySelector(PILLS)).toBeNull();
  });

  test("coming back while its download still runs reads the model list again too", async () => {
    const fake = desktop();
    await mountAt("tauri", true);
    expect(lists(fake)).toBe(1);
    await click("Download");
    await mountAt("tauri", false);
    const before = lists(fake);
    await mountAt("tauri", true);
    expect(lists(fake)).toBe(before + 1);
  });

  test("signing out clears a failed download, and one that fails later stays out of the next account", async () => {
    const fake = desktop();
    const error = () => host!.querySelector('[data-testid="local-model-error-pill"]');
    await mountAt("tauri", true);
    await click("Download");
    await act(async () => { fake.failDownload(nano, "Network lost"); });
    await settle();
    expect(error()).not.toBeNull();
    await mountAt("tauri", true, false, true);
    await mountAt("tauri", true);
    expect(error()).toBeNull();
    expect(host!.querySelector('[data-testid="local-model-offer-pill"]')).not.toBeNull();

    await click("Download");
    await mountAt("tauri", true, false, true);
    await mountAt("tauri", true);
    await act(async () => { fake.failDownload(nano, "Network lost"); });
    await settle();
    expect(error()).toBeNull();
  });

  test("signing out brings a hidden download's status back for the next account", async () => {
    const fake = desktop();
    await mountAt("tauri", true);
    await click("Download");
    await act(async () => { fake.emitProgress(nano, 0.4); });
    await act(async () => { host!.querySelector<HTMLButtonElement>('button[aria-label="Hide download status"]')!.click(); });
    const download = () => host!.querySelector('[data-testid="local-model-download-pill"]');
    expect(download()).toBeNull();
    await mountAt("tauri", true, false, true);
    await mountAt("tauri", true);
    expect(download()).not.toBeNull();
  });

  test("on the iPhone, a download that finishes on another page is selected and made the default", async () => {
    __setInstalledEngineForTests("native", MOBILE_CAPS);
    const fake = createFakeOnDeviceStt("full");
    const selected: string[] = [];
    __setOnDeviceSttForTests({
      ...fake.plugin,
      async selectModel(options) {
        selected.push(options.id);
        return fake.plugin.selectModel(options);
      },
    });
    fake.controls.useIosModels({ ramBytes: 8_000_000_000, appleSpeech: "asset_missing", selected: "apple-speech", ready: [] });
    window.localStorage.setItem("exo.voiceNotes.transcriber", "private-cloud");
    await onDeviceSttStore.refresh();

    await mountAt("ios", true);
    await click("Download");
    await mountAt("ios", false);
    expect(host!.querySelector(PILLS)).toBeNull();
    await act(async () => { fake.controls.completeDownload(nano); });
    await settle();
    expect(selected).toContain(nano);
    expect(readTranscriberPreference().transcriber).toBe("on-device");
    expect(host!.querySelector(PILLS)).toBeNull();
  });

  test("App passes the Recording page, and no share link or sign-in screen", () => {
    const app = readFileSync(join(import.meta.dir, "../../App.tsx"), "utf8");
    const pill = app.slice(app.indexOf("<LocalModelOfferPill"), app.indexOf("/>", app.indexOf("<LocalModelOfferPill")));
    expect(pill).toContain('screen.id === "capture"');
    expect(pill).toContain("!shareToken");
    expect(pill).toContain("!isShareLinkPath(location.pathname)");
    expect(pill).toContain("!nativeSignInFlow.screenShown");
  });
});

describe("LocalModelOfferPill and the update and install prompts take turns", () => {
  beforeEach(() => {
    __resetPwaPromptVisibilityForTests();
    __setInstalledEngineForTests("tauri", DESKTOP_CAPS);
    registerDesktopCaptureExtras(createFakeDesktopCaptureExtras({ downloaded: [], selected: null }).extras);
  });
  afterEach(async () => {
    await act(async () => setSignedIn(false));
  });

  const offer = () => host!.querySelector('[data-testid="local-model-offer-pill"]');

  async function yieldsTo(action: string, dismiss: string) {
    expect(buttonByText(host!, action)).toBeDefined();
    expect(offer()).toBeNull();
    await act(async () => { host!.querySelector<HTMLButtonElement>(`button[aria-label="${dismiss}"]`)!.click(); });
    expect(buttonByText(host!, action)).toBeUndefined();
    expect(offer()).not.toBeNull();
  }

  test("the desktop update", async () => {
    await mountAt("tauri", true, true);
    expect(offer()).not.toBeNull();
    await act(async () => { __setDesktopUpdateForTests({ phase: "ready", version: "0.37.0", recordingBlocked: false }); });
    await yieldsTo("Restart to update", "Later");
  });

  test("the web update", async () => {
    await mountAt("tauri", true, true);
    await act(async () => { __setPwaStateForTests({ updateReady: true }); });
    await yieldsTo("Reload", "Later");
  });

  test("the install offer", async () => {
    await mountAt("tauri", true, true);
    await act(async () => {
      setSignedIn(true);
      __setPwaStateForTests({ canInstall: true });
    });
    await yieldsTo("Install", "Not now");
  });

  test("the page keeps room for the prompt that takes over, then for the offer again", async () => {
    const heights = installPillHeights((element) => (element.textContent!.includes("Restart to update") ? 60 : 48));
    const clearance = () => document.documentElement.style.getPropertyValue("--tc-prompt-clearance");
    try {
      await mountAt("tauri", true, true);
      await heights.measure();
      expect(clearance()).toBe("calc(48px + 0.875rem)");

      await act(async () => { __setDesktopUpdateForTests({ phase: "ready", version: "0.37.0", recordingBlocked: false }); });
      await heights.measure();
      expect(offer()).toBeNull();
      expect(clearance()).toBe("calc(60px + 0.875rem)");
      expect(document.documentElement.hasAttribute("data-floating-pill")).toBe(true);

      await act(async () => { host!.querySelector<HTMLButtonElement>('button[aria-label="Later"]')!.click(); });
      await heights.measure();
      expect(clearance()).toBe("calc(48px + 0.875rem)");
    } finally {
      heights.restore();
    }
  });
});
