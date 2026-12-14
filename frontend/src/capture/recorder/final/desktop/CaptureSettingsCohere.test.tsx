import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { createFakeDesktopCaptureExtras, type FakeDesktopCaptureExtrasOptions } from "@/lib/voiceNotes/fakeDesktopCaptureExtras";
import { installDom } from "@/test/dom";
import { CaptureSettings } from "./CaptureSettings";

// Desktop local model catalog in the ⚙︎ popover: Apple Speech (when available), Cohere Transcribe 2.0
// (>= 12 GiB RAM), Cohere Transcribe 2.0 Nano, and Parakeet TDT 110M (English).

const APPLE_SPEECH = "apple-speech";
const COHERE_2B = "cohere-transcribe-2.0";
const COHERE_NANO = "cohere-transcribe-2.0-nano";
const PARAKEET = "parakeet-tdt-110m-en";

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
  const fake = createFakeDesktopCaptureExtras({ appleSpeech: true, cohere2B: true, cohereNano: true, parakeet: true, ...options });
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<CaptureSettings variant="app" inputs={null} extras={fake.extras} defaultOpen />));
  await settle();
  const section = () => host.querySelector<HTMLElement>('section[aria-labelledby="cs-model-h"]')!;
  const row = (id: string) => section().querySelector<HTMLElement>(`[data-model="${id}"]`);
  const available = () => [...section().querySelectorAll<HTMLElement>('[role="group"] [data-model]')].map((el) => el.dataset.model);
  return { fake, section, row, available };
}

describe("CaptureSettings, Cohere Transcribe", () => {
  test("lists Apple Speech, Cohere Transcribe 2.0, Cohere Transcribe 2.0 Nano, and Parakeet TDT 110M with names and sizes", async () => {
    const { row, available } = await open({ downloaded: [APPLE_SPEECH], selected: APPLE_SPEECH });
    expect(available()).toEqual([COHERE_2B, COHERE_NANO, PARAKEET]);
    expect(row(COHERE_NANO)?.closest('[role="group"]')?.getAttribute("aria-label")).toBe("Available to download");
    expect(row(COHERE_NANO)?.querySelector(".cs-name")?.textContent).toBe("Cohere Transcribe 2.0 Nano");
    expect(row(COHERE_NANO)?.querySelector("small")?.textContent).toBe("446 MB");
    expect(row(COHERE_NANO)?.querySelector(".cs-sub")?.textContent).toBe("Fast · Multilingual");
    expect(row(COHERE_NANO)?.textContent).toBe("Cohere Transcribe 2.0 NanoFast · Multilingual446 MBGet");
    expect(row(COHERE_2B)?.querySelector(".cs-name")?.textContent).toBe("Cohere Transcribe 2.0");
    expect(row(COHERE_2B)?.querySelector("small")?.textContent).toBe("2.1 GB");
    expect(row(COHERE_2B)?.querySelector(".cs-sub")?.textContent).toBe("Most accurate · Multilingual");
    expect(row(COHERE_2B)?.textContent).toBe("Cohere Transcribe 2.0Most accurate · Multilingual2.1 GBGet");
  });

  test("Get downloads Cohere Transcribe 2.0 Nano with progress; on disk it becomes a radio, and choosing it selects it", async () => {
    const { fake, row } = await open({ downloaded: [APPLE_SPEECH], selected: APPLE_SPEECH });
    await act(async () => row(COHERE_NANO)!.querySelector<HTMLButtonElement>(`[data-testid="get-${COHERE_NANO}"]`)!.click());
    expect(fake.calls).toContain(`models.download:${COHERE_NANO}`);
    await act(async () => fake.emitProgress(COHERE_NANO, 0.42));
    expect(row(COHERE_NANO)?.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("42");
    await act(async () => fake.finishDownload(COHERE_NANO));
    await settle();
    const radio = row(COHERE_NANO)?.querySelector<HTMLElement>('[role="radio"]');
    expect(radio?.closest('[role="radiogroup"]')?.querySelector(`[data-model="${APPLE_SPEECH}"]`)).not.toBeNull();
    expect(radio?.getAttribute("aria-checked")).toBe("false");
    await act(async () => radio!.click());
    await settle();
    expect(fake.calls).toContain(`models.select:${COHERE_NANO}`);
    expect(row(COHERE_NANO)?.querySelector('[role="radio"]')?.getAttribute("aria-checked")).toBe("true");
    expect(row(COHERE_NANO)?.textContent).toBe("Cohere Transcribe 2.0 NanoFast · Multilingual446 MB");
  });

  test("Get downloads Cohere Transcribe 2.0 with progress, and choosing it selects it", async () => {
    const { fake, row } = await open({ downloaded: [APPLE_SPEECH], selected: APPLE_SPEECH });
    await act(async () => row(COHERE_2B)!.querySelector<HTMLButtonElement>(`[data-testid="get-${COHERE_2B}"]`)!.click());
    expect(fake.calls).toContain(`models.download:${COHERE_2B}`);
    await act(async () => fake.emitProgress(COHERE_2B, 0.9));
    expect(row(COHERE_2B)?.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("90");
    await act(async () => fake.finishDownload(COHERE_2B));
    await settle();
    await act(async () => row(COHERE_2B)!.querySelector<HTMLElement>('[role="radio"]')!.click());
    await settle();
    expect(fake.calls).toContain(`models.select:${COHERE_2B}`);
    expect(row(COHERE_2B)?.querySelector('[role="radio"]')?.getAttribute("aria-checked")).toBe("true");
  });

  test("on disk, all four models are radios in the app's order, and the selected one is checked", async () => {
    const { section, row } = await open({
      downloaded: [APPLE_SPEECH, COHERE_2B, COHERE_NANO, PARAKEET], selected: COHERE_2B,
    });
    const radios = [...section().querySelectorAll<HTMLElement>('[role="radiogroup"] [data-model]')].map((el) => el.dataset.model);
    expect(radios).toEqual([APPLE_SPEECH, COHERE_2B, COHERE_NANO, PARAKEET]);
    expect(row(COHERE_2B)?.querySelector('[role="radio"]')?.getAttribute("aria-checked")).toBe("true");
    expect(row(COHERE_NANO)?.querySelector('[role="radio"]')?.getAttribute("aria-checked")).toBe("false");
    expect(row(COHERE_2B)?.textContent).toBe("Cohere Transcribe 2.0Most accurate · Multilingual2.1 GB");
  });

  test("a Mac below 12 GiB omits Cohere Transcribe 2.0 and shows Nano and Parakeet", async () => {
    const { row, available } = await open({ cohere2B: false, downloaded: [APPLE_SPEECH], selected: APPLE_SPEECH });
    expect(row(COHERE_NANO)).not.toBeNull();
    expect(row(COHERE_2B)).toBeNull();
    expect(available()).toEqual([COHERE_NANO, PARAKEET]);
  });
});
