//
//  CohereWindowDecode.swift
//  ExoStt
//
//  One window of `CohereTranscribeModel.transcribe` (greedy, no word timing), so the caller can stop between
//  windows, and between tokens when `shouldContinue` says the app left the foreground.
//

#if !targetEnvironment(simulator)
import Foundation
import MLX

/// Thrown when `shouldContinue` stopped a window before it finished.
struct CohereWindowStopped: Error {}

extension CohereTranscribeModel {
    /// Greedy text for one window of 16 kHz mono audio, at most 35 s. `shouldContinue` is asked before the
    /// encoder runs and before every token; when it answers false the window stops (`CohereWindowStopped`).
    func decodeWindow(
        _ samples: [Float], language: String = "auto", maxTokens: Int = 8_192, shouldContinue: () -> Bool
    ) throws -> String {
        guard !samples.isEmpty else { return "" }
        guard language == "auto" || Self.languages.contains(language) else {
            throw Failure.unsupportedLanguage(language)
        }
        let prompt = try tokenizer.prompt(startToken: config.decoderStartTokenID, language: language, mode: Mode.verbatim.rawValue)
        let budget = max(0, min(maxTokens, (config.decoder.maxPositionEmbeddings ?? 4_096) - prompt.count))
        let dtype = network.encoder.subsampler.convIn.weight.dtype
        let (rawFeatures, length) = frontend(MLXArray(samples))
        let features = rawFeatures.asType(dtype)
        guard shouldContinue() else { throw CohereWindowStopped() }
        let (encoded, valid, _) = network.encoder(features, length: length, capture: [])
        let memory = network.decoder.proj(encoded)
        let cache = network.decoder.layers.map { _ in CohereLayerCache() }
        var ids = MLXArray(prompt.map(Int32.init)).expandedDimensions(axis: 0)
        var tokens: [Int] = []
        for _ in 0..<budget {
            guard shouldContinue() else { throw CohereWindowStopped() }
            let logits = network.logits(ids, memory: memory, valid: valid, cache: cache)
            let next = argMax(logits[0..., -1, 0...], axis: -1)
            let token = next.item(Int.self)
            if token == config.eosTokenID { break }
            tokens.append(token)
            ids = next.expandedDimensions(axis: 1)
        }
        return tokenizer.decode(tokens)
    }
}
#endif
