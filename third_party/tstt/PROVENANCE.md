# Upstream Provenance & Attribution

## spelabs-ai/tstt (MIT License)

- **Repository:** https://github.com/spelabs-ai/tstt
- **Tag / Commit:** `v0.3.0` (`0a789ffee9aad317c8d79699dfbfb73da0957d4d`)
- **License:** MIT (`LICENSE` in this directory)
- **Vendored files:**
  - `src/{tstt.h,internal.h,simd.h,cohere.inc,frontend.c,model.c,wav.c,dispatch.c,threads.c,kernels.c,kernels_arm64_sdot.c,kernels_arm64_fp16.c,kernels_x86_vnni.c}`
  - `cli/{segmenter.h,segmenter.c}`
  - `wasm/build.sh`
- **Prebuilt WebAssembly binaries (copied byte-for-byte from upstream tag `v0.3.0`, commit `0a789ffee9aad317c8d79699dfbfb73da0957d4d`, mode `0644`):**
  - `frontend/public/wasm/tstt-lib-cohere-simd128.wasm` ← `https://github.com/spelabs-ai/tstt/blob/0a789ffee9aad317c8d79699dfbfb73da0957d4d/web/wasm/tstt-lib-cohere-simd128.wasm` (`193,121` bytes, SHA-256 `110466e4a4a48a40f12d68f28ff26c2cf1752157c294657db14e02da84ba1d9c`)
  - `frontend/public/wasm/tstt-lib-cohere-relaxed.wasm` ← `https://github.com/spelabs-ai/tstt/blob/0a789ffee9aad317c8d79699dfbfb73da0957d4d/web/wasm/tstt-lib-cohere-relaxed.wasm` (`193,372` bytes, SHA-256 `d088fda9f805ba0b0585d7a77408f2af75859199c22b56b22ee78cecc25f3dc7`)

### Local modifications

1. **`src/threads.c`:** Included `<TargetConditionals.h>` on Apple platforms and set `QOS_CLASS_UTILITY` when `TARGET_OS_IPHONE` is enabled, keeping `QOS_CLASS_USER_INTERACTIVE` on macOS.
2. **iOS SwiftPM `CTstt` target (`mobile/ios/Packages/ExoStt/Sources/CTstt/`):** Uses the vendored C99 sources above with `CTstt/kernels.c` exposing the single `tstt_kernels_default` table wired to `tstt_gemm_q8_sdot` when `__ARM_FEATURE_DOTPROD` is enabled so `Package.swift` stays free of `.unsafeFlags`.

## CohereLabs/cohere-transcribe-2.0-nano (Apache License 2.0)

- **Source checkpoint:** `CohereLabs/cohere-transcribe-2.0-nano`, revision `d99838e261282b5198596c33d7a106ca66230ff0` (https://huggingface.co/CohereLabs/cohere-transcribe-2.0-nano)
- **License:** Apache License 2.0 (https://www.apache.org/licenses/LICENSE-2.0)
- **Converted runtime artifacts (hosted on TinyCloud R2, downloaded at runtime and excluded from git):**
  - `cohere_nano.q8.tstt` (Desktop / iOS): `445,565,308` bytes, SHA-256 `f0a4de440b240bf4703122749826814f3f21194d1568dac0f14887fcc48762fe`
  - `cohere_nano.q4.tstt` + chunks `part0`..`part10` (Web): `257,251,836` bytes total, SHA-256 `6aa6585dd473c971d7029cbce13bf3293f885aee09c13f0fe8aa21b6093809ca`
