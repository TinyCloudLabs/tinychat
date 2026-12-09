//
//  HelperProtocol.swift
//  CohereASRCore
//
//  The JSON lines `exo-cohere-asr` writes to stdout, one object per line:
//
//    {"type":"progress","percentage":0.42}
//    {"type":"completed","response":{"metadata":{...},"results":{"channels":[...]}}}
//    {"type":"error","code":"...","message":"..."}
//
//  `response` has the shape of the transcription plugin's `BatchResponse`, so
//  TinyCloud One reads it like every other local engine's result.
//

import Foundation

/// One timed word of a channel's transcript.
public struct BatchWord: Codable, Equatable, Sendable {
    public var word: String
    public var start: Double
    public var end: Double
    public var confidence: Double
    public var punctuatedWord: String

    public init(word: String, start: Double, end: Double, confidence: Double = 1.0, punctuatedWord: String) {
        self.word = word
        self.start = start
        self.end = end
        self.confidence = confidence
        self.punctuatedWord = punctuatedWord
    }

    enum CodingKeys: String, CodingKey {
        case word, start, end, confidence
        case punctuatedWord = "punctuated_word"
    }
}

public struct BatchAlternative: Codable, Equatable, Sendable {
    public var transcript: String
    public var confidence: Double
    public var words: [BatchWord]

    public init(transcript: String, confidence: Double = 1.0, words: [BatchWord]) {
        self.transcript = transcript
        self.confidence = confidence
        self.words = words
    }
}

public struct BatchChannel: Codable, Equatable, Sendable {
    public var alternatives: [BatchAlternative]

    public init(alternatives: [BatchAlternative]) {
        self.alternatives = alternatives
    }
}

public struct BatchResults: Codable, Equatable, Sendable {
    public var channels: [BatchChannel]

    public init(channels: [BatchChannel]) {
        self.channels = channels
    }
}

public struct ModelInfo: Codable, Equatable, Sendable {
    public var name: String

    public init(name: String) {
        self.name = name
    }
}

public struct BatchMetadata: Codable, Equatable, Sendable {
    /// Seconds of audio decoded: the whole file.
    public var duration: Double
    public var channels: Int
    public var modelInfo: ModelInfo

    public init(duration: Double, channels: Int, modelInfo: ModelInfo) {
        self.duration = duration
        self.channels = channels
        self.modelInfo = modelInfo
    }

    enum CodingKeys: String, CodingKey {
        case duration, channels
        case modelInfo = "model_info"
    }
}

public struct BatchResponse: Codable, Equatable, Sendable {
    public var metadata: BatchMetadata
    public var results: BatchResults

    public init(metadata: BatchMetadata, results: BatchResults) {
        self.metadata = metadata
        self.results = results
    }
}

/// A line of the helper's stdout.
public enum HelperMessage: Encodable, Equatable, Sendable {
    case progress(Double)
    case completed(BatchResponse)
    case error(code: String, message: String)

    enum CodingKeys: String, CodingKey {
        case type, percentage, response, code, message
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .progress(let fraction):
            try container.encode("progress", forKey: .type)
            try container.encode(HelperMessage.clampedFraction(fraction), forKey: .percentage)
        case .completed(let response):
            try container.encode("completed", forKey: .type)
            try container.encode(response, forKey: .response)
        case .error(let code, let message):
            try container.encode("error", forKey: .type)
            try container.encode(code, forKey: .code)
            try container.encode(message, forKey: .message)
        }
    }

    /// `0.0...1.0`; anything else (NaN included) becomes the nearest bound.
    static func clampedFraction(_ value: Double) -> Double {
        guard value.isFinite else { return 0 }
        return min(1, max(0, value))
    }

    /// The message as one line of JSON, newline-terminated.
    public func jsonLine() throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        var data = try encoder.encode(self)
        data.append(0x0A)
        return data
    }
}

/// The helper's failures, by the code the app reports. Messages never carry
/// transcript text.
public struct HelperError: Error, Equatable, CustomStringConvertible, Sendable {
    public let code: String
    public let message: String

    public init(_ code: String, _ message: String) {
        self.code = code
        self.message = message
    }

    public var description: String { "\(code): \(message)" }

    public static func invalidArguments(_ message: String) -> HelperError { HelperError("invalid_arguments", message) }
    public static func metalUnavailable() -> HelperError {
        HelperError("metal_unavailable", "This Mac has no Metal device for MLX")
    }
    public static func modelLoadFailed(_ message: String) -> HelperError { HelperError("model_load_failed", message) }
    public static func audioUnreadable(_ message: String) -> HelperError { HelperError("audio_unreadable", message) }
    public static func audioUnsupported(_ message: String) -> HelperError { HelperError("audio_unsupported", message) }
    public static func transcriptionFailed(_ message: String) -> HelperError {
        HelperError("transcription_failed", message)
    }
}
