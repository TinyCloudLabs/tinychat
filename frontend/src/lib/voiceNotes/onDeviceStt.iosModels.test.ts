// The iPhone's local model choice (TC-4637): the status helpers tell the iPhone apart from Apple Speech being chosen,
// and an Android or older iPhone status reads exactly as before.
import { describe, expect, test } from "bun:test";
import { onDeviceNote } from "@/capture/library/OnDeviceNoteStatus";
import { localModelGuide, waitingForModelSentence } from "@/capture/recorder/final/localModelGuide";
import { transcriptionModelLabel } from "@/lib/transcriptionModelLabel";
import { createFakeOnDeviceStt } from "./fakeOnDeviceStt";
import {
  isAppleSpeech, isBackgroundPaused, isIosOnDevice, isOnDeviceReady, isOnDeviceStatusLoaded, iosLocalModels,
  selectedLocalModelId, selectedLocalModelName, type OnDeviceSttPlugin, type OnDeviceSttStatus,
} from "./onDeviceStt";
import { onDeviceDownloadTotalBytes, onDeviceModelLine, primaryOnDeviceModel } from "./onDeviceSttStore";
import { combinedModel } from "./useNotePipeline";

const PARAKEET = "parakeet-tdt-0.6b-v3-coreml";
const COHERE = "cohere-transcribe-2.0-nano";

async function iphone(options: Parameters<ReturnType<typeof createFakeOnDeviceStt>["controls"]["useIosModels"]>[0]): Promise<{ status: OnDeviceSttStatus; plugin: OnDeviceSttPlugin; fake: ReturnType<typeof createFakeOnDeviceStt> }> {
  const fake = createFakeOnDeviceStt();
  fake.controls.useIosModels(options);
  return { status: await fake.plugin.status(), plugin: fake.plugin, fake };
}

describe("the iPhone status", () => {
  test("lists only what its memory runs, in native's order", async () => {
    expect(iosLocalModels((await iphone({ ramBytes: 4_000_000_000 })).status).map((m) => m.id)).toEqual(["apple-speech", COHERE]);
    expect(iosLocalModels((await iphone({ ramBytes: 5_600_000_000 })).status).map((m) => m.id)).toEqual(["apple-speech", PARAKEET, COHERE]);
    expect(iosLocalModels((await iphone({ ramBytes: 7_600_000_000 })).status).map((m) => m.id)).toEqual(["apple-speech", PARAKEET, COHERE]);
  });

  test("tells the iPhone apart from Apple Speech being chosen", async () => {
    const { status } = await iphone({ ramBytes: 8_000_000_000, ready: [PARAKEET], selected: PARAKEET });
    expect(isIosOnDevice(status)).toBe(true);
    expect(isAppleSpeech(status)).toBe(false);
    expect(selectedLocalModelId(status)).toBe(PARAKEET);
    expect(selectedLocalModelName(status)).toBe("Parakeet TDT 0.6B v3");
    expect(isOnDeviceStatusLoaded(status)).toBe(true);
    expect(isOnDeviceReady(status)).toBe(true);
    expect(combinedModel(status)).toEqual({ state: "ready", bytes: 632_169_729, totalBytes: 632_169_729, error: null });
  });

  test("a chosen model that is not downloaded is not ready, and says its size in iPhone megabytes", async () => {
    const { status } = await iphone({ ramBytes: 8_000_000_000, selected: COHERE });
    expect(isOnDeviceReady(status)).toBe(false);
    expect(primaryOnDeviceModel(status)?.id).toBe(COHERE);
    expect(onDeviceDownloadTotalBytes(status)).toBe(445_565_308);
    expect(onDeviceModelLine(status)).toEqual({ text: "Not downloaded (446 MB)", percent: null });
    const guide = localModelGuide(status, { start: () => {}, error: null });
    expect(guide.reason).toBe("Cohere Transcribe 2.0 Nano isn't downloaded (446 MB)");
    expect(waitingForModelSentence(status, guide)).toBe("Transcribe on this browser — needs a 446 MB download");
  });

  test("Apple Speech chosen reads its readiness from the OS's speech assets", async () => {
    const { status } = await iphone({ ramBytes: 8_000_000_000, appleSpeech: "asset_missing" });
    expect(isAppleSpeech(status)).toBe(true);
    expect(isOnDeviceReady(status)).toBe(false);
    expect(primaryOnDeviceModel(status)).toBeNull();
    expect(combinedModel(status)).toBeNull();
    expect(onDeviceModelLine(status).text).toBe("Speech from iOS isn't on this iPhone yet");
  });

  test("a queued note paused for the background reads as paused, never as failed", async () => {
    const { plugin, fake } = await iphone({ ramBytes: 8_000_000_000, ready: [COHERE], selected: COHERE });
    await plugin.enqueue({ id: "n1" });
    fake.controls.pauseInBackground("n1");
    const status = await plugin.status();
    expect(isBackgroundPaused(status)).toBe(true);
    expect(isBackgroundPaused(status, "n1")).toBe(true);
    expect(status.queue[0]?.state).toBe("queued");
    expect(onDeviceNote(null, null, status.queue[0]!)).toEqual({ kind: "queued", paused: true });
    fake.controls.resumeInForeground();
    const resumed = await plugin.status();
    expect(isBackgroundPaused(resumed)).toBe(false);
    expect(onDeviceNote(null, null, resumed.queue[0]!)).toEqual({ kind: "queued" });
  });
});

describe("Android and earlier iPhone builds read as before", () => {
  test("Android's status is never an iPhone's, and its RAM-tier pack decides readiness", () => {
    const fake = createFakeOnDeviceStt("full");
    fake.controls.setModel("parakeet-tdt-0.6b-v3-int8", "ready", 640, 640);
    fake.controls.setModel("silero-vad", "ready", 2, 2);
    return fake.plugin.status().then((status) => {
      expect(isIosOnDevice(status)).toBe(false);
      expect(isAppleSpeech(status)).toBe(false);
      expect(selectedLocalModelId(status)).toBeNull();
      expect(selectedLocalModelName(status)).toBeNull();
      expect(iosLocalModels(status)).toEqual([]);
      expect(isOnDeviceReady(status)).toBe(true);
      expect(primaryOnDeviceModel(status)?.id).toBe("parakeet-tdt-0.6b-v3-int8");
      expect(combinedModel(status)).toEqual({ state: "ready", bytes: 642, totalBytes: 642, error: null });
    });
  });

  test("an iPhone build from before the choice is Apple Speech, with no model list", async () => {
    const fake = createFakeOnDeviceStt();
    fake.controls.useAppleSpeech("ready");
    const status = await fake.plugin.status();
    expect(status.selectedModel).toBeUndefined();
    expect(isIosOnDevice(status)).toBe(true);
    expect(isAppleSpeech(status)).toBe(true);
    expect(isOnDeviceStatusLoaded(status)).toBe(true);
    expect(isOnDeviceReady(status)).toBe(true);
    expect(iosLocalModels(status)).toEqual([]);
    expect(selectedLocalModelName(status)).toBe("Apple Speech");
  });
});

describe("transcripts name the iPhone model that wrote them", () => {
  test("Parakeet Core ML and Cohere Nano have readable labels", () => {
    expect(transcriptionModelLabel(PARAKEET)).toBe("Parakeet TDT 0.6B v3");
    expect(transcriptionModelLabel(COHERE)).toBe("Cohere Transcribe 2.0 Nano");
    expect(transcriptionModelLabel("parakeet-tdt-0.6b-v3")).toBe("Parakeet TDT 0.6B v3");
  });
});
