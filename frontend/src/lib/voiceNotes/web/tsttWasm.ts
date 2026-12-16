/** Minimal WASI reactor host and linear-memory wrapper around `tstt-lib-cohere-{simd128,relaxed}.wasm`. */

const EBADF = 8;
const ENOSYS = 52;
const INITIAL_OUT_CAP = 16 * 1024;
const MAX_OUT_CAP = 256 * 1024;

interface TsttWasmExports {
  memory: WebAssembly.Memory;
  _initialize: () => void;
  malloc: (size: number) => number;
  free: (ptr: number) => void;
  tstt_load_from_memory_ex: (bufPtr: number, size: number, flags: number) => number;
  tstt_free: (modelPtr: number) => void;
  tstt_set_language: (modelPtr: number, langPtr: number) => number;
  tstt_transcribe: (modelPtr: number, samplesPtr: number, nSamples: number, outPtr: number, outCap: number) => number;
}

class WasiExitError extends Error {
  readonly exitCode: number;
  constructor(code: number) {
    super(`WASI process exited with code ${code}`);
    this.exitCode = code;
  }
}

export interface TsttWasmInstance {
  readonly isModelLoaded: boolean;
  loadModelFromParts(
    totalBytes: number,
    partCount: number,
    readPart: (index: number) => Promise<Uint8Array>,
  ): Promise<void>;
  setLanguage(language: string): void;
  transcribe(samples16k: Float32Array): string;
  unloadModel(): void;
  dispose(): void;
}

/** Instantiates a `tstt` WASI reactor binary from bytes without touching globals outside the returned handle. */
export async function createTsttWasmInstance(wasmBytes: ArrayBuffer | Uint8Array): Promise<TsttWasmInstance> {
  const srcView = wasmBytes instanceof Uint8Array ? wasmBytes : new Uint8Array(wasmBytes);
  const ownedBytes = new Uint8Array(srcView.byteLength);
  ownedBytes.set(srcView);
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let memory: WebAssembly.Memory | null = null;
  let lastErrorLine = "";

  const wasiImports = {
    clock_time_get(clockId: number, _precision: bigint, outPtr: number): number {
      if (!memory) return EBADF;
      const view = new DataView(memory.buffer);
      const ns =
        clockId === 0
          ? BigInt(Date.now()) * 1_000_000n
          : BigInt(Math.round((typeof performance !== "undefined" ? performance.now() : Date.now()) * 1e6));
      view.setBigUint64(outPtr >>> 0, ns, true);
      return 0;
    },
    fd_write(fd: number, iovsPtr: number, iovsLen: number, nwrittenPtr: number): number {
      if (!memory) return EBADF;
      const view = new DataView(memory.buffer);
      let written = 0;
      let text = "";
      for (let i = 0; i < iovsLen; i += 1) {
        const ptr = view.getUint32((iovsPtr + i * 8) >>> 0, true);
        const len = view.getUint32((iovsPtr + i * 8 + 4) >>> 0, true);
        if (len > 0) {
          text += decoder.decode(new Uint8Array(memory.buffer, ptr >>> 0, len), { stream: true });
        }
        written += len;
      }
      text += decoder.decode();
      if (fd === 2 && text.trim()) lastErrorLine = text.trim();
      view.setUint32(nwrittenPtr >>> 0, written, true);
      return 0;
    },
    fd_fdstat_get(fd: number, statPtr: number): number {
      if (!memory || fd < 0 || fd > 2) return EBADF;
      const view = new DataView(memory.buffer);
      view.setUint8(statPtr >>> 0, 2); // CHARACTER_DEVICE
      view.setUint16((statPtr + 2) >>> 0, 0, true);
      view.setBigUint64((statPtr + 8) >>> 0, 0n, true);
      view.setBigUint64((statPtr + 16) >>> 0, 0n, true);
      return 0;
    },
    fd_fdstat_set_flags: () => ENOSYS,
    fd_prestat_get: () => EBADF,
    fd_prestat_dir_name: () => EBADF,
    fd_close: () => 0,
    fd_read: () => EBADF,
    fd_seek: () => EBADF,
    path_open: () => ENOSYS,
    poll_oneoff: () => ENOSYS,
    proc_exit(code: number): never {
      throw new WasiExitError(code);
    },
  };

  const { instance } = await WebAssembly.instantiate(ownedBytes.buffer, { wasi_snapshot_preview1: wasiImports });
  const exports = instance.exports as unknown as TsttWasmExports;
  memory = exports.memory;
  exports._initialize();

  let rawModelPtr = 0;
  let modelPtr = 0;
  let disposed = false;

  const unloadModel = () => {
    if (modelPtr !== 0) {
      exports.tstt_free(modelPtr);
      modelPtr = 0;
    }
    if (rawModelPtr !== 0) {
      exports.free(rawModelPtr);
      rawModelPtr = 0;
    }
  };

  const setLanguage = (language: string) => {
    if (disposed || modelPtr === 0) throw new Error("tstt model is not loaded");
    const encoded = encoder.encode(`${language}\0`);
    const ptr = exports.malloc(encoded.byteLength) >>> 0;
    if (ptr === 0) throw new Error("WASM out of memory setting language");
    try {
      new Uint8Array(exports.memory.buffer, ptr, encoded.byteLength).set(encoded);
      const rc = exports.tstt_set_language(modelPtr, ptr);
      if (rc !== 0) throw new Error(`tstt_set_language(${language}) failed with code ${rc}`);
    } finally {
      exports.free(ptr);
    }
  };

  return {
    get isModelLoaded() {
      return !disposed && modelPtr !== 0;
    },

    async loadModelFromParts(totalBytes, partCount, readPart): Promise<void> {
      if (disposed) throw new Error("tstt WASM instance has been disposed");
      unloadModel();
      const raw = exports.malloc(totalBytes + 64) >>> 0;
      if (raw === 0) throw new Error(`WASM out of memory allocating ${totalBytes} bytes for model`);
      rawModelPtr = raw;
      const aligned = ((raw + 63) & ~63) >>> 0;

      try {
        let offset = 0;
        for (let i = 0; i < partCount; i += 1) {
          const partBytes = await readPart(i);
          if (offset + partBytes.byteLength > totalBytes) {
            throw new Error("Model parts exceed declared total byte length");
          }
          // Re-acquire `.buffer` on every write because WASM memory may grow during allocation.
          new Uint8Array(exports.memory.buffer, (aligned + offset) >>> 0, partBytes.byteLength).set(partBytes);
          offset += partBytes.byteLength;
        }
        if (offset !== totalBytes) {
          throw new Error(`Incomplete model parts: expected ${totalBytes} bytes, copied ${offset}`);
        }
        lastErrorLine = "";
        const loaded = exports.tstt_load_from_memory_ex(aligned, totalBytes, 0) >>> 0;
        if (loaded === 0) {
          throw new Error(lastErrorLine || "tstt_load_from_memory_ex returned null");
        }
        modelPtr = loaded;
        setLanguage("en");
      } catch (error) {
        unloadModel();
        throw error;
      }
    },

    setLanguage,

    transcribe(samples16k: Float32Array): string {
      if (disposed || modelPtr === 0) throw new Error("tstt model is not loaded");
      if (samples16k.length === 0) return "";
      const samplesPtr = exports.malloc(samples16k.byteLength) >>> 0;
      if (samplesPtr === 0) throw new Error("WASM out of memory allocating audio buffer");
      try {
        new Float32Array(exports.memory.buffer, samplesPtr, samples16k.length).set(samples16k);
        let cap = INITIAL_OUT_CAP;
        for (;;) {
          const outPtr = exports.malloc(cap) >>> 0;
          if (outPtr === 0) throw new Error("WASM out of memory allocating transcript buffer");
          try {
            lastErrorLine = "";
            const written = exports.tstt_transcribe(modelPtr, samplesPtr, samples16k.length, outPtr, cap);
            if (written < 0) {
              throw new Error(lastErrorLine || "tstt_transcribe failed on audio segment");
            }
            if (written + 1 >= cap && cap < MAX_OUT_CAP) {
              cap *= 2;
              continue;
            }
            const validLen = Math.min(written, cap - 1);
            return decoder.decode(new Uint8Array(exports.memory.buffer, outPtr, validLen)).trim();
          } finally {
            exports.free(outPtr);
          }
        }
      } finally {
        exports.free(samplesPtr);
      }
    },

    unloadModel,

    dispose() {
      if (disposed) return;
      unloadModel();
      disposed = true;
    },
  };
}
