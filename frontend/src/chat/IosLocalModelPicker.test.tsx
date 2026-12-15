import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { MemoryRouter } from "react-router-dom";
import { DeviceCaptureSettings } from "@/capture/DeviceCaptureSurface";
import { StaticRecorderProvider } from "@/capture/recorder/RecorderProvider";
import { PlatformContext } from "@/lib/platform";
import { createFakeOnDeviceStt, type FakeOnDeviceStt } from "@/lib/voiceNotes/fakeOnDeviceStt";
import { createFakeVoiceNotes } from "@/lib/voiceNotes/fakeVoiceNotes";
import { __setVoiceNotesForTests, type TranscriberId } from "@/lib/voiceNotes/nativeVoiceNotes";
import { __setOnDeviceSttForTests, type OnDeviceSttPlugin } from "@/lib/voiceNotes/onDeviceStt";
import { __resetOnDeviceSttStoreForTests, __setDownloadPollMsForTests, ensureAppleSpeechAssets, ensureOnDeviceModel, onDeviceSttStore } from "@/lib/voiceNotes/onDeviceSttStore";
import { resetWebCaptureState } from "@/test/webCaptureState";
import { installDom } from "@/test/dom";
import { IOS_PICKER_COPY } from "./IosLocalModelPicker";
import { VoiceNotesTranscriberSettings } from "./VoiceNotesTranscriberSettings";

const GB4 = 4_000_000_000;
const GB6 = 5_900_000_000;
const GB8 = 7_800_000_000;
const PARAKEET = "parakeet-tdt-0.6b-v3-coreml";
const COHERE = "cohere-transcribe-2.0-nano";

let cleanDom: (() => void) | undefined;
let previousStorage: PropertyDescriptor | undefined;
let root: Root | undefined;
let host: HTMLElement;
let fake: FakeOnDeviceStt;
let calls: { downloadModel: string[]; selectModel: string[]; installSpeechAssets: number; deleteModel: string[] };
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = () => act(async () => { for (let i = 0; i < 4; i++) await tick(); });

/** The fake iPhone, counting the calls that would move hundreds of megabytes or change the chosen model. */
function iphone(options: Parameters<FakeOnDeviceStt["controls"]["useIosModels"]>[0]) {
  fake = createFakeOnDeviceStt();
  fake.controls.useIosModels(options);
  calls = { downloadModel: [], selectModel: [], installSpeechAssets: 0, deleteModel: [] };
  const plugin: OnDeviceSttPlugin = {
    ...fake.plugin,
    async downloadModel(args) { calls.downloadModel.push(args.id); return fake.plugin.downloadModel(args); },
    async selectModel(args) { calls.selectModel.push(args.id); return fake.plugin.selectModel(args); },
    async deleteModel(args) { calls.deleteModel.push(args.id); return fake.plugin.deleteModel(args); },
    async installSpeechAssets() { calls.installSpeechAssets++; return fake.plugin.installSpeechAssets(); },
  } as OnDeviceSttPlugin;
  __setOnDeviceSttForTests(plugin);
}

async function setDefault(transcriber: TranscriberId, accountDid: string | null = "did:example:A") {
  const voiceNotes = createFakeVoiceNotes();
  __setVoiceNotesForTests(voiceNotes.plugin, { available: true });
  await voiceNotes.plugin.setCaptureDefaults({ accountDid, transitionGen: 1, transcriber, identifySpeakers: false });
}

async function render(props: { localAlways?: boolean } = {}) {
  await onDeviceSttStore.refresh();
  await act(async () => {
    root!.render(<PlatformContext.Provider value="ios"><StaticRecorderProvider value={{ signedIn: true }}>
      <VoiceNotesTranscriberSettings {...props} />
    </StaticRecorderProvider></PlatformContext.Provider>);
    await tick();
    await tick();
  });
  await settle();
}

const picker = () => host.querySelector('[data-testid="ios-local-model-picker"]');
const rows = () => Array.from(host.querySelectorAll('[data-testid^="ios-local-model-"]'))
  .filter((node) => node.getAttribute("data-testid") !== "ios-local-model-picker" && node.getAttribute("data-testid") !== "ios-local-model-announcement");
const row = (id: string) => host.querySelector(`[data-testid="ios-local-model-${id}"]`) as HTMLElement | null;
const radio = (id: string) => row(id)?.querySelector('input[type="radio"]') as HTMLInputElement | null;
const rowButton = (id: string, label: string) => Array.from(row(id)?.querySelectorAll("button") ?? []).find((node) => node.textContent === label) as HTMLButtonElement | undefined;
const announcement = () => host.querySelector('[data-testid="ios-local-model-announcement"]');

beforeEach(async () => {
  cleanDom = installDom();
  previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: window.localStorage });
  __resetOnDeviceSttStoreForTests();
  __setDownloadPollMsForTests(5);
  await setDefault("on-device");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  cleanDom?.();
  cleanDom = undefined;
  if (previousStorage) Object.defineProperty(globalThis, "localStorage", previousStorage);
  else Reflect.deleteProperty(globalThis, "localStorage");
  resetWebCaptureState();
  __setOnDeviceSttForTests(createFakeOnDeviceStt().plugin);
  __resetOnDeviceSttStoreForTests();
  __setDownloadPollMsForTests(2000);
});

describe("the iPhone lists only the local models its memory runs", () => {
  test("a 4 GB iPhone offers Apple Speech and Cohere Nano, and never Parakeet", async () => {
    iphone({ ramBytes: GB4 });
    await render();
    expect(picker()?.querySelector("h3")?.textContent).toBe("Local model on this iPhone");
    expect(rows().map((node) => node.getAttribute("data-testid"))).toEqual(["ios-local-model-apple-speech", `ios-local-model-${COHERE}`]);
    expect(row(COHERE)?.textContent).toContain("Cohere Transcribe 2.0 Nano");
    expect(row(COHERE)?.textContent).toContain("446 MB");
    expect(host.textContent).not.toContain("Parakeet");
  });

  test("a 6 GB iPhone offers Apple Speech, Parakeet, and Cohere Nano", async () => {
    iphone({ ramBytes: GB6 });
    await render();
    expect(picker()?.querySelector("h3")?.textContent).toBe("Local model on this iPhone");
    expect(rows().map((node) => node.getAttribute("data-testid"))).toEqual(
      ["ios-local-model-apple-speech", `ios-local-model-${PARAKEET}`, `ios-local-model-${COHERE}`]);
    expect(row(PARAKEET)?.textContent).toContain("Parakeet TDT 0.6B v3");
    expect(row(PARAKEET)?.textContent).toContain("632 MB");
    expect(row(COHERE)?.textContent).toContain("446 MB");
  });

  test("an 8 GB iPhone offers all three in order, with Cohere's 446 MB size and background support", async () => {
    iphone({ ramBytes: GB8 });
    await render();
    expect(rows().map((node) => node.getAttribute("data-testid"))).toEqual(
      ["ios-local-model-apple-speech", `ios-local-model-${PARAKEET}`, `ios-local-model-${COHERE}`]);
    expect(row(COHERE)?.textContent).toContain("Cohere Transcribe 2.0 Nano");
    expect(row(COHERE)?.textContent).toContain("446 MB");
    expect(row(COHERE)?.textContent).not.toContain("Runs while app is open");
    expect(row("apple-speech")?.textContent).toContain("Built into iOS");
    expect(radio("apple-speech")?.checked).toBe(true);
    // A model is chosen once it is on the iPhone; until then its row offers Download.
    expect(radio(PARAKEET)?.disabled).toBe(true);
    expect(rowButton(PARAKEET, "Download")).toBeDefined();
    expect(host.textContent).not.toMatch(/beta|coming soon|not yet/i);
  });

  test("Apple Speech never offers Remove", async () => {
    iphone({ ramBytes: GB8, ready: [PARAKEET, COHERE] });
    await render();
    expect(rowButton("apple-speech", IOS_PICKER_COPY.remove)).toBeUndefined();
    expect(rowButton(PARAKEET, IOS_PICKER_COPY.remove)).toBeDefined();
    expect(rowButton(COHERE, IOS_PICKER_COPY.remove)).toBeDefined();
  });
});

describe("downloading, choosing and removing an iPhone model", () => {
  test("Download shows progress, Cancel stops it without an error, and nothing else downloads", async () => {
    iphone({ ramBytes: GB8 });
    await render();
    await act(async () => { rowButton(PARAKEET, "Download")!.click(); await tick(); });
    await settle();
    expect(calls.downloadModel).toEqual([PARAKEET]);
    await act(async () => { fake.controls.downloadProgress(PARAKEET, 316_084_865); await tick(); });
    await settle();
    expect(row(PARAKEET)?.textContent).toContain("Downloading · 50%");
    await act(async () => { rowButton(PARAKEET, "Cancel")!.click(); await tick(); });
    await settle();
    expect(row(PARAKEET)?.textContent).toContain("632 MB");
    expect(rowButton(PARAKEET, "Download")).toBeDefined();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(onDeviceSttStore.snapshot().selectedModel).toBe("apple-speech");
  });

  test("a finished download becomes the model in use", async () => {
    iphone({ ramBytes: GB8 });
    await render();
    await act(async () => { rowButton(COHERE, "Download")!.click(); await tick(); });
    await act(async () => { fake.controls.completeDownload(COHERE); await tick(); });
    await settle();
    expect(calls.selectModel).toEqual([COHERE]);
    expect(radio(COHERE)?.checked).toBe(true);
    expect(row(COHERE)?.textContent).not.toContain("Runs while app is open");
  });

  test("a failed download says why on its row and offers Try again", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {});
    iphone({ ramBytes: GB6 });
    await render();
    await act(async () => { rowButton(PARAKEET, "Download")!.click(); await tick(); });
    await act(async () => { fake.controls.failDownload(PARAKEET, "the file did not match"); await tick(); });
    await settle();
    expect(row(PARAKEET)?.textContent).toContain("the file did not match");
    expect(rowButton(PARAKEET, "Try again")).toBeDefined();
    logged.mockRestore();
  });

  test("choosing a downloaded model switches to it without downloading anything", async () => {
    iphone({ ramBytes: GB8, ready: [PARAKEET] });
    await render();
    await act(async () => { radio(PARAKEET)!.click(); await tick(); });
    await settle();
    expect(calls.selectModel).toEqual([PARAKEET]);
    expect(calls.downloadModel).toEqual([]);
    expect(radio(PARAKEET)?.checked).toBe(true);
  });

  test("removing the model in use announces the switch and moves focus to Apple Speech", async () => {
    iphone({ ramBytes: GB8, ready: [PARAKEET], selected: PARAKEET });
    await render();
    const remove = rowButton(PARAKEET, IOS_PICKER_COPY.remove)!;
    // Quiet, outside the radio's label, and a full 44 px target.
    expect(remove.closest("label")).toBeNull();
    expect(remove.className).toContain("min-h-11");
    expect(remove.className).toContain("min-w-11");
    await act(async () => { remove.click(); await tick(); });
    await settle();
    expect(calls.deleteModel).toEqual([PARAKEET]);
    expect(announcement()?.getAttribute("role")).toBe("status");
    expect(announcement()?.textContent).toBe("Removed Parakeet TDT 0.6B v3. Using Apple Speech.");
    expect(document.activeElement).toBe(radio("apple-speech"));
    expect(radio("apple-speech")?.checked).toBe(true);
    expect(rowButton(PARAKEET, "Download")).toBeDefined();
  });

  test("removing a model not in use says only that it was removed", async () => {
    iphone({ ramBytes: GB8, ready: [PARAKEET, COHERE], selected: PARAKEET });
    await render();
    await act(async () => { rowButton(COHERE, IOS_PICKER_COPY.remove)!.click(); await tick(); });
    await settle();
    expect(announcement()?.textContent).toBe("Removed Cohere Transcribe 2.0 Nano.");
    expect(radio(PARAKEET)?.checked).toBe(true);
  });

  test("Remove waits while the model in use is transcribing a note", async () => {
    iphone({ ramBytes: GB8, ready: [PARAKEET], selected: PARAKEET });
    await fake.plugin.enqueue({ id: "n1" });
    fake.controls.progress("n1", 10);
    await render();
    expect(rowButton(PARAKEET, IOS_PICKER_COPY.remove)?.disabled).toBe(true);
  });
});

describe("the iPhone picker shows wherever notes are transcribed locally", () => {
  test("signed out or offline, the picker shows even though the signed-in default is Private", async () => {
    await setDefault("private-cloud");
    iphone({ ramBytes: GB8 });
    await render({ localAlways: true });
    expect(picker()).not.toBeNull();
  });

  test("Settings without an account (offline) show the picker whatever the stored default", async () => {
    await setDefault("private-cloud");
    iphone({ ramBytes: GB6 });
    await onDeviceSttStore.refresh();
    await act(async () => {
      root!.render(<MemoryRouter initialEntries={["/chat/capture"]}><PlatformContext.Provider value="ios">
        <StaticRecorderProvider value={{ signedIn: false }}>
          <DeviceCaptureSettings offline onBack={() => {}} onSignIn={() => {}} />
        </StaticRecorderProvider>
      </PlatformContext.Provider></MemoryRouter>);
      await tick();
      await tick();
    });
    await settle();
    expect(picker()).not.toBeNull();
    expect(row(PARAKEET)).not.toBeNull();
  });

  test("a signed-in default other than Local keeps the picker hidden", async () => {
    await setDefault("private-cloud");
    iphone({ ramBytes: GB8 });
    await render();
    expect(picker()).toBeNull();
  });

  test("Android's offline Settings are unchanged: no local line unless Local is the default", async () => {
    await setDefault("private-cloud");
    fake = createFakeOnDeviceStt("full");
    fake.controls.setModel("parakeet-tdt-0.6b-v3-int8", "absent", 0, 640 * 1024 * 1024);
    __setOnDeviceSttForTests(fake.plugin);
    await render({ localAlways: true });
    expect(picker()).toBeNull();
    expect(host.querySelector('[data-testid="voice-notes-on-device-model"]')).toBeNull();
  });

  test("Android keeps its single Parakeet pack line", async () => {
    fake = createFakeOnDeviceStt("full");
    fake.controls.setModel("parakeet-tdt-0.6b-v3-int8", "absent", 0, 640 * 1024 * 1024);
    __setOnDeviceSttForTests(fake.plugin);
    await render();
    expect(picker()).toBeNull();
    expect(host.querySelector('[data-testid="voice-notes-on-device-model"]')?.textContent).toContain("isn't downloaded");
  });
});

describe("a downloadable iPhone model is never fetched by itself", () => {
  test("a Local choice, a recording or a waiting note starts no download while Parakeet is chosen", async () => {
    iphone({ ramBytes: GB8, selected: PARAKEET });
    await onDeviceSttStore.refresh();
    ensureOnDeviceModel({ retry: true });
    await fake.plugin.enqueue({ id: "waiting" });
    await onDeviceSttStore.refresh();
    await ensureAppleSpeechAssets();
    await settle();
    expect(onDeviceSttStore.snapshot().queue[0]?.state).toBe("waiting_for_model");
    expect(calls.downloadModel).toEqual([]);
    expect(calls.installSpeechAssets).toBe(0);
  });

  test("Apple Speech's missing assets are still fetched at launch while it is chosen", async () => {
    iphone({ ramBytes: GB8, appleSpeech: "asset_missing" });
    await ensureAppleSpeechAssets();
    await settle();
    expect(calls.installSpeechAssets).toBe(1);
    expect(calls.downloadModel).toEqual([]);
  });
});
