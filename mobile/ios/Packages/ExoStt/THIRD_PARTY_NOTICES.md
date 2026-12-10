# Third-party notices

ExoStt includes or depends on the following third-party software and models.

## swift-speech-transcriber — MIT License

The Swift files in `Sources/ExoStt/Cohere/` (except `CohereWindowDecode.swift`) are copied unchanged (apart from a two-line origin header) from
[arraypress/swift-speech-transcriber](https://github.com/arraypress/swift-speech-transcriber) at commit
`0a0dcd5cc9b517e02948aae01ed23c43fb11c633` (`Sources/MLXTranscriber/Cohere/`).

```
MIT License

Copyright (c) 2026 David Sherlock (ArrayPress)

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

## mlx-audio — MIT License

The Cohere Transcribe 2.0 Swift port above is a port of the `cohere_asr_v2` model and the Cohere audio frontend
from [mlx-audio](https://github.com/Blaizzy/mlx-audio) 0.6.10 (`mlx_audio/stt/models/cohere_asr_v2/`,
`mlx_audio/stt/models/cohere_asr/audio.py`, `mlx_audio/dsp.py`). The `cohere_asr_v2` module is
Copyright © 2026 Neywa Labs Inc.; mlx-audio as a whole is released under the MIT License:

```
MIT License

Copyright (c) 2024 Prince Canuma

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

## Hugging Face Transformers — Apache License 2.0

The mlx-audio `cohere_asr_v2` module is adapted from the Cohere ASR v2 implementation in
[Hugging Face Transformers](https://github.com/huggingface/transformers/tree/main/src/transformers/models/cohere_asr_v2),
licensed under the Apache License, Version 2.0 (<https://www.apache.org/licenses/LICENSE-2.0>).

## Cohere Transcribe 2.0 Nano — Apache License 2.0

The model weights `mlx-community/cohere-transcribe-2.0-nano-8bit` (revision
`a672c2ff33b580749bd81473b4526a1a0b021e9f`), converted from
[CohereLabs/cohere-transcribe-2.0-nano](https://huggingface.co/CohereLabs/cohere-transcribe-2.0-nano), are not
included in this package or the app; they are downloaded from Hugging Face on the user's request and are licensed
by Cohere under the Apache License, Version 2.0 (<https://www.apache.org/licenses/LICENSE-2.0>).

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

## swift-transformers — Apache License 2.0

[swift-transformers](https://github.com/huggingface/swift-transformers) 1.4.0 (`Hub`, `Tokenizers`), Copyright
Hugging Face, licensed under the Apache License, Version 2.0 (<https://www.apache.org/licenses/LICENSE-2.0>).

## mlx-swift — MIT License

[mlx-swift](https://github.com/ml-explore/mlx-swift) 0.31.4 (`MLX`, `MLXNN`):

```
MIT License

Copyright (c) 2023 ml-explore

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
