#if os(iOS)
import Foundation
#if !targetEnvironment(simulator)
import MLX
#endif

enum CohereSessionError: Error, CustomStringConvertible {
    case simulator

    var description: String { "Cohere Transcribe runs on an iPhone's GPU, which the simulator does not have" }
}

/// Cohere Transcribe 2.0 Nano (8-bit MLX) on the GPU. GPU work runs only while the app is open
/// (`ForegroundMetalGate`): each 35 s window asks the gate first and stops between tokens once the app
/// resigns active, and the queue then pauses the note (`TranscriptionQueueError.backgroundPaused`) until the
/// app is open again. MLX's buffer cache is cleared after every note and every pause.
final class CohereMlxSession: TranscriptionSession {
    static let windowSamples = 35 * 16_000
    static let searchSamples = 5 * 16_000

    let foregroundOnly = true
    var runPatch: [String: Any] { ["engine": "cohere", "pack": OnDeviceModelCatalog.cohereNanoId] }

    #if targetEnvironment(simulator)
    static func load(directory: URL, gate: ForegroundMetalGate, audioURL: @escaping (String) -> URL) throws -> CohereMlxSession {
        throw CohereSessionError.simulator
    }

    static func releaseMemory() {}

    func transcribe(id: String, checkCapturing: @escaping () throws -> Void,
                    onProgress: @escaping (Int, Int) -> Void, onSegment: @escaping (Int) -> Void) throws -> [String: Any] {
        throw CohereSessionError.simulator
    }
    #else
    private let model: CohereTranscribeModel
    private let gate: ForegroundMetalGate
    private let audioURL: (String) -> URL

    private init(model: CohereTranscribeModel, gate: ForegroundMetalGate, audioURL: @escaping (String) -> URL) {
        self.model = model
        self.gate = gate
        self.audioURL = audioURL
    }

    /// Loads the verified checkpoint. Loading puts the weights on the GPU, so it too waits for the app to be open.
    static func load(directory: URL, gate: ForegroundMetalGate, audioURL: @escaping (String) -> URL) throws -> CohereMlxSession {
        guard gate.beginWindow() else { throw TranscriptionQueueError.backgroundPaused }
        defer { gate.endWindow() }
        let model = try CohereTranscribeModel(directory: directory)
        return CohereMlxSession(model: model, gate: gate, audioURL: audioURL)
    }

    static func releaseMemory() {
        Memory.clearCache()
    }

    func transcribe(id: String, checkCapturing: @escaping () throws -> Void,
                    onProgress: @escaping (Int, Int) -> Void, onSegment: @escaping (Int) -> Void) throws -> [String: Any] {
        defer { Self.releaseMemory() }
        let phrases = try WindowedTranscription.run(
            url: audioURL(id), windowSamples: Self.windowSamples, searchSamples: Self.searchSamples,
            checkpoint: checkCapturing,
            decode: { window in
                guard gate.beginWindow() else { throw TranscriptionQueueError.backgroundPaused }
                defer { gate.endWindow() }
                do {
                    return try model.decodeWindow(window.samples, shouldContinue: { gate.isForeground })
                } catch is CohereWindowStopped {
                    throw TranscriptionQueueError.backgroundPaused
                }
            },
            onProgress: onProgress, onSegment: onSegment)
        return WindowedTranscription.transcript(id: id, engine: OnDeviceModelCatalog.cohereNanoId,
                                                model: OnDeviceModelCatalog.cohereNanoId, phrases: phrases)
    }
    #endif
}
#endif
