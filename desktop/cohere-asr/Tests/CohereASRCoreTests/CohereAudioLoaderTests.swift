import AVFoundation
import Foundation
import Testing
@testable import CohereASRCore

struct CohereAudioLoaderTests {

    /// A WAV with `channels` channels: a sine on channel 0, silence on channel 1.
    func writeWAV(seconds: Double, sampleRate: Double, channels: AVAudioChannelCount) throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).wav")
        let format = try #require(AVAudioFormat(
            commonFormat: .pcmFormatFloat32, sampleRate: sampleRate, channels: channels, interleaved: false))
        let file = try AVAudioFile(forWriting: url, settings: format.settings)
        let frames = AVAudioFrameCount(seconds * sampleRate)
        if frames > 0 {
            let buffer = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames))
            buffer.frameLength = frames
            let data = try #require(buffer.floatChannelData)
            for frame in 0..<Int(frames) {
                data[0][frame] = 0.5 * sin(2 * .pi * 440 * Float(frame) / Float(sampleRate))
                if channels == 2 { data[1][frame] = 0 }
            }
            try file.write(from: buffer)
        }
        return url
    }

    @Test func monoIsResampledTo16kHz() throws {
        let url = try writeWAV(seconds: 2, sampleRate: 48_000, channels: 1)
        defer { try? FileManager.default.removeItem(at: url) }
        let loader = try CohereAudioLoader(url: url)
        #expect(loader.channelCount == 1)
        #expect(abs(loader.duration - 2) < 0.001)
        let samples = try loader.samples(channel: 0)
        #expect(abs(samples.count - 32_000) <= 64)
        #expect(samples.contains { abs($0) > 0.1 })
    }

    @Test func stereoGivesEachChannelOnItsOwn() throws {
        let url = try writeWAV(seconds: 1.5, sampleRate: 44_100, channels: 2)
        defer { try? FileManager.default.removeItem(at: url) }
        let loader = try CohereAudioLoader(url: url)
        #expect(loader.channelCount == 2)
        #expect(abs(loader.duration - 1.5) < 0.001)
        let left = try loader.samples(channel: 0)
        let right = try loader.samples(channel: 1)
        #expect(abs(left.count - 24_000) <= 64)
        #expect(left.count == right.count)
        #expect(left.contains { abs($0) > 0.1 })
        #expect(right.allSatisfy { abs($0) < 1e-4 })
        #expect(throws: HelperError.self) { try loader.samples(channel: 2) }
    }

    @Test func emptyFileHasNoSamples() throws {
        let url = try writeWAV(seconds: 0, sampleRate: 16_000, channels: 1)
        defer { try? FileManager.default.removeItem(at: url) }
        let loader = try CohereAudioLoader(url: url)
        #expect(loader.duration == 0)
        #expect(try loader.samples(channel: 0).isEmpty)
    }

    @Test func unreadableFileIsAnAudioError() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).mp3")
        try Data("not audio".utf8).write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }
        do {
            _ = try CohereAudioLoader(url: url)
            Issue.record("opened a file that is not audio")
        } catch let error as HelperError {
            #expect(error.code == "audio_unreadable")
        }
    }
}
