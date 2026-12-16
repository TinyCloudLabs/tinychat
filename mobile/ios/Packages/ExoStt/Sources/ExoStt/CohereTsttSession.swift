import CTstt
import Foundation

enum CohereTsttSessionError: Error, Equatable, CustomStringConvertible {
    case loadFailed(String)
    case unsupportedLanguage(String)
    case transcribeFailed

    var description: String {
        switch self {
        case .loadFailed(let path):
            return "Could not load Cohere Transcribe model from \(path)"
        case .unsupportedLanguage(let code):
            return "Unsupported language for Cohere Transcribe: \(code)"
        case .transcribeFailed:
            return "Cohere Transcribe could not decode an audio window"
        }
    }
}

/// Cohere Transcribe 2.0 Nano (`cohere_nano.q8.tstt`) running in-process via the `CTstt` C99
/// ARM64/CPU engine. Uses file-backed mmap weights with zero Metal GPU calls, so it runs on 4–8+ GB
/// iPhones and continues running while the app is locked or in the background.
final class CohereTsttSession: TranscriptionSession {
    static let modelFileName = "cohere_nano.q8.tstt"
    static let windowSamples = 20 * 16_000
    static let searchSamples = 3 * 16_000
    private static let silenceMeanSquareThreshold: Float = 3.1622776e-7 // -65 dBFS

    let foregroundOnly = false
    var runPatch: [String: Any] { ["engine": "cohere", "pack": OnDeviceModelCatalog.cohereNanoId] }

    private let model: OpaquePointer
    private let audioURL: (String) -> URL

    private init(model: OpaquePointer, audioURL: @escaping (String) -> URL) {
        self.model = model
        self.audioURL = audioURL
    }

    deinit {
        tstt_free(model)
    }

    static func load(directory: URL, audioURL: @escaping (String) -> URL) throws -> CohereTsttSession {
        let modelURL = directory.appendingPathComponent(modelFileName, isDirectory: false)
        guard let loaded = modelURL.path.withCString({ tstt_load($0) }) else {
            throw CohereTsttSessionError.loadFailed(modelURL.lastPathComponent)
        }
        tstt_set_threads(loaded, 2)
        let rc = "en".withCString { tstt_set_language(loaded, $0) }
        guard rc == 0 else {
            tstt_free(loaded)
            throw CohereTsttSessionError.unsupportedLanguage("en")
        }
        return CohereTsttSession(model: loaded, audioURL: audioURL)
    }

    func transcribe(id: String, checkCapturing: @escaping () throws -> Void,
                    onProgress: @escaping (Int, Int) -> Void, onSegment: @escaping (Int) -> Void) throws -> [String: Any] {
        let phrases = try WindowedTranscription.run(
            url: audioURL(id), windowSamples: Self.windowSamples, searchSamples: Self.searchSamples,
            checkpoint: checkCapturing,
            decode: { [self] window in try decodeWindow(window.samples) },
            onProgress: onProgress, onSegment: onSegment)
        return WindowedTranscription.transcript(id: id, engine: OnDeviceModelCatalog.cohereNanoId,
                                                model: OnDeviceModelCatalog.cohereNanoId, phrases: phrases)
    }

    func decodeWindow(_ rawSamples: [Float]) throws -> String {
        guard !rawSamples.isEmpty else { return "" }
        let samples = rawSamples.contains { !$0.isFinite }
            ? rawSamples.map { $0.isFinite ? min(max($0, -1), 1) : 0 }
            : rawSamples
        if Self.isSilent(samples) { return "" }

        var cap = 16_384
        let maxCap = 262_144
        while true {
            var buffer = [CChar](repeating: 0, count: cap)
            let written: Int32 = samples.withUnsafeBufferPointer { audioBuf in
                guard let audioPtr = audioBuf.baseAddress else { return 0 }
                return buffer.withUnsafeMutableBufferPointer { outBuf in
                    tstt_transcribe(model, audioPtr, Int32(audioBuf.count), outBuf.baseAddress, outBuf.count)
                }
            }
            if written < 0 {
                throw CohereTsttSessionError.transcribeFailed
            }
            let byteCount = Int(written)
            if byteCount + 1 >= cap && cap < maxCap {
                cap *= 2
                continue
            }
            let validCount = min(byteCount, cap - 1)
            return String(decoding: buffer.prefix(validCount).map { UInt8(bitPattern: $0) }, as: UTF8.self)
        }
    }

    private static func isSilent(_ samples: [Float]) -> Bool {
        var sumSq: Float = 0
        for sample in samples {
            sumSq += sample * sample
        }
        return (sumSq / Float(samples.count)) <= silenceMeanSquareThreshold
    }
}
