import AVFoundation
import Foundation

/// Where a long recording is cut for a model that decodes a bounded window at a time: at the start of the
/// quietest `step`-sample stretch in the last `search` samples before the `limit`, the rule
/// `CohereTranscribeModel.windows` uses (mlx-audio's chunking), so a cut lands in a pause, not mid-word.
enum AudioWindowSplitter {
    static let step = 1_600

    /// How many of `samples` (the audio still to decode) the next window takes. `isFinal` says no more audio
    /// follows `samples`; a final stretch that fits in one window is taken whole.
    static func cut(_ samples: ArraySlice<Float>, limit: Int, search: Int, isFinal: Bool) -> Int {
        precondition(limit > 0)
        if samples.count <= limit && isFinal { return samples.count }
        guard samples.count >= limit else { return samples.count }
        let search = min(max(search, step), limit - 1)
        let base = samples.startIndex
        var best = Float.infinity
        var bestStart = limit - search
        for candidate in stride(from: limit - search, to: limit - step, by: step) {
            var sum: Float = 0
            for index in (base + candidate)..<(base + candidate + step) { sum += samples[index] * samples[index] }
            let energy = sum / Float(step)
            if energy < best {
                best = energy
                bestStart = candidate
            }
        }
        return max(bestStart, 1)
    }

    /// The window ranges a whole recording of `samples` splits into (tests and short audio).
    static func windows(_ samples: [Float], limit: Int, search: Int) -> [Range<Int>] {
        var ranges: [Range<Int>] = []
        var position = 0
        while position < samples.count {
            let length = cut(samples[position...], limit: limit, search: search, isFinal: true)
            ranges.append(position..<(position + length))
            position += length
        }
        return ranges
    }
}

/// One window of a recording: its first sample's index in the whole note and its 16 kHz mono samples.
struct AudioWindow {
    let start: Int
    let samples: [Float]

    var end: Int { start + samples.count }
}

enum AudioWindowError: Error {
    case unreadableFormat
    case conversionFailed
}

/// Reads a note's audio as 16 kHz mono Float32 windows, about a second of file at a time, so memory stays
/// at one window plus a second whatever the note's length.
final class StreamingAudioWindows {
    static let sampleRate: Double = 16_000

    private let file: AVAudioFile
    private let target: AVAudioFormat
    private let converter: AVAudioConverter?
    private let limit: Int
    private let search: Int
    private var pending: [Float] = []
    private var position = 0
    private var exhausted = false

    /// The note's length in seconds from its container (no audio is decoded for it); nil when unknown.
    let durationSeconds: Double?

    init(url: URL, windowSamples: Int, searchSamples: Int) throws {
        file = try AVAudioFile(forReading: url)
        guard let target = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: Self.sampleRate,
                                         channels: 1, interleaved: false) else { throw AudioWindowError.unreadableFormat }
        self.target = target
        if file.processingFormat == target {
            converter = nil
        } else {
            guard let converter = AVAudioConverter(from: file.processingFormat, to: target) else { throw AudioWindowError.unreadableFormat }
            converter.downmix = true
            self.converter = converter
        }
        limit = windowSamples
        search = searchSamples
        let rate = file.processingFormat.sampleRate
        durationSeconds = file.length > 0 && rate > 0 ? Double(file.length) / rate : nil
    }

    /// The next window, or nil once the whole note has been returned.
    func next() throws -> AudioWindow? {
        while pending.count <= limit && !exhausted { try readChunk() }
        guard !pending.isEmpty else { return nil }
        let length = AudioWindowSplitter.cut(pending[...], limit: limit, search: search, isFinal: exhausted)
        let window = AudioWindow(start: position, samples: Array(pending[0..<length]))
        pending.removeFirst(length)
        position += length
        return window
    }

    private func readChunk() throws {
        let remaining = file.length - file.framePosition
        guard remaining > 0 else {
            pending += try convert(nil)
            exhausted = true
            return
        }
        let frames = AVAudioFrameCount(min(Int64(file.processingFormat.sampleRate.rounded(.up)), remaining))
        guard let input = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: frames) else {
            throw AudioWindowError.conversionFailed
        }
        try file.read(into: input, frameCount: frames)
        if input.frameLength == 0 {
            pending += try convert(nil)
            exhausted = true
            return
        }
        pending += try convert(input)
    }

    /// Converted samples for `input`; nil flushes what the converter still holds at the end of the file.
    private func convert(_ input: AVAudioPCMBuffer?) throws -> [Float] {
        guard let converter else { return input.map(Self.samples(of:)) ?? [] }
        let ratio = target.sampleRate / file.processingFormat.sampleRate
        let capacity = AVAudioFrameCount(Double(input?.frameLength ?? 0) * ratio) + 4096
        var supplied = false
        var result: [Float] = []
        while true {
            guard let output = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else {
                throw AudioWindowError.conversionFailed
            }
            var error: NSError?
            let status = converter.convert(to: output, error: &error) { _, outStatus in
                if input == nil {
                    outStatus.pointee = .endOfStream
                    return nil
                }
                if supplied {
                    outStatus.pointee = .noDataNow
                    return nil
                }
                supplied = true
                outStatus.pointee = .haveData
                return input
            }
            if let error { throw error }
            if status == .error { throw AudioWindowError.conversionFailed }
            result += Self.samples(of: output)
            // A full buffer may leave converted audio behind; anything else has drained this input.
            if status != .haveData || output.frameLength < capacity { break }
        }
        return result
    }

    private static func samples(of buffer: AVAudioPCMBuffer) -> [Float] {
        guard let channel = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return [] }
        return Array(UnsafeBufferPointer(start: channel, count: Int(buffer.frameLength)))
    }
}
