//
//  HelperSelftest.swift
//  CohereASRCore
//
//  `exo-cohere-asr --selftest`: the argument parser and the JSON lines work,
//  and where MLX's shaders and a Metal device are. Touches no MLX array, so it
//  answers on a Mac (or CI machine) without a GPU.
//

import Foundation

public struct SelftestReport: Encodable, Equatable, Sendable {
    public let ok: Bool
    public let metallib: String
    public let metalAvailable: Bool

    enum CodingKeys: String, CodingKey {
        case ok, metallib
        case metalAvailable = "metal_available"
    }

    public func jsonLine() throws -> Data {
        var data = try JSONEncoder().encode(self)
        data.append(0x0A)
        return data
    }
}

public enum HelperSelftest {

    public static func run(metallib: URL?, metalAvailable: Bool) -> SelftestReport {
        SelftestReport(ok: protocolWorks(), metallib: metallib == nil ? "missing" : "found", metalAvailable: metalAvailable)
    }

    /// Parses a full command line and round-trips every message kind.
    static func protocolWorks() -> Bool {
        do {
            let command = try HelperCommand.parse([
                "--model-dir", "/models/cohere/cohere-transcribe-2.0-nano", "--audio", "/sessions/a/audio.mp3",
                "--model-id", "cohere-transcribe-2.0-nano", "--language", "en", "--word-timestamps",
            ])
            guard case .transcribe(let options) = command, options.wordTimestamps, options.language == "en",
                  options.modelID == "cohere-transcribe-2.0-nano" else { return false }
            guard (try? HelperCommand.parse(["--audio", "relative.mp3", "--model-dir", "/m"])) == nil else { return false }

            let response = BatchResponse(
                metadata: BatchMetadata(duration: 1.5, channels: 1, modelInfo: ModelInfo(name: options.modelID)),
                results: BatchResults(channels: [BatchChannel(alternatives: [BatchAlternative(
                    transcript: "Hello.", words: [BatchWord(word: "Hello", start: 0, end: 0.5, punctuatedWord: "Hello.")])])]))
            let lines: [HelperMessage] = [.progress(0.5), .completed(response), .error(code: "selftest", message: "ok")]
            for message in lines {
                let line = try message.jsonLine()
                guard line.last == 0x0A, !line.dropLast().contains(0x0A),
                      let object = try JSONSerialization.jsonObject(with: line) as? [String: Any],
                      object["type"] is String else { return false }
                if case .completed = message {
                    let decoded = try JSONDecoder().decode(
                        BatchResponse.self, from: JSONSerialization.data(withJSONObject: object["response"] as Any))
                    guard decoded == response else { return false }
                }
            }
            return true
        } catch {
            return false
        }
    }
}
