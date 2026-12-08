---
"@tinychat/frontend": patch
---

Add an iPhone local transcription model picker (iOS 26+): Apple Speech (built in), Parakeet TDT 0.6B v3 on Core ML for iPhones with 6 GB or more, and Cohere Transcribe 2.0 Nano on MLX for iPhones with 8 GB or more, which transcribes while TinyCloud One is open and continues by itself when it is opened again. Models an iPhone cannot run are not listed; downloaded models are checked file by file before use and can be removed. Android's on-device transcription is unchanged.
