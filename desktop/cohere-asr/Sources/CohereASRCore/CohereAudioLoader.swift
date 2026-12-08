//
//  CohereAudioLoader.swift
//  CohereASRCore
//
//  Reads a recording with AVFoundation and gives each of its channels as
//  16 kHz mono Float32, the waveform Cohere Transcribe takes. A stereo call
//  recording (this Mac on channel 0, the call on channel 1) is transcribed
//  channel by channel, so each channel is decoded on its own pass and only one
//  is held in memory at a time.
//

import AVFoundation
import Foundation

public struct CohereAudioLoader {

    public static let sampleRate: Double = 16_000

    public let url: URL
    /// Seconds: the file's frame count at its own sample rate.
    public let duration: Double
    /// 1 or 2.
    public let channelCount: Int
    let sourceSampleRate: Double
    let frameCount: AVAudioFramePosition

    public init(url: URL) throws {
        let file: AVAudioFile
        do {
            file = try AVAudioFile(forReading: url)
        } catch {
            throw HelperError.audioUnreadable("The recording could not be opened (\((error as NSError).code))")
        }
        let format = file.processingFormat
        let channels = Int(format.channelCount)
        guard channels == 1 || channels == 2 else {
            throw HelperError.audioUnsupported("The recording has \(channels) channels; 1 or 2 are supported")
        }
        guard format.sampleRate.isFinite, format.sampleRate > 0 else {
            throw HelperError.audioUnsupported("The recording has no sample rate")
        }
        self.url = url
        self.channelCount = channels
        self.sourceSampleRate = format.sampleRate
        self.frameCount = max(0, file.length)
        self.duration = Double(max(0, file.length)) / format.sampleRate
    }

    /// The samples `channel` resamples to at 16 kHz, for preallocation.
    var expectedSampleCount: Int {
        Int((Double(frameCount) * Self.sampleRate / sourceSampleRate).rounded(.up))
    }

    /// One channel at 16 kHz mono Float32. Empty for an empty file.
    public func samples(channel: Int) throws -> [Float] {
        guard (0..<channelCount).contains(channel) else {
            throw HelperError.audioUnsupported("The recording has no channel \(channel)")
        }
        guard frameCount > 0 else { return [] }
        let feed = try ChannelFeed(url: url, channel: channel)
        guard let output = AVAudioFormat(
            commonFormat: .pcmFormatFloat32, sampleRate: Self.sampleRate, channels: 1, interleaved: false),
              let converter = AVAudioConverter(from: feed.monoFormat, to: output) else {
            throw HelperError.audioUnsupported("The recording cannot be converted to 16 kHz")
        }
        let outputCapacity = AVAudioFrameCount(
            (Double(ChannelFeed.chunk) * Self.sampleRate / feed.monoFormat.sampleRate).rounded(.up)) + 4_096
        guard let outputBuffer = AVAudioPCMBuffer(pcmFormat: output, frameCapacity: outputCapacity) else {
            throw HelperError.audioUnsupported("No buffer for the converted audio")
        }
        var samples: [Float] = []
        samples.reserveCapacity(expectedSampleCount)
        while true {
            outputBuffer.frameLength = 0
            var conversionError: NSError?
            let status = converter.convert(to: outputBuffer, error: &conversionError) { requested, inputStatus in
                feed.next(requested, status: inputStatus)
            }
            if let readError = feed.readError {
                throw HelperError.audioUnreadable("The recording could not be read (\((readError as NSError).code))")
            }
            if status == .error {
                throw HelperError.audioUnreadable(
                    "The recording could not be converted (\(conversionError.map { String($0.code) } ?? "unknown"))")
            }
            let produced = Int(outputBuffer.frameLength)
            if produced > 0, let data = outputBuffer.floatChannelData {
                samples.append(contentsOf: UnsafeBufferPointer(start: data[0], count: produced))
            }
            // The feed never answers "no data now", so a dry input is the end too.
            if status == .endOfStream || status == .inputRanDry {
                break
            }
        }
        return samples
    }
}

/// The input side of one channel's conversion: reads the file in chunks and
/// hands the converter that channel alone. A class so the converter's input
/// block shares its state; used from one thread only.
final class ChannelFeed: @unchecked Sendable {
    static let chunk: AVAudioFrameCount = 32_768

    let file: AVAudioFile
    let channel: Int
    let monoFormat: AVAudioFormat
    let readBuffer: AVAudioPCMBuffer
    let monoBuffer: AVAudioPCMBuffer
    private(set) var finished = false
    private(set) var readError: Error?

    init(url: URL, channel: Int) throws {
        do {
            file = try AVAudioFile(forReading: url)
        } catch {
            throw HelperError.audioUnreadable("The recording could not be opened (\((error as NSError).code))")
        }
        self.channel = channel
        guard let mono = AVAudioFormat(
            commonFormat: .pcmFormatFloat32, sampleRate: file.processingFormat.sampleRate, channels: 1,
            interleaved: false),
              let read = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: Self.chunk),
              let single = AVAudioPCMBuffer(pcmFormat: mono, frameCapacity: Self.chunk) else {
            throw HelperError.audioUnsupported("No buffer for the recording")
        }
        monoFormat = mono
        readBuffer = read
        monoBuffer = single
    }

    func next(
        _ requested: AVAudioPacketCount, status: UnsafeMutablePointer<AVAudioConverterInputStatus>
    ) -> AVAudioBuffer? {
        if finished || file.framePosition >= file.length {
            finished = true
            status.pointee = .endOfStream
            return nil
        }
        let frames = min(Self.chunk, max(1, requested))
        do {
            try file.read(into: readBuffer, frameCount: frames)
        } catch {
            readError = error
            finished = true
            status.pointee = .endOfStream
            return nil
        }
        let count = Int(readBuffer.frameLength)
        guard count > 0, let source = readBuffer.floatChannelData, let target = monoBuffer.floatChannelData else {
            finished = true
            status.pointee = .endOfStream
            return nil
        }
        target[0].update(from: source[channel], count: count)
        monoBuffer.frameLength = AVAudioFrameCount(count)
        status.pointee = .haveData
        return monoBuffer
    }
}
