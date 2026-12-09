import { describe, expect, test } from "bun:test";
import { transcriptionModelLabel } from "./transcriptionModelLabel";
import {
  LOCAL_APPLE_SPEECH_MODEL, LOCAL_COHERE_2B_MODEL, LOCAL_COHERE_NANO_MODEL, LOCAL_PARAKEET_MODEL, LOCAL_WHISPER_MODELS,
} from "@/lib/localTranscriber";

describe("transcriptionModelLabel", () => {
  test("names each Whisper model the desktop records, with the casing the desktop shows", () => {
    expect(transcriptionModelLabel("QuantizedTinyEn")).toBe("Whisper Tiny (English)");
    expect(transcriptionModelLabel("QuantizedTiny")).toBe("Whisper Tiny (Multilingual)");
    expect(transcriptionModelLabel("QuantizedBaseEn")).toBe("Whisper Base (English)");
    expect(transcriptionModelLabel("QuantizedBase")).toBe("Whisper Base (Multilingual)");
    expect(transcriptionModelLabel("QuantizedSmallEn")).toBe("Whisper Small (English)");
    expect(transcriptionModelLabel("QuantizedSmall")).toBe("Whisper Small (Multilingual)");
    expect(transcriptionModelLabel("QuantizedLargeTurbo")).toBe("Whisper Large Turbo (Multilingual)");
  });

  test("names the Parakeet and Apple models, with and without the int8 suffix", () => {
    expect(transcriptionModelLabel("parakeet-tdt-0.6b-v3")).toBe("Parakeet TDT 0.6B v3");
    expect(transcriptionModelLabel("parakeet-tdt-0.6b-v3-int8")).toBe("Parakeet TDT 0.6B v3");
    expect(transcriptionModelLabel("parakeet-tdt-110m-en")).toBe("Parakeet TDT 110M (English)");
    expect(transcriptionModelLabel("parakeet-tdt-110m-en-int8")).toBe("Parakeet TDT 110M (English)");
    expect(transcriptionModelLabel("speech-transcriber")).toBe("Apple SpeechTranscriber");
    expect(transcriptionModelLabel("dictation-transcriber")).toBe("Apple Dictation");
  });

  test("names the cloud speech models by their provider's product name", () => {
    expect(transcriptionModelLabel("whisper-large-v3-turbo")).toBe("Whisper Large v3 Turbo (Tinfoil)");
    expect(transcriptionModelLabel("universal-3-5-pro")).toBe("AssemblyAI Universal-3.5 Pro");
    expect(transcriptionModelLabel("universal-2")).toBe("AssemblyAI Universal-2");
  });

  test("shows an unmapped id that is a short plain token as it is", () => {
    expect(transcriptionModelLabel("some-future-model")).toBe("some-future-model");
  });

  test("shows nothing for a missing, empty, non-string, or markup-like id", () => {
    expect(transcriptionModelLabel(undefined)).toBeNull();
    expect(transcriptionModelLabel(null)).toBeNull();
    expect(transcriptionModelLabel("")).toBeNull();
    expect(transcriptionModelLabel(42)).toBeNull();
    expect(transcriptionModelLabel("<script>alert(1)</script>")).toBeNull();
    expect(transcriptionModelLabel("a".repeat(41))).toBeNull();
  });

  test("does not return an inherited property for an id that only looks like one", () => {
    expect(transcriptionModelLabel("constructor")).toBe("constructor");
    expect(transcriptionModelLabel("__proto__")).toBe("__proto__");
  });

  test("names each local model with the desktop's native display name, the one its recorder caption shows", () => {
    const native: Record<string, string> = {
      QuantizedTinyEn: "Whisper Tiny (English)",
      QuantizedTiny: "Whisper Tiny (Multilingual)",
      QuantizedBaseEn: "Whisper Base (English)",
      QuantizedBase: "Whisper Base (Multilingual)",
      QuantizedSmallEn: "Whisper Small (English)",
      QuantizedSmall: "Whisper Small (Multilingual)",
      QuantizedLargeTurbo: "Whisper Large Turbo (Multilingual)",
    };
    for (const model of LOCAL_WHISPER_MODELS) {
      expect(transcriptionModelLabel(model.id)).toBe(native[model.id]);
    }
  });

  // Picker wording that differs from the saved label today. The picker is not changed by this PR; when the picker
  // is fixed, its label matches the saved label and this test fails, so the entry must be removed.
  const PICKER_WORDING_DRIFT: Record<string, string> = {
    QuantizedTiny: "Whisper Tiny (multilingual)",
    QuantizedBase: "Whisper Base (multilingual)",
    QuantizedSmall: "Whisper Small (multilingual)",
    QuantizedLargeTurbo: "Whisper Large Turbo",
  };

  test("each local model's picker label equals its saved label, except the known wording drift", () => {
    for (const model of LOCAL_WHISPER_MODELS) {
      expect(model.label).toBe(PICKER_WORDING_DRIFT[model.id] ?? transcriptionModelLabel(model.id));
    }
  });

  test("names Apple Speech on Mac as its settings row does", () => {
    expect(transcriptionModelLabel("apple-speech")).toBe("Apple Speech");
    expect(transcriptionModelLabel(LOCAL_APPLE_SPEECH_MODEL.id)).toBe(LOCAL_APPLE_SPEECH_MODEL.label);
  });

  test("names Cohere Transcribe 2.0 Nano and Cohere Transcribe 2.0 on the Mac as their settings rows do", () => {
    expect(transcriptionModelLabel("cohere-transcribe-2.0-nano")).toBe("Cohere Transcribe 2.0 Nano");
    expect(transcriptionModelLabel("cohere-transcribe-2.0")).toBe("Cohere Transcribe 2.0");
    expect(transcriptionModelLabel(LOCAL_COHERE_NANO_MODEL.id)).toBe(LOCAL_COHERE_NANO_MODEL.label);
    expect(transcriptionModelLabel(LOCAL_COHERE_2B_MODEL.id)).toBe(LOCAL_COHERE_2B_MODEL.label);
  });

  test("names Parakeet on the Mac (the Soniqo model id the desktop records) as its settings row does", () => {
    expect(transcriptionModelLabel("soniqo-parakeet-batch")).toBe("Parakeet TDT 0.6B v3");
    expect(transcriptionModelLabel(LOCAL_PARAKEET_MODEL.id)).toBe(LOCAL_PARAKEET_MODEL.label);
  });
});
