import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { deferSdkWasmInitialization, extractInlinedSdkWasm, extractInlinedWorkerWasm } from "./sdkWasmAsset";

const URL_EXPRESSION = 'new URL("sdk.wasm",import.meta.url)';
const urlFor = () => URL_EXPRESSION;
const decoder = 'function(A,e,t,I){var C=globalThis.atob(t);return r(C,I,!1)}';

describe("extractInlinedSdkWasm", () => {
  test("replaces the decode IIFE with the URL and returns the bytes", () => {
    const code = `X({module_or_path:${decoder}(0,0,"AGFzbQEAAAA=",void 0)}).then(f)`;
    expect(extractInlinedSdkWasm(code, urlFor)).toEqual({
      base64: "AGFzbQEAAAA=",
      code: `X({module_or_path:${URL_EXPRESSION}}).then(f)`,
    });
  });

  test("leaves code without inlined WASM alone", () => {
    expect(extractInlinedSdkWasm('X({module_or_path:new URL("a.wasm",import.meta.url)})', urlFor)).toBeNull();
  });

  test("fails the build on an inlined WASM it can't take out", () => {
    expect(() => extractInlinedSdkWasm('const wasm="AGFzbQEAAAA=";', urlFor)).toThrow(/unrecognised form/);
    expect(() => extractInlinedSdkWasm(`X({module_or_path:${decoder}(0,0,"AGFzbQEAAAA=",imports)})`, urlFor))
      .toThrow(/unrecognised form/);
    expect(() => extractInlinedSdkWasm(`X({module_or_path:${decoder}(0,0,"AGFzbQEAAAA=",void 0)});Y("AGFzbQEAAAA=")`, urlFor))
      .toThrow(/more than one WASM binary/);
  });

  test("takes the WASM out of the installed @tinycloud/web-sdk bundle", () => {
    const require = createRequire(import.meta.url);
    const bundle = path.join(path.dirname(require.resolve("@tinycloud/web-sdk/package.json")), "dist/index.mjs");
    const result = extractInlinedSdkWasm(readFileSync(bundle, "utf8"), urlFor)!;
    expect(result).not.toBeNull();
    const bytes = Buffer.from(result.base64, "base64");
    expect(WebAssembly.validate(bytes)).toBe(true);
    expect(result.code).toContain(`module_or_path:${URL_EXPRESSION}}`);
    expect(result.code).not.toContain("AGFzbQ");
    expect(deferSdkWasmInitialization(result.code)).toContain('"initialized",{get:');
  });
});

describe("extractInlinedWorkerWasm", () => {
  const loader = 'function wasm(imports) {\n  return _loadWasmModule(0, null, "AGFzbQEAAAA=", imports);\n}';

  test("drops the inline loader and hands wasm-bindgen the URL", () => {
    expect(extractInlinedWorkerWasm(`${loader}init({ module_or_path: wasm() });`, urlFor)).toEqual({
      base64: "AGFzbQEAAAA=",
      code: `init({ module_or_path: ${URL_EXPRESSION} });`,
    });
    expect(extractInlinedWorkerWasm("init({ module_or_path: url });", urlFor)).toBeNull();
  });

  test("fails the build on an inlined WASM it can't take out", () => {
    expect(() => extractInlinedWorkerWasm('const wasm="AGFzbQEAAAA=";', urlFor)).toThrow(/unrecognised form/);
    expect(() => extractInlinedWorkerWasm(`${loader}init({ module_or_path: wasm() });wasm();`, urlFor)).toThrow(/unrecognised form/);
    expect(() => extractInlinedWorkerWasm(`${loader}init({ module_or_path: wasm() });Y("AGFzbQEAAAA=")`, urlFor))
      .toThrow(/more than one WASM binary/);
  });

  test("takes the SDK's WASM out of the installed @tinycloud/replica kv-storage worker", () => {
    const require = createRequire(import.meta.url);
    const dist = path.join(path.dirname(require.resolve("@tinycloud/replica/package.json")), "dist");
    const result = extractInlinedWorkerWasm(readFileSync(path.join(dist, "kv-storage.worker.js"), "utf8"), urlFor)!;
    expect(result.code).toContain(`module_or_path: ${URL_EXPRESSION}`);
    expect(result.code).not.toContain("AGFzbQ");
    const sdk = path.join(path.dirname(require.resolve("@tinycloud/web-sdk/package.json")), "dist/index.mjs");
    const sdkBase64 = extractInlinedSdkWasm(readFileSync(sdk, "utf8"), urlFor)!.base64;
    // The worker and the SDK each ship their own build of the same bindings: one asset when the bytes match, two
    // otherwise. Either way the worker's module must expose the interface the SDK's glue expects.
    const shape = (base64: string) => {
      const module = new WebAssembly.Module(Buffer.from(base64, "base64"));
      return { imports: WebAssembly.Module.imports(module), exports: WebAssembly.Module.exports(module) };
    };
    expect(shape(result.base64)).toEqual(shape(sdkBase64));
  });
});

test("WASM starts on first use and concurrent SDK consumers share initialization", async () => {
  const code = `function bind(e) {
    var S={initPanicHook:ready},J=async function(A){load(A.module_or_path)}({module_or_path:"sdk.wasm"}).then(function(){S.initPanicHook()});
    e.initialized=J}; bind(exports)`;
  const exports: { initialized?: Promise<void> } = {};
  const calls: string[] = [];
  new Function("exports", "load", "ready", deferSdkWasmInitialization(code))(
    exports, (url: string) => calls.push(url), () => calls.push("ready"),
  );
  expect(calls).toEqual([]);
  const first = exports.initialized;
  expect(exports.initialized).toBe(first);
  await first;
  expect(calls).toEqual(["sdk.wasm", "ready"]);
});
