import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { embedSpeaker } from "./titanetEmbed";
import { withTitanetMel } from "./titanetMelFrontend";

// PCM16-valued sweep with three completely silent frames to exercise the log floor.
function referencePcm(): Float32Array {
  return Float32Array.from({ length: 4096 }, (_, i) =>
    i >= 960 && i < 1760 ? 0 : ((19 * i * i + 79 * i) % 65536 - 32768) / 32768);
}

describe("TitaNet 16 kHz mel frontend", () => {
  test("matches every float32 of the live enrollment worker, including row padding", async () => {
    const pcm = referencePcm();
    const borrowed = await withTitanetMel(pcm, async ({ frames, padded, features }) => {
      expect(pcm.every((x) => x === 0)).toBe(true);
      expect(frames).toBe(24);
      expect(padded).toBe(32);
      expect(features.length).toBe(80 * padded);
      await Promise.resolve(); // Features remain available throughout an async inference.
      // SHA-256 of On(referencePcm()).features from voiceprints.tinycloud.xyz/assets/embed.worker-DbjORjjk.js.
      const bytes = new Uint8Array(features.buffer, features.byteOffset, features.byteLength);
      expect(createHash("sha256").update(bytes).digest("hex"))
        .toBe("8bcb902954b121d4554ce2c7446abed6b7af3560c3bcf5957c4060c0289c5973");
      return features;
    });
    expect(borrowed.every((x) => x === 0)).toBe(true);
  });

  test("wipes features and only the borrowed PCM window when inference rejects", async () => {
    const pcm = referencePcm();
    const first = pcm[0];
    const last = pcm[pcm.length - 1];
    const chunk = pcm.subarray(1, -1);
    let borrowed: Float32Array | undefined;
    await expect(withTitanetMel(chunk, async ({ features }) => {
      borrowed = features;
      expect(features.some((x) => x !== 0)).toBe(true);
      throw new Error("inference failed");
    })).rejects.toThrow("inference failed");
    expect(borrowed?.every((x) => x === 0)).toBe(true);
    expect(chunk.every((x) => x === 0)).toBe(true);
    expect(pcm[0]).toBe(first);
    expect(pcm[pcm.length - 1]).toBe(last);
  });

  test("counts only complete frames and pads to the next multiple of 16", async () => {
    for (const [samples, frames, padded] of [[399, 0, 0], [400, 1, 16], [559, 1, 16], [560, 2, 16], [2800, 16, 16], [2960, 17, 32]]) {
      const pcm = new Float32Array(samples).fill(0.125);
      await withTitanetMel(pcm, (input) => {
        expect([input.frames, input.padded]).toEqual([frames, padded]);
        expect(input.features.length).toBe(80 * padded);
        if (frames === 1) expect(input.features.every((x) => x === 0)).toBe(true);
      });
      expect(pcm.every((x) => x === 0)).toBe(true);
    }
  });

  test("cancelling before dispatch wipes owned PCM without loading the model", async () => {
    const controller = new AbortController();
    const pcm = referencePcm();
    const queued = embedSpeaker(pcm, controller.signal);
    controller.abort();
    await expect(queued).rejects.toBe(controller.signal.reason);
    expect(pcm.every((x) => x === 0)).toBe(true);

    const next = referencePcm();
    await expect(embedSpeaker(next, controller.signal)).rejects.toBe(controller.signal.reason);
    expect(next.every((x) => x === 0)).toBe(true);
  });
});
