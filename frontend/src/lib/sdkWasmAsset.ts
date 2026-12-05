// Used by vite.config.ts (`tinycloud-sdk-wasm-asset`, TC-2882). The published @tinycloud/web-sdk bundle
// (dist/index.mjs) carries its 1.4 MB WASM as a ~1.9 MB base64 string that the module decodes at
// module evaluation. The build moves those bytes into a separately fetched asset and hands wasm-bindgen
// its URL instead, the same way franken-markdown loads its WASM.

/** The base64 of a WASM binary starts with its magic number, `\0asm`. */
const WASM_BASE64_LITERAL = /"(AGFzbQ[A-Za-z0-9+/=]*)"/;
const INIT_ARGUMENT = "module_or_path:";

export type InlinedSdkWasm = {
  /** The inlined WASM, base64. */
  base64: string;
  /** `code` with wasm-bindgen's init argument replaced by the URL expression. */
  code: string;
};

/**
 * Finds the WASM the SDK inlines as `module_or_path: <decode IIFE>(…, "<base64>", …)` and replaces that IIFE
 * with the URL expression `urlFor` returns for those bytes (wasm-bindgen then fetches it). Null when the code
 * carries no inlined WASM. Throws when it does but not in that shape, or carries a second one, so an SDK upgrade
 * can't silently put WASM back into the entry chunk.
 */
export function extractInlinedSdkWasm(code: string, urlFor: (base64: string) => string): InlinedSdkWasm | null {
  const literal = WASM_BASE64_LITERAL.exec(code);
  if (!literal) return null;
  const argumentStart = code.lastIndexOf(INIT_ARGUMENT, literal.index);
  const decoder = argumentStart < 0 ? "" : code.slice(argumentStart + INIT_ARGUMENT.length, literal.index);
  const callEnd = code.indexOf(")", literal.index + literal[0].length);
  if (argumentStart < 0 || !decoder.startsWith("function(") || !decoder.includes("atob(") || callEnd < 0
    || code.slice(literal.index + literal[0].length, callEnd).trim() !== ",void 0") {
    throw new Error("@tinycloud/web-sdk inlines its WASM in an unrecognised form: update extractInlinedSdkWasm (src/lib/sdkWasmAsset.ts)");
  }
  const extracted = code.slice(0, argumentStart + INIT_ARGUMENT.length) + urlFor(literal[1]) + code.slice(callEnd + 1);
  if (WASM_BASE64_LITERAL.test(extracted)) {
    throw new Error("@tinycloud/web-sdk inlines more than one WASM binary: update extractInlinedSdkWasm (src/lib/sdkWasmAsset.ts)");
  }
  return { base64: literal[1], code: extracted };
}

/** Memoizes the wasm-bindgen initializer on first access by the SDK's ensureInitialized(). */
export function deferSdkWasmInitialization(code: string): string {
  const exported = /([\w$]+)\.initialized=([\w$]+)(?=})/.exec(code);
  if (exported) {
    const [, exportsObject, binding] = exported;
    const declaration = `,${binding}=async function(`;
    const start = code.lastIndexOf(declaration, exported.index);
    const panicHook = /}\(\{module_or_path:[^}]+}\)\.then\(function\(\)\{[\w$]+\.initPanicHook\(\)\}\)/g;
    if (start >= 0) {
      panicHook.lastIndex = start;
      const end = panicHook.exec(code);
      if (end && panicHook.lastIndex < exported.index) {
        const initializer = start + declaration.indexOf("=") + 1;
        return code.slice(0, initializer) + `()=>(${code.slice(initializer, panicHook.lastIndex)})` +
          code.slice(panicHook.lastIndex, exported.index) +
          `Object.defineProperty(${exportsObject},"initialized",{get:(start=>{let pending;return()=>pending??=start()})(${binding})})` +
          code.slice(exported.index + exported[0].length);
      }
    }
  }
  throw new Error("@tinycloud/web-sdk changed its WASM initializer: update deferSdkWasmInitialization (src/lib/sdkWasmAsset.ts)");
}
