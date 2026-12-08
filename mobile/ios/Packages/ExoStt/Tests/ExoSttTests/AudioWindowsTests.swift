import AVFoundation
import XCTest
@testable import ExoStt

final class AudioWindowsTests: XCTestCase {
    private let rate = 16_000

    /// `seconds` of steady tone with silence over `gap` (in seconds).
    private func samples(seconds: Double, rate: Int, gap: ClosedRange<Double>) -> [Float] {
        (0..<Int(seconds * Double(rate))).map { index in
            let time = Double(index) / Double(rate)
            return gap.contains(time) ? 0 : Float(0.5 * sin(2 * Double.pi * 440 * time))
        }
    }

    func testAWindowIsCutAtTheQuietestStretchBeforeTheLimit() {
        let audio = samples(seconds: 40, rate: rate, gap: 32.0...32.4)
        let cut = AudioWindowSplitter.cut(audio[...], limit: 35 * rate, search: 5 * rate, isFinal: true)
        XCTAssertEqual(cut, 32 * rate)
    }

    func testAShortFinalStretchIsOneWindow() {
        let audio = [Float](repeating: 0.1, count: 3 * rate)
        XCTAssertEqual(AudioWindowSplitter.cut(audio[...], limit: 15 * rate, search: 3 * rate, isFinal: true), 3 * rate)
    }

    func testWindowsCoverTheWholeRecordingInOrderAndStayUnderTheLimit() {
        let audio = samples(seconds: 100, rate: rate, gap: 50.0...50.2)
        let ranges = AudioWindowSplitter.windows(audio, limit: 15 * rate, search: 3 * rate)
        XCTAssertEqual(ranges.first?.lowerBound, 0)
        XCTAssertEqual(ranges.last?.upperBound, audio.count)
        for (earlier, later) in zip(ranges, ranges.dropFirst()) { XCTAssertEqual(earlier.upperBound, later.lowerBound) }
        XCTAssertTrue(ranges.allSatisfy { !$0.isEmpty && $0.count <= 15 * rate })
    }

    private func writeNote(seconds: Double, rate: Double, gap: ClosedRange<Double>) throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("note-\(UUID().uuidString).caf")
        let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: rate, channels: 1, interleaved: false)!
        let file = try AVAudioFile(forWriting: url, settings: format.settings, commonFormat: .pcmFormatFloat32, interleaved: false)
        let all = samples(seconds: seconds, rate: Int(rate), gap: gap)
        var offset = 0
        while offset < all.count {
            let count = min(Int(rate), all.count - offset)
            let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count))!
            buffer.frameLength = AVAudioFrameCount(count)
            for index in 0..<count { buffer.floatChannelData![0][index] = all[offset + index] }
            try file.write(from: buffer)
            offset += count
        }
        return url
    }

    func testANoteIsReadAsSixteenKilohertzWindowsCutInItsPauses() throws {
        let url = try writeNote(seconds: 40, rate: 48_000, gap: 31.9...32.6)
        defer { try? FileManager.default.removeItem(at: url) }
        let windows = try StreamingAudioWindows(url: url, windowSamples: 35 * rate, searchSamples: 5 * rate)
        XCTAssertEqual(windows.durationSeconds ?? 0, 40, accuracy: 0.01)
        var read: [AudioWindow] = []
        while let window = try windows.next() { read.append(window) }
        XCTAssertEqual(read.count, 2)
        XCTAssertEqual(read[0].start, 0)
        XCTAssertEqual(read[1].start, read[0].end)
        XCTAssertGreaterThanOrEqual(read[0].end, 31 * rate)
        XCTAssertLessThanOrEqual(read[0].end, 33 * rate)
        XCTAssertEqual(Double(read[1].end), 40.0 * Double(rate), accuracy: Double(rate) / 10)
    }

    // MARK: transcripts are whole milliseconds

    private func assertWholeNumbers(_ value: Any, path: String = "transcript") {
        switch value {
        case let dictionary as [String: Any]:
            for (key, inner) in dictionary { assertWholeNumbers(inner, path: "\(path).\(key)") }
        case let array as [Any]:
            for (index, inner) in array.enumerated() { assertWholeNumbers(inner, path: "\(path)[\(index)]") }
        case is Double, is Float, is CGFloat:
            XCTFail("\(path) is fractional: \(value)")
        default:
            break
        }
    }

    func testADownloadedModelTranscriptHasOnlyWholeMillisecondTimes() throws {
        let url = try writeNote(seconds: 40, rate: 16_000, gap: 31.9...32.6)
        defer { try? FileManager.default.removeItem(at: url) }
        var progress: [Int] = []
        var segments: [Int] = []
        var decoded = 0
        let phrases = try WindowedTranscription.run(
            url: url, windowSamples: 15 * rate, searchSamples: 3 * rate, checkpoint: {},
            decode: { window in
                decoded += 1
                return window.start == 0 ? "  Hello there. " : "And again"
            },
            onProgress: { percent, _ in progress.append(percent) }, onSegment: { segments.append($0) })
        XCTAssertGreaterThanOrEqual(decoded, 3)
        XCTAssertEqual(segments, Array(1...decoded))
        XCTAssertEqual(progress, progress.sorted())
        XCTAssertLessThanOrEqual(progress.last ?? 100, 99)

        let transcript = WindowedTranscription.transcript(id: "n1", engine: "cohere-transcribe-2.0-nano",
                                                          model: "cohere-transcribe-2.0-nano", phrases: phrases)
        assertWholeNumbers(transcript)
        let first = (transcript["segments"] as? [[String: Any]])?.first
        XCTAssertEqual(first?["text"] as? String, "Hello there.")
        XCTAssertEqual(first?["start"] as? Int, 0)
        XCTAssertTrue(first?["end"] is Int)
        XCTAssertEqual(transcript["engine"] as? String, "cohere-transcribe-2.0-nano")
        XCTAssertEqual(transcript["model"] as? String, "cohere-transcribe-2.0-nano")
        XCTAssertEqual(transcript["outcome"] as? String, "transcribed")
        XCTAssertTrue(transcript["language"] is NSNull)
        let json = try JSONSerialization.data(withJSONObject: transcript)
        XCTAssertFalse(String(decoding: json, as: UTF8.self).contains(".0,"))
    }

    func testACheckpointStopsTheDecodeBeforeTheNextWindow() throws {
        let url = try writeNote(seconds: 40, rate: 16_000, gap: 31.9...32.6)
        defer { try? FileManager.default.removeItem(at: url) }
        var decoded = 0
        var checks = 0
        XCTAssertThrowsError(try WindowedTranscription.run(
            url: url, windowSamples: 15 * rate, searchSamples: 3 * rate,
            checkpoint: {
                checks += 1
                if checks == 2 { throw TranscriptionQueueError.backgroundPaused }
            },
            decode: { _ in decoded += 1; return "x" }, onProgress: { _, _ in }, onSegment: { _ in })) { error in
            XCTAssertEqual(error as? TranscriptionQueueError, .backgroundPaused)
        }
        XCTAssertEqual(decoded, 1)
    }

    func testSilenceIsNoSpeech() {
        let transcript = WindowedTranscription.transcript(id: "n1", engine: "parakeet-tdt-0.6b-v3",
                                                          model: "parakeet-tdt-0.6b-v3-coreml", phrases: [])
        XCTAssertEqual(transcript["outcome"] as? String, "no_speech")
        XCTAssertEqual((transcript["segments"] as? [[String: Any]])?.count, 0)
    }
}
