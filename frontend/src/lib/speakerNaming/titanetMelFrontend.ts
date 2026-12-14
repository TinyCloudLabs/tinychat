// Match the OpenKey enrollment worker (embed.worker-DbjORjjk.js). Keep the
// intermediates in float64; only the normalized ONNX input rounds to float32.
const RATE = 16_000;
const FRAME = 400;
const HOP = 160;
const FFT = 512;
const MELS = 80;
const LOG_FLOOR = 1.1920928955078125e-7;

const hann = Float64Array.from({ length: FRAME }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / FRAME));
const reversed = Uint16Array.from({ length: FFT }, (_, i) => {
  let bits = 0;
  for (let n = 1; n < FFT; n <<= 1, i >>= 1) bits = (bits << 1) | (i & 1);
  return bits;
});
const cos = Float64Array.from({ length: FFT / 2 }, (_, i) => Math.cos(-2 * Math.PI / FFT * i));
const sin = Float64Array.from({ length: FFT / 2 }, (_, i) => Math.sin(-2 * Math.PI / FFT * i));

// Slaney spacing and area normalization. Store only each triangle's support,
// in ascending FFT bin order so the summation matches the dense reference.
const maxMel = 15 + 27 * Math.log(7600 / 1000) / Math.log(6.4);
const edges = Float64Array.from({ length: MELS + 2 }, (_, i) => {
  const mel = maxMel * i / (MELS + 1);
  return mel < 15 ? 200 * mel / 3 : 1000 * Math.exp((mel - 15) * Math.log(6.4) / 27);
});
const filters = Array.from({ length: MELS }, (_, m) => {
  const lo = edges[m];
  const mid = edges[m + 1];
  const hi = edges[m + 2];
  const start = Math.ceil(lo * FFT / RATE);
  const end = Math.ceil(hi * FFT / RATE);
  const area = 2 / (hi - lo);
  const weights = Float64Array.from({ length: end - start }, (_, i) => {
    const hz = (start + i) * RATE / FFT;
    return Math.max(0, Math.min((hz - lo) / (mid - lo), (hi - hz) / (hi - mid))) * area;
  });
  return { start, weights };
});

/** In-place radix-2 FFT on bit-reversed input; reuse real for the power spectrum. */
function powerSpectrum(real: Float64Array, imag: Float64Array): void {
  for (let size = 2; size <= FFT; size <<= 1) {
    const half = size >> 1;
    const step = FFT / size;
    for (let base = 0; base < FFT; base += size) {
      for (let k = 0; k < half; k++) {
        const a = base + k;
        const b = a + half;
        const c = cos[k * step];
        const s = sin[k * step];
        const re = real[b] * c - imag[b] * s;
        const im = real[b] * s + imag[b] * c;
        real[b] = real[a] - re;
        imag[b] = imag[a] - im;
        real[a] += re;
        imag[a] += im;
      }
    }
  }
  for (let i = 0; i <= FFT / 2; i++) real[i] = real[i] * real[i] + imag[i] * imag[i];
}

interface MelInput {
  features: Float32Array;
  frames: number;
  padded: number;
}

function extract(pcm: Float32Array, { frames, padded, features }: MelInput): void {
  const real = new Float64Array(FFT);
  const imag = new Float64Array(FFT);
  const logs = new Float64Array(frames * MELS);
  try {
    for (let frame = 0; frame < frames; frame++) {
      real.fill(0);
      imag.fill(0);
      let previous = 0;
      for (let i = 0; i < FRAME; i++) {
        const sample = pcm[frame * HOP + i] * 32768;
        real[reversed[i]] = (i === 0 ? sample * 0.03 : sample - 0.97 * previous) * hann[i];
        previous = sample;
      }
      powerSpectrum(real, imag);
      for (let m = 0; m < MELS; m++) {
        const { start, weights } = filters[m];
        let energy = 0;
        for (let k = 0; k < weights.length; k++) energy += weights[k] * real[start + k];
        logs[m * frames + frame] = Math.log(Math.max(energy, LOG_FLOOR));
      }
    }

    for (let m = 0; m < MELS; m++) {
      const row = m * frames;
      let mean = 0;
      for (let i = 0; i < frames; i++) mean += logs[row + i];
      mean /= Math.max(frames, 1);
      let variance = 0;
      for (let i = 0; i < frames; i++) variance += (logs[row + i] - mean) ** 2;
      const std = Math.sqrt(variance / Math.max(frames, 1)) + 1e-5;
      for (let i = 0; i < frames; i++) features[m * padded + i] = (logs[row + i] - mean) / std;
    }
  } finally {
    real.fill(0);
    imag.fill(0);
    logs.fill(0);
    pcm.fill(0);
  }
}

/** Consume 16 kHz mono PCM. The callback borrows [1, 80, padded] only until it settles. */
export async function withTitanetMel<T>(pcm: Float32Array, use: (input: MelInput) => T | Promise<T>): Promise<T> {
  const frames = pcm.length < FRAME ? 0 : 1 + Math.floor((pcm.length - FRAME) / HOP);
  const padded = Math.ceil(frames / 16) * 16;
  const input = { frames, padded, features: new Float32Array(MELS * padded) };
  try {
    extract(pcm, input);
    return await use(input);
  } finally {
    input.features.fill(0);
  }
}
