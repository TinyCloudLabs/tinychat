// Zero-dependency Swift bridge for pyannote Community-1 CoreML channel diarization.
// Uses only Apple system frameworks (Foundation, CoreML, AVFoundation) and the shared
// `~/Library/Caches/qwen3-speech/models/aufklarer/Pyannote-Community-1-CoreML/` model cache.

import AVFoundation
import CoreML
import Foundation

// MARK: - Minimal replacements for speech-swift's AudioCommon helpers

public struct DiarizedSegment: Sendable {
    public let startTime: Float
    public let endTime: Float
    public let speakerId: Int

    public init(startTime: Float, endTime: Float, speakerId: Int) {
        self.startTime = startTime
        self.endTime = endTime
        self.speakerId = speakerId
    }
}

enum CoreMLComputeUnitsResolver {
    static let envKey = "SPEECH_COREML_COMPUTE_UNITS"

    static func resolved(default fallback: MLComputeUnits) -> MLComputeUnits {
        guard let raw = ProcessInfo.processInfo.environment[envKey]?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() else {
            return fallback
        }
        switch raw {
        case "cpu", "cpuonly", "cpu_only": return .cpuOnly
        case "ane", "cpuandneuralengine", "cpu_and_neural_engine": return .cpuAndNeuralEngine
        case "gpu", "cpuandgpu", "cpu_and_gpu": return .cpuAndGPU
        case "all": return .all
        default: return fallback
        }
    }
}

enum AudioFileLoader {
    static func resample(_ samples: [Float], from sourceRate: Int, to targetRate: Int) -> [Float] {
        guard sourceRate > 0, targetRate > 0, !samples.isEmpty else { return [] }
        if sourceRate == targetRate { return samples }
        guard let srcFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: Double(sourceRate), channels: 1, interleaved: false),
              let dstFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: Double(targetRate), channels: 1, interleaved: false),
              let converter = AVAudioConverter(from: srcFormat, to: dstFormat),
              let srcBuf = AVAudioPCMBuffer(pcmFormat: srcFormat, frameCapacity: AVAudioFrameCount(samples.count))
        else { return [] }
        srcBuf.frameLength = AVAudioFrameCount(samples.count)
        if let ch = srcBuf.floatChannelData {
            samples.withUnsafeBufferPointer { ptr in
                if let base = ptr.baseAddress { ch[0].update(from: base, count: samples.count) }
            }
        }
        let ratio = Double(targetRate) / Double(sourceRate)
        let outCap = AVAudioFrameCount(ceil(Double(samples.count) * ratio)) + 16
        guard let dstBuf = AVAudioPCMBuffer(pcmFormat: dstFormat, frameCapacity: outCap) else { return [] }
        var consumed = false
        var error: NSError?
        converter.convert(to: dstBuf, error: &error) { _, outStatus in
            if consumed {
                outStatus.pointee = .endOfStream
                return nil
            }
            consumed = true
            outStatus.pointee = .haveData
            return srcBuf
        }
        guard error == nil, let outCh = dstBuf.floatChannelData else { return [] }
        return Array(UnsafeBufferPointer(start: outCh[0], count: Int(dstBuf.frameLength)))
    }
}

// MARK: - Model cache & optional download

private enum Community1Cache {
    static let repoId = Community1DiarizationPipeline.defaultModelId
    static let bundleFiles: [String] = [
        "config.json",
        "plda.safetensors",
        "segmentation.mlmodelc/model.mil",
        "segmentation.mlmodelc/coremldata.bin",
        "segmentation.mlmodelc/analytics/coremldata.bin",
        "segmentation.mlmodelc/weights/weight.bin",
        "embedding.mlmodelc/model.mil",
        "embedding.mlmodelc/coremldata.bin",
        "embedding.mlmodelc/analytics/coremldata.bin",
        "embedding.mlmodelc/weights/weight.bin",
    ]

    static func cacheDirectory() -> URL {
        let base: URL
        if let env = ProcessInfo.processInfo.environment["QWEN3_CACHE_DIR"], !env.isEmpty {
            base = URL(fileURLWithPath: env, isDirectory: true)
        } else {
            let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
                ?? URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
            base = caches.appendingPathComponent("qwen3-speech", isDirectory: true)
        }
        return base.appendingPathComponent("models", isDirectory: true).appendingPathComponent(repoId, isDirectory: true)
    }

    static func isComplete(at dir: URL) -> Bool {
        bundleFiles.allSatisfy { FileManager.default.fileExists(atPath: dir.appendingPathComponent($0).path) }
    }

    static func ensureBundle(allowDownload: Bool) throws -> URL? {
        let dir = cacheDirectory()
        if isComplete(at: dir) { return dir }
        guard allowDownload else { return nil }
        let endpoint = (ProcessInfo.processInfo.environment["HF_ENDPOINT"] ?? "https://huggingface.co")
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let session = URLSession(configuration: .ephemeral)
        for rel in bundleFiles {
            let dest = dir.appendingPathComponent(rel)
            if FileManager.default.fileExists(atPath: dest.path) { continue }
            try FileManager.default.createDirectory(at: dest.deletingLastPathComponent(), withIntermediateDirectories: true)
            guard let url = URL(string: "\(endpoint)/\(repoId)/resolve/main/\(rel)") else {
                throw Community1Error.invalidBundle("Invalid download URL for \(rel)")
            }
            let sem = DispatchSemaphore(value: 0)
            var downloaded: URL?
            var fetchError: Error?
            var statusCode = 0
            let task = session.downloadTask(with: url) { tmp, resp, err in
                statusCode = (resp as? HTTPURLResponse)?.statusCode ?? 0
                if let err = err {
                    fetchError = err
                } else if let tmp = tmp, statusCode >= 200 && statusCode < 300 {
                    // Move before completion handler returns, because URLSession removes `tmp` immediately after.
                    let staged = dest.deletingLastPathComponent().appendingPathComponent(".\(UUID().uuidString).part")
                    do {
                        try FileManager.default.moveItem(at: tmp, to: staged)
                        downloaded = staged
                    } catch {
                        fetchError = error
                    }
                } else {
                    fetchError = Community1Error.invalidBundle("HTTP \(statusCode) downloading \(rel)")
                }
                sem.signal()
            }
            task.resume()
            sem.wait()
            if let err = fetchError { throw err }
            guard let staged = downloaded else {
                throw Community1Error.invalidBundle("Missing downloaded file for \(rel)")
            }
            if FileManager.default.fileExists(atPath: dest.path) {
                try? FileManager.default.removeItem(at: staged)
            } else {
                try FileManager.default.moveItem(at: staged, to: dest)
            }
        }
        return isComplete(at: dir) ? dir : nil
    }
}

// MARK: - Windowed channel diarization (600 s windows + cosine centroid joining)

private struct WindowVoice {
    let window: Int
    let embedding: [Double]
    var seconds: Double
}

private struct RawTurn {
    var start: Double
    var end: Double
    var voice: Int
    let window: Int
}

private struct OutputTurn: Encodable {
    let start: Double
    let end: Double
    let speaker: String
}

private enum ChannelDiarizerRunner {
    static let sampleRate = 16_000
    static let windowSeconds = 600.0
    static let joinThreshold = 0.50

    static func run(path: String, channel: Int, allowDownload: Bool) throws -> [OutputTurn]? {
        guard channel == 0 || channel == 1 else { return nil }
        guard let modelDir = try Community1Cache.ensureBundle(allowDownload: allowDownload) else { return nil }
        let read = try readChannel(URL(fileURLWithPath: path), channel: channel)
        guard let read = read else { return nil }
        let audio = AudioFileLoader.resample(read.samples, from: read.rate, to: sampleRate)
        guard !audio.isEmpty else { return [] }

        let pipeline = try Community1DiarizationPipeline.fromLocal(
            directory: modelDir,
            computeUnits: .cpuAndNeuralEngine
        )
        let bounds = Community1SpeakerBounds(minimum: 1, maximum: nil)
        let windows = windowRanges(count: audio.count, size: Int(windowSeconds * Double(sampleRate)))

        var voices: [WindowVoice] = []
        var turns: [RawTurn] = []
        for (index, range) in windows.enumerated() {
            let result = try autoreleasepool {
                try pipeline.diarize(audio: Array(audio[range]), sampleRate: sampleRate, speakerBounds: bounds)
            }
            let offset = Double(range.lowerBound) / Double(sampleRate)
            let windowEnd = Double(range.upperBound) / Double(sampleRate)
            let first = voices.count
            for speaker in 0..<result.numSpeakers {
                let embedding = speaker < result.speakerEmbeddings.count ? result.speakerEmbeddings[speaker] : []
                voices.append(WindowVoice(window: index, embedding: embedding.map(Double.init), seconds: 0))
            }
            for segment in result.segments where segment.speakerId < result.numSpeakers {
                let start = offset + Double(segment.startTime)
                let end = min(windowEnd, offset + Double(segment.endTime))
                guard end > start else { continue }
                voices[first + segment.speakerId].seconds += end - start
                turns.append(RawTurn(start: start, end: end, voice: first + segment.speakerId, window: index))
            }
        }
        guard !turns.isEmpty else { return [] }

        let cluster = join(voices, threshold: joinThreshold)
        let speakerOf = numberByFirstSpeech(turns: turns, cluster: cluster)
        let merged = mergeAcrossWindows(turns.map { original in
            var copy = original
            copy.voice = speakerOf[cluster[copy.voice]]!
            return copy
        })
        return merged.map { OutputTurn(start: ($0.start * 1000).rounded() / 1000, end: ($0.end * 1000).rounded() / 1000, speaker: String($0.voice)) }
    }

    private static func readChannel(_ url: URL, channel: Int) throws -> (samples: [Float], rate: Int)? {
        let file = try AVAudioFile(forReading: url)
        let format = file.processingFormat
        let channels = Int(format.channelCount)
        guard channel < channels else { return nil }
        let blockFrames: AVAudioFrameCount = 65_536
        guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: blockFrames) else { return nil }
        var samples = [Float]()
        samples.reserveCapacity(Int(file.length))
        while file.framePosition < file.length {
            try file.read(into: buffer, frameCount: blockFrames)
            let frames = Int(buffer.frameLength)
            guard frames > 0, let data = buffer.floatChannelData else { break }
            samples.append(contentsOf: UnsafeBufferPointer(start: data[channel], count: frames))
        }
        return (samples, Int(format.sampleRate))
    }

    private static func windowRanges(count: Int, size: Int) -> [Range<Int>] {
        guard size > 0, count > size else { return [0..<count] }
        var ranges = stride(from: 0, to: count, by: size).map { $0..<min($0 + size, count) }
        if ranges.count > 1, ranges[ranges.count - 1].count < 60 * sampleRate {
            ranges.removeLast()
            ranges[ranges.count - 1] = ranges[ranges.count - 1].lowerBound..<count
        }
        return ranges
    }

    private static func join(_ voices: [WindowVoice], threshold: Double) -> [Int] {
        var windows = voices.map { Set([$0.window]) }
        var centroids = voices.map(\.embedding)
        var weights = voices.map { max($0.seconds, 0.001) }
        var active = Array(voices.indices)
        var cluster = Array(voices.indices)
        while true {
            var best: (i: Int, j: Int, distance: Double)?
            for (pos, i) in active.enumerated() {
                for j in active[(pos + 1)...] where windows[i].isDisjoint(with: windows[j]) {
                    let d = cosineDistance(centroids[i], centroids[j])
                    if best == nil || d < best!.distance { best = (i, j, d) }
                }
            }
            guard let pair = best, pair.distance < threshold else { break }
            let total = weights[pair.i] + weights[pair.j]
            centroids[pair.i] = zip(centroids[pair.i], centroids[pair.j]).map {
                ($0 * weights[pair.i] + $1 * weights[pair.j]) / total
            }
            weights[pair.i] = total
            windows[pair.i].formUnion(windows[pair.j])
            active.removeAll { $0 == pair.j }
            for idx in cluster.indices where cluster[idx] == pair.j { cluster[idx] = pair.i }
        }
        return cluster
    }

    private static func numberByFirstSpeech(turns: [RawTurn], cluster: [Int]) -> [Int: Int] {
        var firstStart = [Int: Double]()
        for turn in turns {
            let id = cluster[turn.voice]
            firstStart[id] = min(firstStart[id] ?? .infinity, turn.start)
        }
        let ordered = firstStart.keys.sorted { (firstStart[$0]!, $0) < (firstStart[$1]!, $1) }
        return Dictionary(uniqueKeysWithValues: ordered.enumerated().map { ($1, $0 + 1) })
    }

    private static func mergeAcrossWindows(_ turns: [RawTurn]) -> [RawTurn] {
        var merged: [RawTurn] = []
        var lastOfSpeaker = [Int: Int]()
        for turn in turns.sorted(by: { ($0.start, $0.voice) < ($1.start, $1.voice) }) {
            if let idx = lastOfSpeaker[turn.voice], merged[idx].window != turn.window,
               turn.start - merged[idx].end <= 0.5
            {
                merged[idx].end = max(merged[idx].end, turn.end)
                continue
            }
            lastOfSpeaker[turn.voice] = merged.count
            merged.append(turn)
        }
        return merged.sorted { ($0.start, $0.voice) < ($1.start, $1.voice) }
    }

    private static func cosineDistance(_ a: [Double], _ b: [Double]) -> Double {
        guard a.count == b.count, !a.isEmpty else { return 2 }
        var dot = 0.0, normA = 0.0, normB = 0.0
        for idx in a.indices {
            dot += a[idx] * b[idx]
            normA += a[idx] * a[idx]
            normB += b[idx] * b[idx]
        }
        let denom = normA.squareRoot() * normB.squareRoot()
        return denom > 1e-10 ? 1 - dot / denom : 2
    }
}

// MARK: - C ABI entry points for Rust FFI

private struct BridgeResponse: Encodable {
    let ok: Bool
    let turns: [OutputTurn]?
    let error: String?
}

@_cdecl("exo_diarize_channel_json")
public func exo_diarize_channel_json(
    _ pathPtr: UnsafePointer<CChar>?,
    _ channel: Int32,
    _ allowDownload: Bool
) -> UnsafeMutablePointer<CChar>? {
    guard let pathPtr = pathPtr else { return nil }
    let path = String(cString: pathPtr)
    let response: BridgeResponse
    do {
        let turns = try ChannelDiarizerRunner.run(path: path, channel: Int(channel), allowDownload: allowDownload)
        response = BridgeResponse(ok: true, turns: turns, error: nil)
    } catch {
        response = BridgeResponse(ok: false, turns: nil, error: error.localizedDescription)
    }
    guard let data = try? JSONEncoder().encode(response),
          let json = String(data: data, encoding: .utf8)
    else { return nil }
    return strdup(json)
}

@_cdecl("exo_diarize_free_str")
public func exo_diarize_free_str(_ ptr: UnsafeMutablePointer<CChar>?) {
    if let ptr = ptr { free(ptr) }
}
