import { beforeEach, describe, expect, test } from "bun:test";

import type { WhisperModelInfo } from "@/lib/voiceNotes/desktopCaptureExtras";
import type { OnDeviceSttStatus } from "@/lib/voiceNotes/onDeviceStt";
import {
  __resetLocalModelOfferDismissedForTests,
  dismissLocalModelOffer,
  findActiveDesktopDownload,
  findActiveOnDeviceDownload,
  formatOfferModelSize,
  isLocalModelOfferDismissed,
  LOCAL_MODEL_OFFER_DISMISSED_KEY,
  selectDesktopOfferModel,
  selectOnDeviceOfferModel,
} from "./localModelOffer";

function desktopRow(overrides: Partial<WhisperModelInfo> & Pick<WhisperModelInfo, "id" | "label">): WhisperModelInfo {
  return {
    sizeBytes: 0,
    downloaded: false,
    selected: false,
    downloading: false,
    progress: null,
    ...overrides,
  };
}

function iosStatus(overrides: Partial<OnDeviceSttStatus> = {}): OnDeviceSttStatus {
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
      {
        id: "apple-speech",
        label: "Apple Speech",
        builtIn: true,
        foregroundOnly: false,
        state: "ready",
        bytes: 0,
        totalBytes: 0,
        error: null,
      },
      {
        id: "parakeet-tdt-0.6b-v3-coreml",
        label: "Parakeet TDT 0.6B v3",
        builtIn: false,
        foregroundOnly: false,
        state: "absent",
        bytes: 0,
        totalBytes: 632_169_729,
        error: null,
      },
    ],
    pack: "full",
    autoDownload: false,
    download: { policy: "system", state: "idle" },
    engine: "cohere",
    appleSpeech: "ready",
    selectedModel: "cohere-transcribe-2.0-nano",
    queue: [],
    ...overrides,
  };
}

function androidStatus(overrides: Partial<OnDeviceSttStatus> = {}): OnDeviceSttStatus {
  return {
    models: [
      {
        id: "parakeet-tdt-0.6b-v3-int8",
        state: "absent",
        bytes: 0,
        totalBytes: 670_478_772,
        error: null,
      },
      {
        id: "parakeet-tdt-110m-en-int8",
        state: "absent",
        bytes: 0,
        totalBytes: 136_490_421,
        error: null,
      },
      {
        id: "silero-vad",
        state: "absent",
        bytes: 0,
        totalBytes: 643_854,
        error: null,
      },
    ],
    pack: "full",
    autoDownload: true,
    download: { policy: "wifi", state: "idle" },
    engine: "none",
    appleSpeech: "unsupported",
    queue: [],
    ...overrides,
  };
}

beforeEach(() => {
  __resetLocalModelOfferDismissedForTests();
});

describe("formatOfferModelSize", () => {
  test("formats decimal GB and MB cleanly", () => {
    expect(formatOfferModelSize(2_146_686_844)).toBe("2.1 GB");
    expect(formatOfferModelSize(445_565_308)).toBe("446 MB");
    expect(formatOfferModelSize(0)).toBe("");
  });
});

describe("selectDesktopOfferModel", () => {
  test("prefers Cohere Transcribe 2.0 Nano, which also writes the live transcript best", () => {
    const models = [
      desktopRow({ id: "apple-speech", label: "Apple Speech", sizeBytes: 0 }),
      desktopRow({ id: "cohere-transcribe-2.0", label: "Cohere Transcribe 2.0", sizeBytes: 2_146_686_844 }),
      desktopRow({ id: "cohere-transcribe-2.0-nano", label: "Cohere Transcribe 2.0 Nano", sizeBytes: 445_565_308 }),
    ];
    expect(selectDesktopOfferModel(models)).toEqual({
      id: "cohere-transcribe-2.0-nano",
      label: "Cohere Transcribe 2.0 Nano",
      sizeText: "446 MB",
      kind: "desktop",
    });
  });

  test("offers Cohere Transcribe 2.0 Nano when 2.0 is omitted on lower-RAM Macs", () => {
    const models = [
      desktopRow({ id: "cohere-transcribe-2.0-nano", label: "Cohere Transcribe 2.0 Nano", sizeBytes: 445_565_308 }),
      desktopRow({ id: "parakeet-tdt-110m-en", label: "Parakeet TDT 110M (English)", sizeBytes: 116_518_407 }),
    ];
    expect(selectDesktopOfferModel(models)).toEqual({
      id: "cohere-transcribe-2.0-nano",
      label: "Cohere Transcribe 2.0 Nano",
      sizeText: "446 MB",
      kind: "desktop",
    });
  });

  test("still offers a downloadable local model when only built-in Apple Speech is ready", () => {
    const models = [
      desktopRow({ id: "apple-speech", label: "Apple Speech", downloaded: true }),
      desktopRow({ id: "cohere-transcribe-2.0", label: "Cohere Transcribe 2.0", sizeBytes: 2_146_686_844 }),
    ];
    expect(selectDesktopOfferModel(models)).toEqual({
      id: "cohere-transcribe-2.0",
      label: "Cohere Transcribe 2.0",
      sizeText: "2.1 GB",
      kind: "desktop",
    });
  });

  test("returns null when any downloadable local tstt model is already downloaded", () => {
    const models = [
      desktopRow({ id: "apple-speech", label: "Apple Speech", downloaded: false }),
      desktopRow({ id: "cohere-transcribe-2.0", label: "Cohere Transcribe 2.0", sizeBytes: 2_146_686_844 }),
      desktopRow({ id: "parakeet-tdt-110m-en", label: "Parakeet TDT 110M (English)", downloaded: true }),
    ];
    expect(selectDesktopOfferModel(models)).toBeNull();
  });

  test("returns null on empty catalog", () => {
    expect(selectDesktopOfferModel([])).toBeNull();
  });

  test("tracks active desktop download progress and rounds percentage", () => {
    const models = [
      desktopRow({
        id: "cohere-transcribe-2.0",
        label: "Cohere Transcribe 2.0",
        sizeBytes: 2_146_686_844,
        downloading: true,
        progress: 0.2,
      }),
    ];
    expect(findActiveDesktopDownload(models, new Map([["cohere-transcribe-2.0", 0.424]]))).toEqual({
      id: "cohere-transcribe-2.0",
      label: "Cohere Transcribe 2.0",
      phase: "downloading",
      percent: 42,
    });
  });
});

describe("selectOnDeviceOfferModel", () => {
  test("offers Cohere Transcribe 2.0 Nano on iOS fresh install even when Apple Speech is ready", () => {
    expect(selectOnDeviceOfferModel(iosStatus(), "ios")).toEqual({
      id: "cohere-transcribe-2.0-nano",
      label: "Cohere Transcribe 2.0 Nano",
      sizeText: "446 MB",
      kind: "ios-or-web",
    });
  });

  test("returns null on iOS when Nano, Parakeet, or selected Apple Speech is ready", () => {
    const readyNano = iosStatus();
    readyNano.models[0].state = "ready";
    expect(selectOnDeviceOfferModel(readyNano, "ios")).toBeNull();

    const readyParakeet = iosStatus();
    readyParakeet.models[2].state = "ready";
    expect(selectOnDeviceOfferModel(readyParakeet, "ios")).toBeNull();

    const readyApple = iosStatus({ selectedModel: "apple-speech", engine: "apple-speech", appleSpeech: "ready" });
    expect(selectOnDeviceOfferModel(readyApple, "ios")).toBeNull();
  });

  test("tracks iOS downloading and verifying phases", () => {
    const downloading = iosStatus();
    downloading.models[0].state = "downloading";
    downloading.models[0].bytes = 222_782_654;
    expect(findActiveOnDeviceDownload(downloading, "ios")).toEqual({
      id: "cohere-transcribe-2.0-nano",
      label: "Cohere Transcribe 2.0 Nano",
      phase: "downloading",
      percent: 50,
    });

    const verifying = iosStatus();
    verifying.models[0].state = "verifying";
    expect(findActiveOnDeviceDownload(verifying, "ios")).toEqual({
      id: "cohere-transcribe-2.0-nano",
      label: "Cohere Transcribe 2.0 Nano",
      phase: "verifying",
      percent: null,
    });
  });

  test("offers Android RAM-tier pack with VAD size and reports waiting for Wi-Fi", () => {
    expect(selectOnDeviceOfferModel(androidStatus(), "android")).toEqual({
      id: "parakeet-tdt-0.6b-v3-int8",
      label: "Parakeet TDT 0.6B v3",
      sizeText: "671 MB",
      kind: "android",
    });

    const small = androidStatus({ pack: "small" });
    expect(selectOnDeviceOfferModel(small, "android")).toEqual({
      id: "parakeet-tdt-110m-en-int8",
      label: "Parakeet TDT 110M",
      sizeText: "137 MB",
      kind: "android",
    });

    const waiting = androidStatus({ download: { policy: "wifi", state: "waiting_for_network" } });
    expect(findActiveOnDeviceDownload(waiting, "android")).toEqual({
      id: "parakeet-tdt-0.6b-v3-int8",
      label: "Parakeet TDT 0.6B v3",
      phase: "waiting_for_wifi",
      percent: null,
    });
  });

  test("returns null on Android once primary model and Silero VAD are ready", () => {
    const ready = androidStatus({ engine: "parakeet" });
    ready.models[0].state = "ready";
    ready.models[2].state = "ready";
    expect(selectOnDeviceOfferModel(ready, "android")).toBeNull();
  });

  test("offers Cohere Transcribe 2.0 Nano on supported desktop web until ready", () => {
    const webStatus: OnDeviceSttStatus = {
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
    expect(selectOnDeviceOfferModel(webStatus, "web")).toEqual({
      id: "cohere-transcribe-2.0-nano",
      label: "Cohere Transcribe 2.0 Nano",
      sizeText: "446 MB",
      kind: "ios-or-web",
    });
    webStatus.models[0].state = "ready";
    expect(selectOnDeviceOfferModel(webStatus, "web")).toBeNull();
  });
});

describe("dismissal persistence", () => {
  test("persists in Storage and falls back to memory when Storage throws", () => {
    const data = new Map<string, string>();
    const okStore = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => { data.set(key, value); },
    } as Storage;

    expect(isLocalModelOfferDismissed(okStore)).toBe(false);
    dismissLocalModelOffer(okStore);
    expect(data.get(LOCAL_MODEL_OFFER_DISMISSED_KEY)).toBe("1");
    expect(isLocalModelOfferDismissed(okStore)).toBe(true);

    __resetLocalModelOfferDismissedForTests();
    const throwingStore = {
      getItem: () => { throw new Error("blocked"); },
      setItem: () => { throw new Error("blocked"); },
    } as unknown as Storage;

    expect(isLocalModelOfferDismissed(throwingStore)).toBe(false);
    dismissLocalModelOffer(throwingStore);
    expect(isLocalModelOfferDismissed(throwingStore)).toBe(true);
  });
});
