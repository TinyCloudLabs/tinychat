import { expect, test } from "bun:test";
import { LOCAL_DESKTOP_NO_MODEL_EXPLANATION, localDesktopCaption, localDesktopExplanation } from "./useDesktopWhisper";

// The Local stop's copy names the selected model. Parakeet, Apple Speech and Cohere Transcribe name their own engine;
// Whisper's copy is unchanged.

test("Parakeet selected: the copy names Parakeet, not Whisper", () => {
  expect(localDesktopCaption("Parakeet TDT 0.6B v3")).toBe("Parakeet TDT 0.6B v3 on this Mac, after you stop.");
  expect(localDesktopExplanation("Parakeet TDT 0.6B v3")).toBe(
    "Parakeet TDT 0.6B v3 transcribes on this Mac after you stop, and nothing leaves the machine. Change the model in ⚙︎ Settings.");
});

test("Apple Speech selected: the copy names Apple Speech, not Whisper", () => {
  expect(localDesktopCaption("Apple Speech")).toBe("Apple Speech on this Mac, after you stop.");
  expect(localDesktopExplanation("Apple Speech")).toBe(
    "Apple Speech transcribes on this Mac after you stop, and nothing leaves the machine. Change the model in ⚙︎ Settings.");
});

test("Cohere Transcribe selected: the copy names Cohere Transcribe, not Whisper", () => {
  expect(localDesktopCaption("Cohere Transcribe 2.0 Nano")).toBe("Cohere Transcribe 2.0 Nano on this Mac, after you stop.");
  expect(localDesktopExplanation("Cohere Transcribe 2.0")).toBe(
    "Cohere Transcribe 2.0 transcribes on this Mac after you stop, and nothing leaves the machine. Change the model in ⚙︎ Settings.");
});

test("generic no-model explanation does not name Whisper", () => {
  expect(LOCAL_DESKTOP_NO_MODEL_EXPLANATION).toBe(
    "Transcribes on this Mac after you stop, and nothing leaves the machine. Get a model in ⚙︎ Settings.");
});

test("Whisper selected: the copy is as before", () => {
  expect(localDesktopCaption("Whisper Small (English)")).toBe("Whisper Small (English) on this Mac, after you stop.");
  expect(localDesktopExplanation("Whisper Small (English)")).toBe(
    "Whisper Small (English) transcribes on this Mac after you stop, and nothing leaves the machine. Change the model in ⚙︎ Settings.");
});
