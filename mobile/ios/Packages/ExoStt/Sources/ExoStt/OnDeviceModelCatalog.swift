import Foundation

/// One file of a downloadable model, pinned by size and SHA-256 (lowercase hex).
public struct ModelFile: Equatable, Sendable {
    public let path: String
    public let bytes: Int64
    public let sha256: String

    public init(_ path: String, _ bytes: Int64, _ sha256: String) {
        self.path = path
        self.bytes = bytes
        self.sha256 = sha256
    }
}

/// A local transcription model this app can run on an iPhone. Downloadable models are pinned to one
/// Hugging Face revision and an exact manifest: every file's size and SHA-256 is checked before the
/// model is installed, and again before its weights are loaded.
public struct OnDeviceModelSpec: Equatable, Sendable {
    public let id: String
    public let label: String
    /// Ships with iOS (nothing to download or remove).
    public let builtIn: Bool
    /// Transcribes only while the app is open (its GPU work never runs in the background).
    public let foregroundOnly: Bool
    public let totalBytes: Int64
    /// The phone's physical memory this model needs; 0 for any phone.
    public let minimumRamBytes: UInt64
    /// `owner/name` on Hugging Face (or source repo ID); empty for a built-in model.
    public let repo: String
    public let revision: String
    /// Optional CDN/worker base URL when artifacts are hosted outside Hugging Face.
    public let baseURL: String?
    public let manifest: [ModelFile]

    public init(id: String, label: String, builtIn: Bool, foregroundOnly: Bool,
                totalBytes: Int64, minimumRamBytes: UInt64,
                repo: String, revision: String, baseURL: String? = nil, manifest: [ModelFile]) {
        self.id = id
        self.label = label
        self.builtIn = builtIn
        self.foregroundOnly = foregroundOnly
        self.totalBytes = totalBytes
        self.minimumRamBytes = minimumRamBytes
        self.repo = repo
        self.revision = revision
        self.baseURL = baseURL
        self.manifest = manifest
    }

    public func eligible(ramBytes: UInt64) -> Bool { ramBytes >= minimumRamBytes }

    /// The pinned download URL of one manifest file.
    public func url(for file: ModelFile) -> URL {
        let encoded = file.path.split(separator: "/")
            .map { $0.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? String($0) }
            .joined(separator: "/")
        if let baseURL {
            return URL(string: "\(baseURL)/\(encoded)")!
        }
        return URL(string: "https://huggingface.co/\(repo)/resolve/\(revision)/\(encoded)")!
    }
}

/// The local models offered on iPhone, in the order the picker lists them, and which of them this phone can run.
public enum OnDeviceModelCatalog {
    public static let appleSpeechId = "apple-speech"
    public static let parakeetId = "parakeet-tdt-0.6b-v3-coreml"
    public static let cohereNanoId = "cohere-transcribe-2.0-nano"

    public static let appleSpeech = OnDeviceModelSpec(
        id: appleSpeechId, label: "Apple Speech", builtIn: true, foregroundOnly: false,
        totalBytes: 0, minimumRamBytes: 0, repo: "", revision: "", manifest: [])

    /// Core ML on the Neural Engine; for phones with 6 GB or more.
    public static let parakeet = OnDeviceModelSpec(
        id: parakeetId, label: "Parakeet TDT 0.6B v3", builtIn: false, foregroundOnly: false,
        totalBytes: 632_169_729, minimumRamBytes: 5_500_000_000,
        repo: "FluidInference/parakeet-tdt-0.6b-v3-coreml", revision: "7dd20fe6b1797d35f5e3307e8b1732d9a178edfe",
        manifest: [
            ModelFile("Decoder.mlmodelc/analytics/coremldata.bin", 243, "4238c4e81ecd0dc94bd7dfbb60f7e2cc824107c1ffe0387b8607b72833dba350"),
            ModelFile("Decoder.mlmodelc/coremldata.bin", 554, "18647af085d87bd8f3121c8a9b4d4564c1ede038dab63d295b4e745cf2d7fb99"),
            ModelFile("Decoder.mlmodelc/metadata.json", 3427, "a39e93cd8371b8ded92635c7804fcd0590f0d1dd9415c6d19a0484be073077d9"),
            ModelFile("Decoder.mlmodelc/model.mil", 13110, "ef2a0a281695398a62fde86ac269c68f73d5b578d7ed3b31f2ba91a2d1ea1f35"),
            ModelFile("Decoder.mlmodelc/weights/weight.bin", 23_604_992, "48adf0f0d47c406c8253d4f7fef967436a39da14f5a65e66d5a4b407be355d41"),
            ModelFile("Encoder_v2.mlmodelc/analytics/coremldata.bin", 243, "af98d71151609799efbbffc00112fcba4bd91adf0b01135a982c574e91822f9c"),
            ModelFile("Encoder_v2.mlmodelc/coremldata.bin", 478, "70628bd4fd25fb554cc0cebc31356723930c885480132bf3ecd1b5dbe71dd0a2"),
            ModelFile("Encoder_v2.mlmodelc/model.mil", 1_002_653, "abc621390840dd064e6833dc098101706621e47e17119ead904f8c383211dd1d"),
            ModelFile("Encoder_v2.mlmodelc/weights/weight.bin", 594_211_328, "8d2c79e15a4545e08fe3a21fe741e42b8bf24329db81de8fdfacd92388ea5a66"),
            ModelFile("JointDecisionv3.mlmodelc/analytics/coremldata.bin", 243, "26def4bf73dd56d29dee21c8ef97cb8969e62f6120ed1adc91e46828e2737b6c"),
            ModelFile("JointDecisionv3.mlmodelc/coremldata.bin", 521, "f5fc08b741400f0088492c9e839418b1e18522f19cba28d361dd030c5f398342"),
            ModelFile("JointDecisionv3.mlmodelc/metadata.json", 3453, "d9307211b9a37e0f0ac260c7660b1571a3de25841035cfdf9b58fd40425f890f"),
            ModelFile("JointDecisionv3.mlmodelc/model.mil", 11775, "be60732943389a047175111a83f8839f3eb39d4803adafa828a0871b2f39818d"),
            ModelFile("JointDecisionv3.mlmodelc/weights/weight.bin", 12_642_764, "4e0e63d840032f7f07ddb1d64446051166281e5491bf22da8a945c41f6eedb3e"),
            ModelFile("Preprocessor.mlmodelc/analytics/coremldata.bin", 243, "c9beeb989c8d66f8be11df59bc6df277ec76cee404f6865b46243835ef562f6d"),
            ModelFile("Preprocessor.mlmodelc/coremldata.bin", 486, "dbde3f2300842c1fd51ef3ff948a0bcffe65ffd2dca10707f2509f32c1d65b1d"),
            ModelFile("Preprocessor.mlmodelc/metadata.json", 2841, "2a98699e22d279dd37fa1d238aeb1c6db1df0d6fad687775324157689d8f3acf"),
            ModelFile("Preprocessor.mlmodelc/model.mil", 28181, "4b8518a956450fec57f06c2a21bdffc26973f7f1fa6842fb38fe917f896b6b93"),
            ModelFile("Preprocessor.mlmodelc/weights/weight.bin", 491_072, "129b76e3aeafa8afa3ea76d995b964b145fe83700d579f6ff42c4c38fa0968ea"),
            ModelFile("parakeet_vocab.json", 151_122, "7ec60e05f1b24480736ec0eed40900f4626bce1fa9a60fd700ec7e2a59198735"),
        ])

    /// int8 CPU engine (`CTstt`, mmap'd weights); runs in background and on 4–8+ GB iPhones.
    public static let cohereNano = OnDeviceModelSpec(
        id: cohereNanoId, label: "Cohere Transcribe 2.0 Nano", builtIn: false, foregroundOnly: false,
        totalBytes: 445_565_308, minimumRamBytes: 0,
        repo: "CohereLabs/cohere-transcribe-2.0-nano", revision: "d99838e261282b5198596c33d7a106ca66230ff0",
        baseURL: "https://tinycloud-models.sam-335.workers.dev/cohere-transcribe-2.0-nano/v1",
        manifest: [
            ModelFile("cohere_nano.q8.tstt", 445_565_308, "f0a4de440b240bf4703122749826814f3f21194d1568dac0f14887fcc48762fe"),
        ])

    /// Every model, in picker order.
    public static let all: [OnDeviceModelSpec] = [cohereNano, appleSpeech, parakeet]

    public static func spec(_ id: String) -> OnDeviceModelSpec? { all.first { $0.id == id } }

    /// The models this phone can run, in picker order. Apple Speech is always one of them.
    public static func eligible(ramBytes: UInt64 = ProcessInfo.processInfo.physicalMemory) -> [OnDeviceModelSpec] {
        all.filter { $0.eligible(ramBytes: ramBytes) }
    }

    /// The `engine` the status and a note's sidecar report for a model.
    public static func engine(for id: String) -> String {
        switch id {
        case parakeetId: return "parakeet"
        case cohereNanoId: return "cohere"
        default: return "apple-speech"
        }
    }
}
