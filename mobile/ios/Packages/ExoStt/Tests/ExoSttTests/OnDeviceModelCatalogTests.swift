import XCTest
@testable import ExoStt

final class OnDeviceModelCatalogTests: XCTestCase {
    private let fourGB: UInt64 = 3_700_000_000
    private let sixGB: UInt64 = 5_600_000_000
    private let eightGB: UInt64 = 7_600_000_000

    func testAFourGigabytePhoneOffersCohereAndAppleSpeech() {
        XCTAssertEqual(OnDeviceModelCatalog.eligible(ramBytes: fourGB).map(\.id),
                       ["cohere-transcribe-2.0-nano", "apple-speech"])
    }

    func testASixGigabytePhoneAddsParakeet() {
        XCTAssertEqual(OnDeviceModelCatalog.eligible(ramBytes: sixGB).map(\.id),
                       ["cohere-transcribe-2.0-nano", "apple-speech", "parakeet-tdt-0.6b-v3-coreml"])
    }

    func testAnEightGigabytePhoneOffersAllThreeInPickerOrder() {
        XCTAssertEqual(OnDeviceModelCatalog.eligible(ramBytes: eightGB).map(\.id),
                       ["cohere-transcribe-2.0-nano", "apple-speech", "parakeet-tdt-0.6b-v3-coreml"])
    }

    func testTheThresholdsAreInclusive() {
        XCTAssertTrue(OnDeviceModelCatalog.parakeet.eligible(ramBytes: 5_500_000_000))
        XCTAssertFalse(OnDeviceModelCatalog.parakeet.eligible(ramBytes: 5_499_999_999))
        XCTAssertTrue(OnDeviceModelCatalog.cohereNano.eligible(ramBytes: fourGB))
        XCTAssertTrue(OnDeviceModelCatalog.cohereNano.eligible(ramBytes: 0))
    }

    func testTheTwoBillionParameterCohereIsNeverOffered() {
        for spec in OnDeviceModelCatalog.all {
            XCTAssertFalse(spec.id.contains("2b") || spec.repo.hasSuffix("cohere-transcribe-2.0-8bit"), spec.id)
        }
        XCTAssertEqual(OnDeviceModelCatalog.eligible(ramBytes: .max).count, 3)
    }

    func testFlagsAndSizes() {
        let apple = OnDeviceModelCatalog.appleSpeech
        XCTAssertTrue(apple.builtIn)
        XCTAssertFalse(apple.foregroundOnly)
        XCTAssertEqual(apple.totalBytes, 0)
        XCTAssertTrue(apple.manifest.isEmpty)

        let parakeet = OnDeviceModelCatalog.parakeet
        XCTAssertFalse(parakeet.builtIn)
        XCTAssertFalse(parakeet.foregroundOnly)
        XCTAssertEqual(parakeet.totalBytes, 632_169_729)
        XCTAssertEqual(parakeet.manifest.count, 20)

        let cohere = OnDeviceModelCatalog.cohereNano
        XCTAssertFalse(cohere.builtIn)
        XCTAssertFalse(cohere.foregroundOnly)
        XCTAssertEqual(cohere.totalBytes, 445_565_308)
        XCTAssertEqual(cohere.manifest.count, 1)
    }

    func testEveryManifestAddsUpToItsTotalAndPinsAFullHash() {
        for spec in OnDeviceModelCatalog.all {
            XCTAssertEqual(spec.manifest.reduce(0) { $0 + $1.bytes }, spec.totalBytes, spec.id)
            XCTAssertEqual(Set(spec.manifest.map(\.path)).count, spec.manifest.count, spec.id)
            for file in spec.manifest {
                XCTAssertEqual(file.sha256.count, 64, file.path)
                XCTAssertTrue(file.sha256.allSatisfy { "0123456789abcdef".contains($0) }, file.path)
                XCTAssertNoThrow(try ModelStore.resolve(file.path, in: URL(fileURLWithPath: "/tmp/x")), file.path)
            }
        }
    }

    func testDownloadURLsArePinnedToTheRevision() {
        let parakeet = OnDeviceModelCatalog.parakeet
        XCTAssertEqual(parakeet.url(for: parakeet.manifest[0]).absoluteString,
                       "https://huggingface.co/FluidInference/parakeet-tdt-0.6b-v3-coreml/resolve/7dd20fe6b1797d35f5e3307e8b1732d9a178edfe/Decoder.mlmodelc/analytics/coremldata.bin")
        let cohere = OnDeviceModelCatalog.cohereNano
        XCTAssertEqual(cohere.url(for: cohere.manifest[0]).absoluteString,
                       "https://tinycloud-models.sam-335.workers.dev/cohere-transcribe-2.0-nano/v1/cohere_nano.q8.tstt")
        for spec in OnDeviceModelCatalog.all {
            for file in spec.manifest { XCTAssertTrue(DownloadRedirectPolicy.allows(spec.url(for: file), redirectCount: 0)) }
        }
    }

    func testEngines() {
        XCTAssertEqual(OnDeviceModelCatalog.engine(for: "apple-speech"), "apple-speech")
        XCTAssertEqual(OnDeviceModelCatalog.engine(for: "parakeet-tdt-0.6b-v3-coreml"), "parakeet")
        XCTAssertEqual(OnDeviceModelCatalog.engine(for: "cohere-transcribe-2.0-nano"), "cohere")
    }
}
