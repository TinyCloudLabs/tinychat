import Foundation
import Testing
@testable import CohereASRCore

struct HelperCommandTests {

    @Test func selftestTakesNoOtherArguments() throws {
        #expect(try HelperCommand.parse(["--selftest"]) == .selftest)
        #expect(throws: HelperError.self) { try HelperCommand.parse(["--selftest", "--audio", "/a.mp3"]) }
    }

    @Test func fullCommandLine() throws {
        let command = try HelperCommand.parse([
            "--model-dir", "/m/cohere/cohere-transcribe-2.0", "--audio", "/s/audio.mp3",
            "--model-id", "cohere-transcribe-2.0", "--language", "en", "--word-timestamps",
        ])
        guard case .transcribe(let options) = command else {
            Issue.record("not a transcription")
            return
        }
        #expect(options.modelDirectory.path == "/m/cohere/cohere-transcribe-2.0")
        #expect(options.audio.path == "/s/audio.mp3")
        #expect(options.modelID == "cohere-transcribe-2.0")
        #expect(options.language == "en")
        #expect(options.wordTimestamps)
    }

    @Test func defaults() throws {
        guard case .transcribe(let options) = try HelperCommand.parse(["--audio", "/a.wav", "--model-dir", "/m"]) else {
            Issue.record("not a transcription")
            return
        }
        #expect(options.modelID == HelperCommand.defaultModelID)
        #expect(options.language == "auto")
        #expect(!options.wordTimestamps)
    }

    @Test(arguments: [
        [],
        ["--audio", "/a.wav"],
        ["--model-dir", "/m"],
        ["--model-dir", "m", "--audio", "/a.wav"],
        ["--model-dir", "/m", "--audio", "a.wav"],
        ["--model-dir", "/m/../etc", "--audio", "/a.wav"],
        ["--model-dir", "/m", "--audio", "/a.wav", "--language", "xx"],
        ["--model-dir", "/m", "--audio", "/a.wav", "--model-id", "a b"],
        ["--model-dir", "/m", "--audio", "/a.wav", "--model-id", "../x"],
        ["--model-dir", "/m", "--audio", "/a.wav", "--word-timestamps", "--word-timestamps"],
        ["--model-dir", "/m", "--model-dir", "/n", "--audio", "/a.wav"],
        ["--model-dir", "--audio", "/a.wav"],
        ["--model-dir", "/m", "--audio", "/a.wav", "--verbose"],
    ])
    func rejects(_ arguments: [String]) {
        #expect(throws: HelperError.self) { try HelperCommand.parse(arguments) }
    }
}

struct HelperProtocolTests {

    func object(_ message: HelperMessage) throws -> [String: Any] {
        let line = try message.jsonLine()
        #expect(line.last == 0x0A)
        #expect(!line.dropLast().contains(0x0A))
        return try #require(try JSONSerialization.jsonObject(with: line) as? [String: Any])
    }

    @Test func progressIsAClampedFraction() throws {
        #expect(try object(.progress(0.25))["percentage"] as? Double == 0.25)
        #expect(try object(.progress(1.7))["percentage"] as? Double == 1)
        #expect(try object(.progress(-1))["percentage"] as? Double == 0)
        #expect(try object(.progress(.nan))["percentage"] as? Double == 0)
        #expect(try object(.progress(0.5))["type"] as? String == "progress")
    }

    @Test func completedHasTheBatchResponseShape() throws {
        let response = BatchResponse(
            metadata: BatchMetadata(duration: 12.5, channels: 2, modelInfo: ModelInfo(name: "cohere-transcribe-2.0-nano")),
            results: BatchResults(channels: [
                BatchChannel(alternatives: [BatchAlternative(transcript: "Hi there.", words: [
                    BatchWord(word: "Hi", start: 0.1, end: 0.3, punctuatedWord: "Hi"),
                    BatchWord(word: "there", start: 0.3, end: 0.6, punctuatedWord: "there."),
                ])]),
                BatchChannel(alternatives: [BatchAlternative(transcript: "", words: [])]),
            ]))
        let json = try object(.completed(response))
        #expect(json["type"] as? String == "completed")
        let body = try #require(json["response"] as? [String: Any])
        let metadata = try #require(body["metadata"] as? [String: Any])
        #expect(metadata["duration"] as? Double == 12.5)
        #expect(metadata["channels"] as? Int == 2)
        #expect((metadata["model_info"] as? [String: Any])?["name"] as? String == "cohere-transcribe-2.0-nano")
        let channels = try #require((body["results"] as? [String: Any])?["channels"] as? [[String: Any]])
        #expect(channels.count == 2)
        let alternative = try #require((channels[0]["alternatives"] as? [[String: Any]])?.first)
        #expect(alternative["confidence"] as? Double == 1)
        let word = try #require((alternative["words"] as? [[String: Any]])?.last)
        #expect(word["punctuated_word"] as? String == "there.")
        #expect(Set(word.keys) == ["word", "start", "end", "confidence", "punctuated_word"])
    }

    @Test func errorCarriesCodeAndMessage() throws {
        let json = try object(.error(code: "model_load_failed", message: "no weights"))
        #expect(json["type"] as? String == "error")
        #expect(json["code"] as? String == "model_load_failed")
        #expect(json["message"] as? String == "no weights")
    }

    @Test func selftestReportsMetallibAndMetal() throws {
        let missing = HelperSelftest.run(metallib: nil, metalAvailable: false)
        #expect(missing == SelftestReport(ok: true, metallib: "missing", metalAvailable: false))
        let found = HelperSelftest.run(metallib: URL(fileURLWithPath: "/x/default.metallib"), metalAvailable: true)
        let json = try #require(try JSONSerialization.jsonObject(with: found.jsonLine()) as? [String: Any])
        #expect(json["ok"] as? Bool == true)
        #expect(json["metallib"] as? String == "found")
        #expect(json["metal_available"] as? Bool == true)
    }

    @Test func progressReporterThrottles() {
        var seen: [Double] = []
        var reporter = ProgressReporter { message in
            if case .progress(let value) = message { seen.append(value) }
        }
        for value in [0, 0.001, 0.002, 0.01, 0.0, 0.5, 0.501, 1, 1] { reporter.report(value) }
        #expect(seen == [0, 0.01, 0.5, 1])
    }
}

struct ChannelTranscriptTests {

    @Test func alignedWordsKeepTheirTimes() {
        let alternative = ChannelTranscript.alternative([
            DecodedWindow(text: " Hello, world. ", start: 0, end: 35, words: [
                CohereWord(text: "Hello,", start: 0.2, end: 0.6),
                CohereWord(text: " world.", start: 0.7, end: 1.1),
            ]),
        ])
        #expect(alternative.transcript == "Hello, world.")
        #expect(alternative.words == [
            BatchWord(word: "Hello", start: 0.2, end: 0.6, punctuatedWord: "Hello,"),
            BatchWord(word: "world", start: 0.7, end: 1.1, punctuatedWord: "world."),
        ])
    }

    @Test func untimedWindowsSpreadTheirWords() {
        let alternative = ChannelTranscript.alternative([
            DecodedWindow(text: "one two", start: 0, end: 30, words: [
                CohereWord(text: "one", start: 1, end: 2), CohereWord(text: "two", start: 2, end: 3),
            ]),
            DecodedWindow(text: "three four five six", start: 30, end: 34, words: nil),
            DecodedWindow(text: "   ", start: 34, end: 40, words: nil),
        ])
        #expect(alternative.transcript == "one two three four five six")
        #expect(alternative.words.map(\.punctuatedWord) == ["one", "two", "three", "four", "five", "six"])
        #expect(alternative.words.map(\.start) == [1, 2, 30, 31, 32, 33])
        #expect(alternative.words.last?.end == 34)
    }

    @Test func silenceIsAnEmptyTranscript() {
        let alternative = ChannelTranscript.alternative([DecodedWindow(text: "", start: 0, end: 10, words: [])])
        #expect(alternative.transcript.isEmpty)
        #expect(alternative.words.isEmpty)
        #expect(ChannelTranscript.alternative([]).transcript.isEmpty)
    }

    @Test func bareWordDropsSurroundingPunctuationOnly() {
        #expect(ChannelTranscript.bare("\"don't!\"") == "don't")
        #expect(ChannelTranscript.bare("...") == "...")
    }
}

struct MetallibLocatorTests {

    func makeBundle(at url: URL) throws -> URL {
        let resources = url.appendingPathComponent("Contents/Resources")
        try FileManager.default.createDirectory(at: resources, withIntermediateDirectories: true)
        let plist = """
        <?xml version="1.0" encoding="UTF-8"?>
        <plist version="1.0"><dict><key>CFBundleIdentifier</key><string>mlx-swift.Cmlx.resources</string>\
        <key>CFBundlePackageType</key><string>BNDL</string></dict></plist>
        """
        try Data(plist.utf8).write(to: url.appendingPathComponent("Contents/Info.plist"))
        let library = resources.appendingPathComponent("default.metallib")
        try Data([0x4D, 0x54, 0x4C, 0x42]).write(to: library)
        return library
    }

    @Test func findsTheBundleInTheAppsResources() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let app = root.appendingPathComponent("TinyCloud One.app/Contents")
        let macOS = app.appendingPathComponent("MacOS")
        try FileManager.default.createDirectory(at: macOS, withIntermediateDirectories: true)
        let library = try makeBundle(at: app.appendingPathComponent("Resources/mlx-swift_Cmlx.bundle"))
        // As CFBundle resolves it: the app is the main bundle, Contents/Resources its resources.
        let viaMainBundle = MetallibLocator.locate(
            binaryDirectory: macOS, mainBundleURL: root.appendingPathComponent("TinyCloud One.app"),
            bundleResourceURLs: [app.appendingPathComponent("Resources")])
        #expect(viaMainBundle?.resolvingSymlinksInPath() == library.resolvingSymlinksInPath())
        // And from the binary's location alone.
        let viaBinary = MetallibLocator.locate(binaryDirectory: macOS, mainBundleURL: nil, bundleResourceURLs: [])
        #expect(viaBinary?.resolvingSymlinksInPath() == library.resolvingSymlinksInPath())
    }

    @Test func findsTheBundleNextToACargoBinary() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let library = try makeBundle(at: root.appendingPathComponent("mlx-swift_Cmlx.bundle"))
        let found = MetallibLocator.locate(binaryDirectory: root, mainBundleURL: root, bundleResourceURLs: [])
        #expect(found?.resolvingSymlinksInPath() == library.resolvingSymlinksInPath())
    }

    @Test func missingWhenNoBundleIsInstalled() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        #expect(MetallibLocator.locate(binaryDirectory: root, mainBundleURL: root, bundleResourceURLs: [root]) == nil)
    }
}
