import { afterEach, describe, expect, test } from "bun:test";
import {
  __setWebTsttSupportedForTests,
  isWebTsttSupported,
  selectWebCohereWasmPath,
  wasmSimdVariant,
} from "./webTsttSupport";

function withGlobals(
  overrides: {
    Worker?: unknown;
    caches?: unknown;
    crypto?: unknown;
    navigator?: Partial<Navigator> & { deviceMemory?: number };
  },
  fn: () => void,
): void {
  const keys = ["Worker", "caches", "crypto", "navigator"] as const;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    if (key in overrides) {
      Object.defineProperty(globalThis, key, {
        value: overrides[key],
        configurable: true,
        writable: true,
      });
    }
  }
  try {
    fn();
  } finally {
    for (const [key, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
}

afterEach(() => {
  __setWebTsttSupportedForTests(null);
});

describe("webTsttSupport", () => {
  test("detects SIMD variant in WebAssembly runtime and formats path", () => {
    const variant = wasmSimdVariant();
    expect(variant === "relaxed" || variant === "simd128").toBe(true);
    expect(selectWebCohereWasmPath("/")).toBe(`/wasm/tstt-lib-cohere-${variant}.wasm`);
    expect(selectWebCohereWasmPath("/app")).toBe(`/app/wasm/tstt-lib-cohere-${variant}.wasm`);
  });

  test("returns true on desktop browsers with Worker, Cache Storage, WebCrypto, and sufficient memory", () => {
    withGlobals(
      {
        Worker: class FakeWorker {},
        caches: {},
        crypto: { subtle: {} },
        navigator: {
          userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
          platform: "MacIntel",
          maxTouchPoints: 0,
          deviceMemory: 8,
        },
      },
      () => {
        expect(isWebTsttSupported()).toBe(true);
      },
    );
  });

  test("rejects phones, Android, iPadOS desktop-mode masquerade, and low-RAM browsers", () => {
    const base = {
      Worker: class FakeWorker {},
      caches: {},
      crypto: { subtle: {} },
    };

    withGlobals(
      {
        ...base,
        navigator: {
          userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148",
          platform: "iPhone",
          maxTouchPoints: 5,
        },
      },
      () => expect(isWebTsttSupported()).toBe(false),
    );

    withGlobals(
      {
        ...base,
        navigator: {
          userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36",
          platform: "Linux armv8l",
          maxTouchPoints: 5,
        },
      },
      () => expect(isWebTsttSupported()).toBe(false),
    );

    // iPadOS requesting desktop site sends Macintosh UA + MacIntel platform + maxTouchPoints > 1
    withGlobals(
      {
        ...base,
        navigator: {
          userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15",
          platform: "MacIntel",
          maxTouchPoints: 5,
        },
      },
      () => expect(isWebTsttSupported()).toBe(false),
    );

    withGlobals(
      {
        ...base,
        navigator: {
          userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0.0.0",
          platform: "Linux x86_64",
          maxTouchPoints: 0,
          deviceMemory: 2,
        },
      },
      () => expect(isWebTsttSupported()).toBe(false),
    );
  });

  test("rejects environments without Worker or Cache Storage and honors test override", () => {
    withGlobals(
      {
        Worker: undefined,
        caches: {},
        crypto: { subtle: {} },
        navigator: { userAgent: "Mozilla/5.0 Chrome/131.0", platform: "Linux x86_64", maxTouchPoints: 0 },
      },
      () => expect(isWebTsttSupported()).toBe(false),
    );

    withGlobals(
      {
        Worker: class FakeWorker {},
        caches: undefined,
        crypto: { subtle: {} },
        navigator: { userAgent: "Mozilla/5.0 Chrome/131.0", platform: "Linux x86_64", maxTouchPoints: 0 },
      },
      () => expect(isWebTsttSupported()).toBe(false),
    );

    __setWebTsttSupportedForTests(true);
    expect(isWebTsttSupported()).toBe(true);
    __setWebTsttSupportedForTests(false);
    expect(isWebTsttSupported()).toBe(false);
  });
});
