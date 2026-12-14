# Third-party notices

TinyCloud One desktop local transcription runs in-process via `tstt` and OS-native Apple Speech (macOS 26+). The full redistribution notice for downloaded model weights is hosted alongside the weights at [`MODELS-LICENSE.txt`](https://tinycloud-models.sam-335.workers.dev/MODELS-LICENSE.txt).

## Runtime engine

- [`spelabs-ai/tstt`](https://github.com/spelabs-ai/tstt) (`v0.3.0`, commit `0a789ffee9aad317c8d79699dfbfb73da0957d4d`), vendored under `third_party/tstt/` (`src/` and `LICENSE`, built by `desktop/tstt-engine/build.rs`): **MIT License**.

## Downloaded model weights

Model weights are not committed to this repository. TinyCloud One downloads pinned `.tstt` `q8` files verified by exact byte size and SHA-256 (`desktop/src-tauri/src/tstt_models.rs`):

- **Cohere Transcribe 2.0** (`cohere_2b.q8.tstt`) — converted from [`CohereLabs/cohere-transcribe-2.0`](https://huggingface.co/CohereLabs/cohere-transcribe-2.0) @ `e7a14c47621a0b2f905fe22e42f601ac0e218201` using `spelabs-ai/tstt` `tools/convert_cohere.py --quant q8 --rowsums`: **Apache License 2.0** (<https://www.apache.org/licenses/LICENSE-2.0>). Cohere does not endorse `tstt` or TinyCloud.
- **Cohere Transcribe 2.0 Nano** (`cohere_nano.q8.tstt`) — converted from [`CohereLabs/cohere-transcribe-2.0-nano`](https://huggingface.co/CohereLabs/cohere-transcribe-2.0-nano) @ `d99838e261282b5198596c33d7a106ca66230ff0` using `spelabs-ai/tstt` `tools/convert_cohere.py --quant q8 --rowsums`: **Apache License 2.0** (<https://www.apache.org/licenses/LICENSE-2.0>). Cohere does not endorse `tstt` or TinyCloud.
- **NVIDIA Parakeet TDT-CTC 110M** (`accurate.q8.tstt`) — converted from [`nvidia/parakeet-tdt_ctc-110m`](https://huggingface.co/nvidia/parakeet-tdt_ctc-110m) @ `431a349f3051ab85c22b9b7a2741b5fe77065665` using `spelabs-ai/tstt` `tools/convert.py` (layer norms folded into following linear layers; per-output-channel int8 quantization): **Creative Commons Attribution 4.0 International (CC-BY-4.0)** (<https://creativecommons.org/licenses/by/4.0/>). NVIDIA does not endorse `tstt` or TinyCloud.
