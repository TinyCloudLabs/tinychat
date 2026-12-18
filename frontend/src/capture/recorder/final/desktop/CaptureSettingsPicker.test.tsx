import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { createFakeDesktopCaptureExtras, type FakeDesktopCaptureExtrasOptions } from "@/lib/voiceNotes/fakeDesktopCaptureExtras";
import { installDom } from "@/test/dom";
import { CaptureSettings } from "./CaptureSettings";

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
