import { expect, test } from "bun:test";
import { LOCAL_DESKTOP_NO_MODEL_EXPLANATION, localDesktopCaption, localDesktopExplanation } from "./useDesktopWhisper";

// The Local stop's copy names the selected desktop model without prefixing or mentioning Whisper.

test("Parakeet selected: the copy names Parakeet", () => {
  expect(localDesktopCaption("Parakeet TDT 110M (English)")).toBe("Parakeet TDT 110M (English) on this computer, after you stop.");
  expect(localDesktopExplanation("Parakeet TDT 110M (English)")).toBe(
    "Parakeet TDT 110M (English) transcribes on this computer after you stop, and nothing leaves the machine. Change the model in ⚙︎ Settings.");
});

test("Apple Speech selected: the copy names Apple Speech", () => {
  expect(localDesktopCaption("Apple Speech")).toBe("Apple Speech on this computer, after you stop.");
  expect(localDesktopExplanation("Apple Speech")).toBe(
    "Apple Speech transcribes on this computer after you stop, and nothing leaves the machine. Change the model in ⚙︎ Settings.");
});

test("Cohere Transcribe selected: the copy names Cohere Transcribe", () => {
  expect(localDesktopCaption("Cohere Transcribe 2.0 Nano")).toBe("Cohere Transcribe 2.0 Nano on this computer, after you stop.");
  expect(localDesktopExplanation("Cohere Transcribe 2.0")).toBe(
    "Cohere Transcribe 2.0 transcribes on this computer after you stop, and nothing leaves the machine. Change the model in ⚙︎ Settings.");
});

test("generic no-model explanation does not name Whisper", () => {
  expect(LOCAL_DESKTOP_NO_MODEL_EXPLANATION).toBe(
    "Transcribes on this computer after you stop, and nothing leaves the machine. Get a model in ⚙︎ Settings.");
});
