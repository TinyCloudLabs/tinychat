/**
 * Lossless quietest-dip 20 s speech window splitter matching `desktop/tstt-engine` and `third_party/tstt/src/model.c`.
 * Clips `<= 20 s` stay intact; longer audio cuts at the lowest-energy 300 ms dip in the last 40% of each 20 s span,
 * and windows at or below -65 dBFS are skipped as silence without dropping non-silent audio.
 */

export const TSTT_SAMPLE_RATE = 16_000;
export const TSTT_CHUNK_FRAME_SAMPLES = 320; // 20 ms at 16 kHz
export const TSTT_MAX_CHUNK_SEC = 20;
export const TSTT_QUIET_DIP_FRAMES = 15; // 300 ms
export const TSTT_SILENCE_RMS_DBFS = -65.0;

export interface SpeechWindow {
  startSample: number;
  endSample: number;
  startMs: number;
  endMs: number;
}

export function rmsDbfs(samples: Float32Array): number {
  if (samples.length === 0) return -100.0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i]!;
    sumSq += s * s;
  }
  return 10.0 * Math.log10(sumSq / samples.length + 1e-10);
}

function frameMeanEnergy(samples: Float32Array, start: number, len: number): number {
  let sum = 0;
  for (let i = 0; i < len; i += 1) {
    const s = samples[start + i]!;
    sum += s * s;
  }
  return sum / Math.max(1, len);
}

export function splitSpeechWindows(samples16k: Float32Array): SpeechWindow[] {
  const nSamples = samples16k.length;
  if (nSamples === 0) return [];

  const framesPerChunk = TSTT_MAX_CHUNK_SEC * (TSTT_SAMPLE_RATE / TSTT_CHUNK_FRAME_SAMPLES);
  const maxChunkSamples = framesPerChunk * TSTT_CHUNK_FRAME_SAMPLES;
  const minFrames = Math.floor((framesPerChunk * 3) / 5);
  const totalFrames = Math.floor(nSamples / TSTT_CHUNK_FRAME_SAMPLES);
  const halfDip = Math.floor(TSTT_QUIET_DIP_FRAMES / 2);

  const windows: SpeechWindow[] = [];
  let f0 = 0;
  while (f0 * TSTT_CHUNK_FRAME_SAMPLES < nSamples) {
    const s0 = f0 * TSTT_CHUNK_FRAME_SAMPLES;
    const rem = nSamples - s0;
    if (rem <= maxChunkSamples) {
      if (rmsDbfs(samples16k.subarray(s0, nSamples)) > TSTT_SILENCE_RMS_DBFS) {
        windows.push({
          startSample: s0,
          endSample: nSamples,
          startMs: Math.round((s0 / TSTT_SAMPLE_RATE) * 1000),
          endMs: Math.round((nSamples / TSTT_SAMPLE_RATE) * 1000),
        });
      }
      break;
    }

    const fLo = f0 + minFrames;
    const fHi = Math.min(f0 + framesPerChunk, totalFrames);
    const scan0 = Math.max(f0, fLo + 1 - TSTT_QUIET_DIP_FRAMES);
    const ring = new Float64Array(TSTT_QUIET_DIP_FRAMES);
    let wsum = 0;
    let rlen = 0;
    let rpos = 0;
    let bestEnergy = Number.POSITIVE_INFINITY;
    let bestFrame = fHi;

    for (let f = scan0; f < fHi; f += 1) {
      const start = f * TSTT_CHUNK_FRAME_SAMPLES;
      const energy = frameMeanEnergy(samples16k, start, TSTT_CHUNK_FRAME_SAMPLES);
      if (rlen < TSTT_QUIET_DIP_FRAMES) {
        ring[rlen] = energy;
        wsum += energy;
        rlen += 1;
      } else {
        wsum += energy - ring[rpos]!;
        ring[rpos] = energy;
        rpos = (rpos + 1) % TSTT_QUIET_DIP_FRAMES;
      }
      if (f >= fLo && rlen === TSTT_QUIET_DIP_FRAMES && wsum <= bestEnergy) {
        bestEnergy = wsum;
        bestFrame = f - halfDip;
      }
    }

    if (bestFrame <= f0) bestFrame = fHi;
    const s1 = bestFrame * TSTT_CHUNK_FRAME_SAMPLES;
    if (rmsDbfs(samples16k.subarray(s0, s1)) > TSTT_SILENCE_RMS_DBFS) {
      windows.push({
        startSample: s0,
        endSample: s1,
        startMs: Math.round((s0 / TSTT_SAMPLE_RATE) * 1000),
        endMs: Math.round((s1 / TSTT_SAMPLE_RATE) * 1000),
      });
    }
    f0 = bestFrame;
  }

  return windows;
}
