/** Runtime detection for browser-local `tstt` Cohere Transcribe 2.0 Nano (WASM). */

let testSupportOverride: boolean | null = null;

// Minimal WebAssembly probes:
// 1. simd128: `v128.const 0; drop`
const SIMD128_PROBE = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
  0x03, 0x02, 0x01, 0x00,
  0x0a, 0x17, 0x01, 0x15, 0x00,
  0xfd, 0x0c, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0x1a,
  0x0b,
]);

// 2. relaxed-simd: `v128.const 0; i32x4.relaxed_trunc_f32x4_s; drop`
const RELAXED_SIMD_PROBE = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
  0x03, 0x02, 0x01, 0x00,
  0x0a, 0x1a, 0x01, 0x18, 0x00,
  0xfd, 0x0c, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0xfd, 0x81, 0x02,
  0x1a,
  0x0b,
]);

const MOBILE_UA_RE = /(?:iPhone|iPod|iPad|Android|Mobile|IEMobile|Opera Mini)/i;

/** Allows tests to toggle browser-local `tstt` support deterministically. */
export function __setWebTsttSupportedForTests(value: boolean | null): void {
  testSupportOverride = value;
}

export function wasmSimdVariant(): "relaxed" | "simd128" | null {
  if (typeof WebAssembly !== "object" || typeof WebAssembly.validate !== "function") {
    return null;
  }
  try {
    if (WebAssembly.validate(RELAXED_SIMD_PROBE)) return "relaxed";
    if (WebAssembly.validate(SIMD128_PROBE)) return "simd128";
  } catch {
    return null;
  }
  return null;
}

export function selectWebCohereWasmPath(baseUrl = "/"): string | null {
  const variant = wasmSimdVariant();
  if (!variant) return null;
  const normalizedBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return `${normalizedBase}wasm/tstt-lib-cohere-${variant}.wasm`;
}

/** True only on desktop browsers with WASM SIMD, Dedicated Workers, Cache Storage, and sufficient memory headroom. */
export function isWebTsttSupported(): boolean {
  if (testSupportOverride !== null) return testSupportOverride;
  if (typeof Worker === "undefined") return false;
  if (typeof caches === "undefined") return false;
  if (typeof crypto === "undefined" || !crypto.subtle) return false;
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent ?? "";
  if (MOBILE_UA_RE.test(ua)) return false;
  // iPadOS Safari reports a desktop Macintosh UA with multi-touch points.
  if (navigator.platform === "MacIntel" && (navigator.maxTouchPoints ?? 0) > 1) return false;
  const deviceMemory = (navigator as Navigator & { deviceMemory?: unknown }).deviceMemory;
  if (typeof deviceMemory === "number" && Number.isFinite(deviceMemory) && deviceMemory < 4) return false;
  return wasmSimdVariant() !== null;
}
