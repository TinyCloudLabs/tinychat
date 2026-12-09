//
//  HelperCommand.swift
//  CohereASRCore
//
//  `exo-cohere-asr --selftest`
//  `exo-cohere-asr --model-dir <dir> --audio <file> [--model-id <name>]
//                  [--language <auto|code>] [--word-timestamps]`
//

import Foundation

public struct TranscribeOptions: Equatable, Sendable {
    public var modelDirectory: URL
    public var audio: URL
    public var modelID: String
    public var language: String
    public var wordTimestamps: Bool

    public init(modelDirectory: URL, audio: URL, modelID: String, language: String, wordTimestamps: Bool) {
        self.modelDirectory = modelDirectory
        self.audio = audio
        self.modelID = modelID
        self.language = language
        self.wordTimestamps = wordTimestamps
    }
}

public enum HelperCommand: Equatable, Sendable {
    case selftest
    case transcribe(TranscribeOptions)

    public static let defaultModelID = "cohere-transcribe-2.0"

    /// Languages the prompt accepts (`CohereTranscribeModel.languages`), and `auto`.
    public static let languages: Set<String> = [
        "auto", "ar", "de", "el", "en", "es", "fr", "it", "ja", "ko", "nl", "pl", "pt", "vi", "zh",
    ]

    /// Parses the arguments after the program name. Paths must be absolute;
    /// flags may appear once each.
    public static func parse(_ arguments: [String]) throws -> HelperCommand {
        if arguments == ["--selftest"] { return .selftest }
        var values: [String: String] = [:]
        var wordTimestamps = false
        var index = 0
        while index < arguments.count {
            let flag = arguments[index]
            switch flag {
            case "--word-timestamps":
                guard !wordTimestamps else { throw HelperError.invalidArguments("\(flag) given twice") }
                wordTimestamps = true
                index += 1
            case "--model-dir", "--audio", "--model-id", "--language":
                guard values[flag] == nil else { throw HelperError.invalidArguments("\(flag) given twice") }
                guard index + 1 < arguments.count, !arguments[index + 1].hasPrefix("--") else {
                    throw HelperError.invalidArguments("\(flag) needs a value")
                }
                values[flag] = arguments[index + 1]
                index += 2
            case "--selftest":
                throw HelperError.invalidArguments("--selftest takes no other arguments")
            default:
                throw HelperError.invalidArguments("unknown argument \(flag)")
            }
        }
        guard let modelDirectory = values["--model-dir"] else { throw HelperError.invalidArguments("--model-dir is required") }
        guard let audio = values["--audio"] else { throw HelperError.invalidArguments("--audio is required") }
        let modelID = values["--model-id"] ?? defaultModelID
        guard isModelID(modelID) else { throw HelperError.invalidArguments("--model-id must be letters, digits, '.', '-' or '_'") }
        let language = values["--language"] ?? "auto"
        guard languages.contains(language) else { throw HelperError.invalidArguments("unsupported --language \(language)") }
        return .transcribe(TranscribeOptions(
            modelDirectory: try absoluteURL(modelDirectory, flag: "--model-dir", directory: true),
            audio: try absoluteURL(audio, flag: "--audio", directory: false),
            modelID: modelID,
            language: language,
            wordTimestamps: wordTimestamps))
    }

    static func isModelID(_ value: String) -> Bool {
        !value.isEmpty && value.utf8.count <= 128 && value.utf8.allSatisfy { (byte: UInt8) -> Bool in
            (0x61...0x7A).contains(byte) || (0x41...0x5A).contains(byte) || (0x30...0x39).contains(byte)
                || byte == 0x2E || byte == 0x2D || byte == 0x5F
        }
    }

    static func absoluteURL(_ path: String, flag: String, directory: Bool) throws -> URL {
        guard path.hasPrefix("/"), !path.split(separator: "/").contains("..") else {
            throw HelperError.invalidArguments("\(flag) must be an absolute path")
        }
        return URL(fileURLWithPath: path, isDirectory: directory).standardizedFileURL
    }
}
