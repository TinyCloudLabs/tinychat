import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { createFakeDesktopCaptureExtras, type FakeDesktopCaptureExtrasOptions } from "@/lib/voiceNotes/fakeDesktopCaptureExtras";
import { installDom } from "@/test/dom";
import { CaptureSettings } from "./CaptureSettings";

const PARAKEET = "parakeet-tdt-110m-en";
const COHERE_NANO = "cohere-transcribe-2.0-nano";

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
  const fake = createFakeDesktopCaptureExtras({ parakeet: true, ...options });
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<CaptureSettings variant="app" inputs={null} extras={fake.extras} defaultOpen />));
  await settle();
  const section = () => host.querySelector<HTMLElement>('section[aria-labelledby="cs-model-h"]')!;
  const row = () => section().querySelector<HTMLElement>(`[data-model="${PARAKEET}"]`);
  return { fake, section, row };
}

describe("CaptureSettings, Parakeet", () => {
  test("lists Parakeet TDT 110M (English) with its name, size (117 MB), and Get", async () => {
    const { section, row } = await open({ downloaded: [COHERE_NANO], selected: COHERE_NANO });
    const rows = [...section().querySelectorAll<HTMLElement>('[role="group"] [data-model]')].map((el) => el.dataset.model);
    expect(rows).toContain(PARAKEET);
    expect(row()?.closest('[role="group"]')?.getAttribute("aria-label")).toBe("Available to download");
    expect(row()?.querySelector(".cs-name")?.textContent).toBe("Parakeet TDT 110M (English)");
    expect(row()?.querySelector("small")?.textContent).toBe("117 MB");
    expect(row()?.querySelector(".cs-sub")?.textContent).toBe("Fastest · English only");
    expect(row()?.textContent).toBe("Parakeet TDT 110M (English)Fastest · English only117 MBGet");
  });

  test("Get downloads it with progress; on disk it becomes a radio in the same group, and choosing it selects it", async () => {
    const { fake, row } = await open({ downloaded: [COHERE_NANO], selected: COHERE_NANO });
    await act(async () => row()!.querySelector<HTMLButtonElement>(`[data-testid="get-${PARAKEET}"]`)!.click());
    expect(fake.calls).toContain(`models.download:${PARAKEET}`);
    await act(async () => fake.emitProgress(PARAKEET, 0.63));
    expect(row()?.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("63");
    await act(async () => fake.finishDownload(PARAKEET));
    await settle();
    const radio = row()?.querySelector<HTMLElement>('[role="radio"]');
    expect(radio?.closest('[role="radiogroup"]')?.querySelector(`[data-model="${COHERE_NANO}"]`)).not.toBeNull();
    expect(radio?.getAttribute("aria-checked")).toBe("false");
    await act(async () => radio!.click());
    await settle();
    expect(fake.calls).toContain(`models.select:${PARAKEET}`);
    expect(row()?.querySelector('[role="radio"]')?.getAttribute("aria-checked")).toBe("true");
  });

  test("selected and on disk, it is the checked radio", async () => {
    const { row } = await open({ downloaded: [COHERE_NANO, PARAKEET], selected: PARAKEET });
    expect(row()?.querySelector('[role="radio"]')?.getAttribute("aria-checked")).toBe("true");
    expect(row()?.textContent).toBe("Parakeet TDT 110M (English)Fastest · English only117 MB");
  });
});
