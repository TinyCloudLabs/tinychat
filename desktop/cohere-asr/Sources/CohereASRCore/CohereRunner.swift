//
//  CohereRunner.swift
//  CohereASRCore
//
//  One transcription: load the checkpoint, decode each channel of the
//  recording in turn, and build the `BatchResponse`. Progress goes to `emit`
//  as a fraction of all channels' windows.
//

import Foundation
import Metal
import MLX

public enum CohereRunner {

    /// Whether this Mac has a Metal device for MLX.
    public static var metalAvailable: Bool { MTLCreateSystemDefaultDevice() != nil }

    public static func run(
        _ options: TranscribeOptions, emit: @escaping (HelperMessage) -> Void
    ) throws -> BatchResponse {
        var progress = ProgressReporter(emit: emit)
        progress.report(0)
        let audio = try CohereAudioLoader(url: options.audio)
        guard metalAvailable else { throw HelperError.metalUnavailable() }

        let model: CohereTranscribeModel
        do {
            model = try CohereTranscribeModel(directory: options.modelDirectory)
        } catch {
            throw HelperError.modelLoadFailed("The Cohere model could not be loaded: \(error)")
        }

        var channels: [BatchChannel] = []
        for channel in 0..<audio.channelCount {
            let samples = try audio.samples(channel: channel)
            let windows: [CohereTranscribeModel.Window]
            if samples.isEmpty {
                windows = []
            } else {
                let base = Double(channel)
                let count = Double(audio.channelCount)
                do {
                    windows = try model.transcribe(
                        MLXArray(samples), language: options.language, wordTimestamps: options.wordTimestamps
                    ) { fraction in
                        progress.report((base + fraction) / count)
                    }
                } catch {
                    throw HelperError.transcriptionFailed("Cohere Transcribe could not decode channel \(channel): \(error)")
                }
            }
            let rate = Double(model.sampleRate)
            let decoded = windows.map {
                DecodedWindow(
                    text: $0.text, start: Double($0.range.lowerBound) / rate, end: Double($0.range.upperBound) / rate,
                    words: $0.words)
            }
            channels.append(BatchChannel(alternatives: [ChannelTranscript.alternative(decoded)]))
            progress.report(Double(channel + 1) / Double(audio.channelCount))
        }
        return BatchResponse(
            metadata: BatchMetadata(
                duration: audio.duration, channels: audio.channelCount, modelInfo: ModelInfo(name: options.modelID)),
            results: BatchResults(channels: channels))
    }
}

/// Progress lines only when the fraction grows by at least half a percent
/// (and always at 0 and 1), so a long recording does not flood the pipe.
struct ProgressReporter {
    let emit: (HelperMessage) -> Void
    private var last: Double = -1

    init(emit: @escaping (HelperMessage) -> Void) {
        self.emit = emit
    }

    mutating func report(_ fraction: Double) {
        let value = HelperMessage.clampedFraction(fraction)
        guard value > last, value - last >= 0.005 || value == 0 || value == 1 else { return }
        last = value
        emit(.progress(value))
    }
}
