# `exo-cohere-asr` provenance

| Path | Source | Changes |
| --- | --- | --- |
| `Sources/CohereASRCore/Cohere/*.swift` | `arraypress/swift-speech-transcriber` @ `0a0dcd5cc9b517e02948aae01ed23c43fb11c633`, `Sources/MLXTranscriber/Cohere/` | `CohereFrontend.swift` uses `Float` `linspace` calls compatible with `mlx-swift` `0.31.4`; `CohereModel.swift` extracts `CohereConvolution` pointwise module weight keys into constants |
| `LICENSE` | same commit, `LICENSE` | none |

Everything else in this directory (`Package.swift`, the audio loader, the JSONL
protocol, the CLI and `build-helper.sh`) is TinyCloud's. The upstream
`CohereSession.swift` (model cache and `CohereSegments` sentence segments for its
`SpeechTranscriber` types) is not used: the app builds its turns from each
channel's timed words (`frontend/src/lib/localTranscriptTurns.ts`), so the helper
returns words, not sentences.

To refresh the port, fetch the same paths at a new commit with
`gh api -H "Accept: application/vnd.github.raw" "repos/arraypress/swift-speech-transcriber/contents/<path>?ref=<commit>"`,
update the commit above and in `THIRD_PARTY_NOTICES.md`, and rebuild with
`./build-helper.sh`.
