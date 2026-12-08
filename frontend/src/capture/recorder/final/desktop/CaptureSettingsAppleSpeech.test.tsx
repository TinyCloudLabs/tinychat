import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { createFakeDesktopCaptureExtras, type FakeDesktopCaptureExtrasOptions } from "@/lib/voiceNotes/fakeDesktopCaptureExtras";
import { installDom } from "@/test/dom";
import { CaptureSettings } from "./CaptureSettings";

const APPLE_SPEECH = "apple-speech";
const PARAKEET = "soniqo-parakeet-batch";

let root: Root | null = null;
let restoreDom: (() => void) | null = null;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  restoreDom?.();
  restoreDom = null;
});

const settle = (ms = 20) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

async function open(options: FakeDesktopCaptureExtrasOptions) {
  restoreDom = installDom();
  const fake = createFakeDesktopCaptureExtras({ appleSpeech: true, parakeet: true, ...options });
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<CaptureSettings variant="app" inputs={null} extras={fake.extras} defaultOpen />));
  await settle();
  const section = () => host.querySelector<HTMLElement>('section[aria-labelledby="cs-model-h"]')!;
  const row = () => section().querySelector<HTMLElement>(`[data-model="${APPLE_SPEECH}"]`);
  return { fake, section, row };
}

describe("CaptureSettings, Apple Speech", () => {
  test("renders generic heading and orders Apple Speech first, then Parakeet, then Whisper, with Built-in size", async () => {
    const { section, row } = await open({ downloaded: ["QuantizedTinyEn"], selected: "QuantizedTinyEn" });
    expect(section().querySelector("#cs-model-h")?.textContent).toBe("Local model on this Mac");
    const available = [...section().querySelectorAll<HTMLElement>('[role="group"] [data-model]')].map((el) => el.dataset.model);
    expect(available.slice(0, 3)).toEqual([APPLE_SPEECH, PARAKEET, "QuantizedTiny"]);
    expect(row()?.closest('[role="group"]')?.getAttribute("aria-label")).toBe("Available to download");
    expect(row()?.querySelector(".cs-name")?.textContent).toBe("Apple Speech");
    expect(row()?.querySelector("small")?.textContent).toBe("Built-in");
    expect(row()?.textContent).toBe("Apple SpeechBuilt-inGet");
  });

  test("Get installs Apple Speech assets with progress, promotes to radio, and selects cleanly", async () => {
    const { fake, row } = await open({ downloaded: ["QuantizedTinyEn"], selected: "QuantizedTinyEn" });
    await act(async () => row()!.querySelector<HTMLButtonElement>(`[data-testid="get-${APPLE_SPEECH}"]`)!.click());
    expect(fake.calls).toContain(`models.download:${APPLE_SPEECH}`);
    await act(async () => fake.emitProgress(APPLE_SPEECH, 0.5));
    expect(row()?.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("50");
    await act(async () => fake.finishDownload(APPLE_SPEECH));
    await settle();
    const radio = row()?.querySelector<HTMLElement>('[role="radio"]');
    expect(radio?.closest('[role="radiogroup"]')?.querySelector('[data-model="QuantizedTinyEn"]')).not.toBeNull();
    expect(radio?.getAttribute("aria-checked")).toBe("false");
    await act(async () => radio!.click());
    await settle();
    expect(fake.calls).toContain(`models.select:${APPLE_SPEECH}`);
    expect(row()?.querySelector('[role="radio"]')?.getAttribute("aria-checked")).toBe("true");
    expect(row()?.querySelector("small")?.textContent).toBe("Built-in");
    expect(row()?.textContent).toBe("Apple SpeechBuilt-in");
  });

  test("when selected and installed, it is the checked radio first in the radiogroup with Built-in label", async () => {
    const { section, row } = await open({ downloaded: [APPLE_SPEECH, PARAKEET, "QuantizedTinyEn"], selected: APPLE_SPEECH });
    const radios = [...section().querySelectorAll<HTMLElement>('[role="radiogroup"] [data-model]')].map((el) => el.dataset.model);
    expect(radios).toEqual([APPLE_SPEECH, PARAKEET, "QuantizedTinyEn"]);
    expect(row()?.querySelector('[role="radio"]')?.getAttribute("aria-checked")).toBe("true");
    expect(row()?.textContent).toBe("Apple SpeechBuilt-in");
  });

  test("when unavailable, Apple Speech is hidden from the picker", async () => {
    const { section, row } = await open({ appleSpeech: false, downloaded: ["QuantizedTinyEn"], selected: "QuantizedTinyEn" });
    expect(row()).toBeNull();
    const available = [...section().querySelectorAll<HTMLElement>('[role="group"] [data-model]')].map((el) => el.dataset.model);
    expect(available[0]).toBe(PARAKEET);
  });
});
