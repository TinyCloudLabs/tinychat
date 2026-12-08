#if os(iOS)
import CoreML
import FluidAudio
import Foundation

/// Parakeet TDT 0.6B v3 on Core ML (CPU and Neural Engine, which may run in the background), loaded only from
/// its verified folder: nothing is fetched over the network here. A note is decoded in windows of at most 15 s
/// (one encoder pass each, cut in a pause), each with a fresh decoder state.
final class ParakeetCoreMLSession: TranscriptionSession {
    static let windowSamples = 240_000 // ASRConstants.maxModelSamples: 15 s at 16 kHz
    static let searchSamples = 48_000 // the last 3 s
    /// Shorter windows (the end of a note) are padded with silence to one second.
    static let minimumSamples = 16_000

    private let manager: AsrManager
    private let audioURL: (String) -> URL

    private init(manager: AsrManager, audioURL: @escaping (String) -> URL) {
        self.manager = manager
        self.audioURL = audioURL
    }

    static func load(directory: URL, audioURL: @escaping (String) -> URL) throws -> ParakeetCoreMLSession {
        let configuration = MLModelConfiguration()
        configuration.computeUnits = .cpuAndNeuralEngine
        let models = try AsrModels.loadLocal(from: directory, version: .v3, configuration: configuration,
                                             encoderPrecision: .int8V2)
        return ParakeetCoreMLSession(manager: AsrManager(config: .default, models: models), audioURL: audioURL)
    }

    var runPatch: [String: Any] { ["engine": "parakeet", "pack": OnDeviceModelCatalog.parakeetId] }

    func transcribe(id: String, checkCapturing: @escaping () throws -> Void,
                    onProgress: @escaping (Int, Int) -> Void, onSegment: @escaping (Int) -> Void) throws -> [String: Any] {
        let phrases = try WindowedTranscription.run(
            url: audioURL(id), windowSamples: Self.windowSamples, searchSamples: Self.searchSamples,
            checkpoint: checkCapturing, decode: { window in try decode(window.samples) },
            onProgress: onProgress, onSegment: onSegment)
        return WindowedTranscription.transcript(id: id, engine: "parakeet-tdt-0.6b-v3",
                                                model: OnDeviceModelCatalog.parakeetId, phrases: phrases)
    }

    private func decode(_ samples: [Float]) throws -> String {
        var padded = samples
        if padded.count < Self.minimumSamples {
            padded += [Float](repeating: 0, count: Self.minimumSamples - padded.count)
        }
        let input = padded
        let result = BlockingResult<String>()
        Task.detached(priority: .utility) { [manager] in
            do {
                var state = TdtDecoderState.make(decoderLayers: AsrModelVersion.v3.decoderLayers)
                let decoded = try await manager.transcribe(input, decoderState: &state)
                result.finish(.success(decoded.text))
            } catch {
                result.finish(.failure(error))
            }
        }
        return try result.wait()
    }
}
#endif
