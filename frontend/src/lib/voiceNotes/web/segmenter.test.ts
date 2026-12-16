import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { TSTT_SAMPLE_RATE, rmsDbfs, splitSpeechWindows } from "./segmenter";
import { createTsttWasmInstance } from "./tsttWasm";
import { WEB_COHERE_PARTS } from "./webTsttModel";
import { wasmSimdVariant } from "./webTsttSupport";

function fillTone(out: Float32Array, start: number, count: number, amplitude: number, freqHz = 220): void {
  for (let i = 0; i < count; i += 1) {
    out[start + i] = amplitude * Math.sin((2 * Math.PI * freqHz * i) / TSTT_SAMPLE_RATE);
  }
}

function parsePcm16MonoWav(bytes: Uint8Array): Float32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const id = String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
    const size = view.getUint32(offset + 4, true);
    if (id === "data") {
      const sampleCount = Math.floor(size / 2);
      const out = new Float32Array(sampleCount);
      for (let i = 0; i < sampleCount; i += 1) {
        out[i] = view.getInt16(offset + 8 + i * 2, true) / 32768;
      }
      return out;
    }
    offset += 8 + size + (size & 1);
  }
  throw new Error("WAV data chunk not found");
}

describe("segmenter", () => {
  test("returns empty for empty or dead-silent audio", () => {
    expect(splitSpeechWindows(new Float32Array(0))).toEqual([]);
    const silence = new Float32Array(TSTT_SAMPLE_RATE * 5);
    expect(rmsDbfs(silence)).toBe(-100);
    expect(splitSpeechWindows(silence)).toEqual([]);
  });

  test("keeps non-silent clips up to 20s intact", () => {
    const audio = new Float32Array(TSTT_SAMPLE_RATE * 10);
    fillTone(audio, 0, audio.length, 0.1);
    const windows = splitSpeechWindows(audio);
    expect(windows).toEqual([{ startSample: 0, endSample: audio.length, startMs: 0, endMs: 10_000 }]);
  });

  test("cuts long audio cleanly at a quiet 300ms dip without dropping speech", () => {
    const audio = new Float32Array(TSTT_SAMPLE_RATE * 25);
    fillTone(audio, 0, audio.length, 0.25);
    // Insert a silent 500 ms dip centered at 16.0 s (between 12s and 20s search window).
    const dipStart = Math.floor(15.75 * TSTT_SAMPLE_RATE);
    const dipLen = Math.floor(0.5 * TSTT_SAMPLE_RATE);
    audio.fill(0, dipStart, dipStart + dipLen);

    const windows = splitSpeechWindows(audio);
    expect(windows).toHaveLength(2);
    expect(windows[0]!.startSample).toBe(0);
    expect(windows[0]!.endSample).toBe(windows[1]!.startSample);
    expect(windows[1]!.endSample).toBe(audio.length);
    expect(windows[0]!.endMs).toBeGreaterThanOrEqual(15_700);
    expect(windows[0]!.endMs).toBeLessThanOrEqual(16_300);
  });

  test("skips pure-silence middle span while preserving surrounding timing", () => {
    const audio = new Float32Array(TSTT_SAMPLE_RATE * 50);
    fillTone(audio, 0, TSTT_SAMPLE_RATE * 14, 0.2);
    // [14s .. 36s] silent (22s > 20s so an entire middle window is silent)
    fillTone(audio, TSTT_SAMPLE_RATE * 36, TSTT_SAMPLE_RATE * 14, 0.2);

    const windows = splitSpeechWindows(audio);
    expect(windows.length).toBeGreaterThanOrEqual(2);
    expect(windows[0]!.startMs).toBe(0);
    expect(windows.at(-1)!.endMs).toBe(50_000);
    for (const win of windows) {
      expect(rmsDbfs(audio.subarray(win.startSample, win.endSample))).toBeGreaterThan(-65);
    }
  });
});

const WASM_PATH = resolve(import.meta.dir, "../../../../public/wasm/tstt-lib-cohere-simd128.wasm");
const RELAXED_WASM_PATH = resolve(import.meta.dir, "../../../../public/wasm/tstt-lib-cohere-relaxed.wasm");
// Local fixtures for the end-to-end run: TSTT_TEST_MODEL (a Cohere Nano q4 .tstt file) and TSTT_TEST_WAV (16 kHz mono PCM).
const TEST_Q4_MODEL = process.env.TSTT_TEST_MODEL ?? "";
const TEST_WAV = process.env.TSTT_TEST_WAV ?? "";
const hasWasmFixtures = TEST_Q4_MODEL !== "" && TEST_WAV !== "" && existsSync(WASM_PATH) && existsSync(TEST_Q4_MODEL) && existsSync(TEST_WAV);

describe("tsttWasm integration", () => {
  test("instantiates upstream v0.3.0 wasm binaries with the minimal WASI shim", async () => {
    const paths = wasmSimdVariant() === "relaxed" ? [WASM_PATH, RELAXED_WASM_PATH] : [WASM_PATH];
    for (const wasmPath of paths) {
      const wasmBytes = readFileSync(wasmPath);
      const instance = await createTsttWasmInstance(wasmBytes);
      try {
        expect(instance.isModelLoaded).toBe(false);
        const bad = new Uint8Array(64);
        await expect(instance.loadModelFromParts(bad.byteLength, 1, async () => bad)).rejects.toThrow();
        expect(instance.isModelLoaded).toBe(false);
      } finally {
        instance.dispose();
      }
    }
  });

  test.if(hasWasmFixtures)("transcribes en_test.wav end-to-end with chunked Cohere Nano q4 model", async () => {
    const wasmBytes = readFileSync(WASM_PATH);
    const modelBytes = readFileSync(TEST_Q4_MODEL);
    const wavSamples = parsePcm16MonoWav(readFileSync(TEST_WAV));
    const windows = splitSpeechWindows(wavSamples);
    expect(windows.length).toBeGreaterThan(0);

    const instance = await createTsttWasmInstance(wasmBytes);
    try {
      let offset = 0;
      const chunks = WEB_COHERE_PARTS.map((part) => {
        const slice = modelBytes.subarray(offset, offset + part.size);
        offset += part.size;
        return slice;
      });
      await instance.loadModelFromParts(modelBytes.byteLength, chunks.length, async (i) => chunks[i]!);
      expect(instance.isModelLoaded).toBe(true);

      const texts = windows.map((w) => instance.transcribe(wavSamples.subarray(w.startSample, w.endSample))).filter(Boolean);
      const joined = texts.join(" ").toLowerCase();
      expect(joined).toContain("congress");
      expect(joined).toContain("obscenity initiative");
      expect(joined).toContain("fbi");
    } finally {
      instance.dispose();
    }
  }, 60_000);
});
