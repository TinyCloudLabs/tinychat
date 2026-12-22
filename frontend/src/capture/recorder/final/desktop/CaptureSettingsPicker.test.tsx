import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { createFakeDesktopCaptureExtras, type FakeDesktopCaptureExtrasOptions } from "@/lib/voiceNotes/fakeDesktopCaptureExtras";
import { installDom } from "@/test/dom";
import { CaptureSettings } from "./CaptureSettings";
import { CaptureSettingsHost } from "./CaptureSettingsHost";
import { DesktopWhisperStatusView } from "@/capture/library/DesktopWhisperStatus";
import { getDesktopCaptureExtras, registerDesktopCaptureExtras } from "@/lib/voiceNotes/desktopCaptureExtras";

const COHERE_2B = "Cohere Transcribe 2.0";
const COHERE_NANO = "Cohere Transcribe 2.0 Nano";
const PARAKEET = "Parakeet TDT 110M (English)";

let root: Root | null = null;
let restoreDom: (() => void) | null = null;

async function openPicker(options: FakeDesktopCaptureExtrasOptions) {
  restoreDom = installDom();
  const fake = createFakeDesktopCaptureExtras(options);
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(
    <CaptureSettings variant="app" inputs={null} extras={fake.extras} defaultOpen />,
  ));
  return { text: () => host.textContent ?? "", calls: fake.calls };
}

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  restoreDom?.();
  restoreDom = null;
});

describe("the capture settings model picker", () => {
  test("Get model from a meeting bypasses hidden Capture, retries offline, and selects without losing the note", async () => {
    restoreDom = installDom();
    const previous = getDesktopCaptureExtras();
    const fake = createFakeDesktopCaptureExtras();
    const id = "cohere-transcribe-2.0-nano";
    const host = document.createElement("div");
    document.body.append(host);
    registerDesktopCaptureExtras(fake.extras);
    try {
      root = createRoot(host);
      await act(async () => root!.render(<>
        <div hidden><CaptureSettings variant="app" inputs={null} /></div>
        <DesktopWhisperStatusView job={{ id: "waiting", state: "waiting_for_model", progress: null, error: null }}
          retryError={false} onRetry={() => {}} localRead="missing" />
        <CaptureSettingsHost platform="tauri" />
      </>));
      const button = host.querySelector<HTMLButtonElement>('[data-testid="whisper-job-get-model"]')!;
      await act(async () => button.click());
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
      expect(dialog.closest("[hidden]")).toBeNull();
      const firstGet = dialog.querySelector<HTMLButtonElement>('[data-testid^="get-"]')!;
      firstGet.focus();
      await act(async () => {
        firstGet.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }));
      });
      expect(document.activeElement).toBe(dialog.querySelector("header button"));
      const row = () => dialog.querySelector<HTMLElement>(`[data-model="${id}"]`)!;
      const click = () => act(async () => row().querySelector("button")!.click());
      fake.failNext("models.download", "Offline");
      await click();
      expect(row().textContent).toContain("Offline");
      expect(row().textContent).toContain("Retry");
      await click();
      await act(async () => fake.emitProgress(id, 0.42));
      expect(row().querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("42");
      await act(async () => fake.finishDownload(id));
      expect(row().querySelector('[role="radio"]')?.getAttribute("aria-checked")).toBe("false");
      await click();
      expect(await fake.extras.models.get()).toBe(id);
      await act(async () => dialog.querySelector("header button")!.click());
      // Radix returns focus on the next timer tick, before the isolated DOM is torn down.
      await Bun.sleep(1);
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(button);
    } finally {
      registerDesktopCaptureExtras(previous);
    }
  });

  test("offers the desktop tstt catalog with no legacy Whisper models", async () => {
    const picker = await openPicker({});
    expect(picker.text()).toContain(COHERE_2B);
    expect(picker.text()).toContain(COHERE_NANO);
    expect(picker.text()).toContain(PARAKEET);
    expect(picker.text()).not.toContain("Whisper");
  });

  test("clamps Cohere Transcribe 2.0 upfront when the native host omits it", async () => {
    const picker = await openPicker({ cohere2B: false });
    expect(picker.text()).toContain(COHERE_NANO);
    expect(picker.text()).toContain(PARAKEET);
    expect(picker.text()).not.toContain("2.1 GB");
  });

  test("opening the picker does not change the stored model selection", async () => {
    const picker = await openPicker({ selected: "cohere-transcribe-2.0", downloaded: ["cohere-transcribe-2.0"] });
    expect(picker.calls.filter((c) => c.startsWith("models.select"))).toEqual([]);
  });
});
