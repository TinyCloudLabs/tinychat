# Third-party notices

ExoStt includes or depends on the following third-party software and models.

## tstt — MIT License

The C99 speech-to-text inference files in `Sources/CTstt/` (`tstt.h`, `internal.h`, `simd.h`,
`cohere.inc`, `frontend.c`, `model.c`, `wav.c`, `dispatch.c`, `threads.c`, `kernels.c`,
`kernels_arm64_sdot.c`) are adapted from [spelabs-ai/tstt](https://github.com/spelabs-ai/tstt)
`v0.3.0` (commit `0a789ffee9aad317c8d79699dfbfb73da0957d4d`), with a QoS adjustment for iOS background
efficiency and single-table ARM64 `sdot` selection in `CTstt/kernels.c`.

```
MIT License

Copyright (c) 2026 SPE Labs

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Cohere Transcribe 2.0 Nano — Apache License 2.0

The model weights `cohere_nano.q8.tstt` (converted with `spelabs-ai/tstt` `tools/convert_cohere.py`
from [CohereLabs/cohere-transcribe-2.0-nano](https://huggingface.co/CohereLabs/cohere-transcribe-2.0-nano),
revision `d99838e261282b5198596c33d7a106ca66230ff0`) are not included in this package or the app; they
are downloaded on the user's request from TinyCloud's model host and are licensed by Cohere under the
Apache License, Version 2.0 (<https://www.apache.org/licenses/LICENSE-2.0>).

## Parakeet TDT 0.6B v3 (Core ML) — CC BY 4.0

The model files `FluidInference/parakeet-tdt-0.6b-v3-coreml` (revision
`7dd20fe6b1797d35f5e3307e8b1732d9a178edfe`, <https://huggingface.co/FluidInference/parakeet-tdt-0.6b-v3-coreml>)
are a Core ML conversion by FluidInference of NVIDIA's
[parakeet-tdt-0.6b-v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3), licensed under the Creative Commons
Attribution 4.0 International License (<https://creativecommons.org/licenses/by/4.0/>). They are not included in
this package or the app; they are downloaded from Hugging Face on the user's request and used unmodified.

## FluidAudio — Apache License 2.0

[FluidAudio](https://github.com/FluidInference/FluidAudio) 0.18.6 (Core ML speech recognition), Copyright
FluidInference, licensed under the Apache License, Version 2.0 (<https://www.apache.org/licenses/LICENSE-2.0>).
It is used with its optional traits off (no NeMo text processing, text-to-speech or diarization).
