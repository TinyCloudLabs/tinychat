# Third-party notices

`exo-cohere-asr` runs Cohere Transcribe 2.0 on this Mac with MLX. It is built
from the sources below.

## Cohere Transcribe 2.0 port (`Sources/CohereASRCore/Cohere/`)

The six files in `Sources/CohereASRCore/Cohere/` (`CohereConfig.swift`,
`CohereTokenizer.swift`, `CohereFrontend.swift`, `CohereModel.swift`,
`CohereTranscribeModel.swift`, `CohereAlignment.swift`) are copied unchanged from
[arraypress/swift-speech-transcriber](https://github.com/arraypress/swift-speech-transcriber)
at commit `0a0dcd5cc9b517e02948aae01ed23c43fb11c633`
(`Sources/MLXTranscriber/Cohere/`). That project is Copyright (c) 2026 David Sherlock (ArrayPress), released under
the MIT License in [`LICENSE`](LICENSE).

Its notices for the port, reproduced from the upstream `THIRD_PARTY_NOTICES.md`:

The Swift code is a port of the `cohere_asr_v2` model and the Cohere audio
frontend from [mlx-audio](https://github.com/Blaizzy/mlx-audio) 0.6.10
(`mlx_audio/stt/models/cohere_asr_v2/`, including its `alignment.py` word timing,
`mlx_audio/stt/models/cohere_asr/audio.py`, `mlx_audio/dsp.py`). The
`cohere_asr_v2` module is Copyright © 2026 Neywa Labs Inc.; mlx-audio as a whole
is released under the MIT License below.

That Python module is itself adapted from the Cohere ASR v2 implementation in
[Hugging Face Transformers](https://github.com/huggingface/transformers/tree/main/src/transformers/models/cohere_asr_v2),
licensed under the Apache License, Version 2.0
(<https://www.apache.org/licenses/LICENSE-2.0>).

### mlx-audio — MIT License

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

## Swift package dependencies

- [mlx-swift](https://github.com/ml-explore/mlx-swift) `0.31.4` (with
  [MLX](https://github.com/ml-explore/mlx)): MIT License, Copyright (c) 2023
  ml-explore. Its compiled Metal shaders ship as `mlx-swift_Cmlx.bundle`.
- [swift-transformers](https://github.com/huggingface/swift-transformers)
  `1.4.0` (`Hub`, `Tokenizers`): Apache License, Version 2.0. Only the local
  tokenizer constructor `AutoTokenizer.from(tokenizerConfig:tokenizerData:)` is
  called, on the model folder's own `tokenizer.json` and `tokenizer_config.json`.

## Model weights

The weights are not part of this package. TinyCloud One downloads them from
Hugging Face at pinned revisions and checks every file's size and SHA-256:

- `mlx-community/cohere-transcribe-2.0-nano-8bit` @ `a672c2ff33b580749bd81473b4526a1a0b021e9f`
- `mlx-community/cohere-transcribe-2.0-6bit` @ `5084d9c8cb806833dbd92568fb333dfb12a4c49a`

Both are MLX conversions of `CohereLabs/cohere-transcribe-2.0` and its nano
variant, licensed by Cohere under the Apache License, Version 2.0.
