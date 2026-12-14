import CryptoKit
import XCTest
@testable import ExoStt

final class ModelStoreTests: XCTestCase {
    /// Serves each manifest file's bytes in small chunks, or holds a transfer until it is cancelled.
    private final class FakeTransport: ModelDownloadTransport {
        final class FakeTask: ModelDownloadTask {
            private let lock = NSLock()
            private var onCancel: (() -> Void)?
            func setOnCancel(_ handler: @escaping () -> Void) { lock.withLock { onCancel = handler } }
            func cancel() {
                let handler = lock.withLock { () -> (() -> Void)? in defer { onCancel = nil }; return onCancel }
                handler?()
            }
        }

        var bodies: [String: Data] = [:]
        var holdPath: String?
        let held = DispatchSemaphore(value: 0)
        private let lock = NSLock()
        private var requested: [URL] = []

        var urls: [URL] { lock.withLock { requested } }

        func start(_ url: URL, receive: @escaping (Data) throws -> Void, finish: @escaping (Error?) -> Void) -> ModelDownloadTask {
            lock.withLock { requested.append(url) }
            let path = url.path.components(separatedBy: "/resolve/rev/").last ?? ""
            let task = FakeTask()
            if path == holdPath {
                task.setOnCancel { finish(ModelStoreError.cancelled) }
                held.signal()
                return task
            }
            let body = bodies[path] ?? Data()
            DispatchQueue.global().async {
                var offset = 0
                while offset < body.count {
                    let end = min(offset + 4096, body.count)
                    do { try receive(body.subdata(in: offset..<end)) } catch { finish(error); return }
                    offset = end
                }
                finish(nil)
            }
            return task
        }
    }

    private var root: URL!
    private var defaults: UserDefaults!
    private var transport: FakeTransport!
    private var spec: OnDeviceModelSpec!
    private let small = Data("{\"ok\":true}".utf8)
    private let weights = Data((0..<200_000).map { UInt8(truncatingIfNeeded: $0 &* 31) })

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("exo-stt-models-\(UUID().uuidString)", isDirectory: true)
        defaults = UserDefaults(suiteName: "exo-stt-tests-\(UUID().uuidString)")
        transport = FakeTransport()
        transport.bodies = ["config.json": small, "Encoder.mlmodelc/weights/weight.bin": weights]
        spec = makeSpec(id: "test-model", files: [("config.json", small), ("Encoder.mlmodelc/weights/weight.bin", weights)])
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: root)
    }

    private func makeSpec(id: String, files: [(String, Data)], minimumRam: UInt64 = 0) -> OnDeviceModelSpec {
        let manifest = files.map { ModelFile($0.0, Int64($0.1.count), ModelStore.hex(SHA256.hash(data: $0.1))) }
        return OnDeviceModelSpec(id: id, label: "Test", builtIn: false, foregroundOnly: false,
                                 totalBytes: manifest.reduce(0) { $0 + $1.bytes }, minimumRamBytes: minimumRam,
                                 repo: "test/repo", revision: "rev", manifest: manifest)
    }

    private func makeStore(specs extra: [OnDeviceModelSpec] = [], ram: UInt64 = 8_000_000_000) -> ModelStore {
        ModelStore(root: root, specs: [OnDeviceModelCatalog.appleSpeech, spec] + extra, ramBytes: ram,
                   defaults: defaults, transport: transport)
    }

    private func stagingFolders() -> [String] {
        ((try? FileManager.default.contentsOfDirectory(atPath: root.path)) ?? []).filter { $0.hasPrefix(".staging.") }
    }

    private func installed() -> URL { root.appendingPathComponent("test-model", isDirectory: true) }

    private func assertDownloadFails(_ store: ModelStore, _ check: (ModelStoreError) -> Bool,
                                     file: StaticString = #filePath, line: UInt = #line) async {
        do {
            try await store.download("test-model")
            XCTFail("the download succeeded", file: file, line: line)
        } catch let error as ModelStoreError {
            XCTAssertTrue(check(error), "unexpected \(error)", file: file, line: line)
        } catch {
            XCTFail("unexpected \(error)", file: file, line: line)
        }
    }

    // MARK: download

    func testAVerifiedDownloadIsMovedIntoPlaceWholeAndExcludedFromBackup() async throws {
        let store = makeStore()
        XCTAssertEqual(store.status("test-model").state, .absent)
        try await store.download("test-model")
        XCTAssertEqual(store.status("test-model"), LocalModelStatus(state: .ready, bytes: spec.totalBytes, error: nil))
        XCTAssertEqual(try Data(contentsOf: installed().appendingPathComponent("Encoder.mlmodelc/weights/weight.bin")), weights)
        XCTAssertEqual(try Data(contentsOf: installed().appendingPathComponent("config.json")), small)
        XCTAssertTrue(stagingFolders().isEmpty)
        XCTAssertEqual(try root.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
        XCTAssertEqual(try store.verifiedDirectory("test-model"), installed())
        XCTAssertTrue(transport.urls.allSatisfy { $0.absoluteString.hasPrefix("https://huggingface.co/test/repo/resolve/rev/") })

        // A new store (the next launch) finds it ready without downloading again.
        let relaunched = makeStore()
        XCTAssertEqual(relaunched.status("test-model").state, .ready)
    }

    func testAFileThatDoesNotMatchItsChecksumIsRejectedAndNothingIsInstalled() async {
        var tampered = weights
        tampered[10] ^= 0xFF
        transport.bodies["Encoder.mlmodelc/weights/weight.bin"] = tampered
        let store = makeStore()
        await assertDownloadFails(store) { $0 == .hashMismatch("Encoder.mlmodelc/weights/weight.bin") }
        XCTAssertEqual(store.status("test-model").state, .failed)
        XCTAssertNotNil(store.status("test-model").error)
        XCTAssertFalse(FileManager.default.fileExists(atPath: installed().path))
        XCTAssertTrue(stagingFolders().isEmpty)
    }

    func testAStreamLongerThanTheManifestIsCutOffAtTheCap() async {
        transport.bodies["Encoder.mlmodelc/weights/weight.bin"] = weights + Data(count: 10_000)
        let store = makeStore()
        await assertDownloadFails(store) {
            $0 == .sizeExceeded(path: "Encoder.mlmodelc/weights/weight.bin", limit: Int64(self.weights.count))
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: installed().path))
        XCTAssertTrue(stagingFolders().isEmpty)
    }

    func testAShortStreamIsRejected() async {
        transport.bodies["config.json"] = small.dropLast()
        let store = makeStore()
        await assertDownloadFails(store) {
            if case .sizeMismatch(path: "config.json", _, _) = $0 { return true }
            return false
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: installed().path))
    }

    func testCancellingRemovesWhatTheDownloadWrote() async throws {
        transport.holdPath = "Encoder.mlmodelc/weights/weight.bin"
        let store = makeStore()
        let run = Task { try await store.download("test-model") }
        XCTAssertEqual(transport.held.wait(timeout: .now() + 5), .success)
        XCTAssertEqual(stagingFolders().count, 1)
        store.cancelDownload("test-model")
        do {
            try await run.value
            XCTFail("the download finished")
        } catch {
            XCTAssertEqual(error as? ModelStoreError, .cancelled)
        }
        XCTAssertEqual(store.status("test-model").state, .absent)
        XCTAssertTrue(stagingFolders().isEmpty)
        XCTAssertFalse(FileManager.default.fileExists(atPath: installed().path))
    }

    func testStagingLeftByAnEarlierRunIsRemovedAtStartup() throws {
        let fileManager = FileManager.default
        let stale = root.appendingPathComponent(".staging.\(UUID().uuidString)", isDirectory: true)
        try fileManager.createDirectory(at: stale, withIntermediateDirectories: true)
        try Data("partial".utf8).write(to: stale.appendingPathComponent("weight.bin"))
        let other = root.appendingPathComponent("keep", isDirectory: true)
        try fileManager.createDirectory(at: other, withIntermediateDirectories: true)
        _ = makeStore()
        XCTAssertTrue(stagingFolders().isEmpty)
        XCTAssertTrue(fileManager.fileExists(atPath: other.path))
    }

    func testAModelNotEligibleForThisPhoneIsNeitherDownloadedNorChosen() async throws {
        let big = makeSpec(id: "big-model", files: [("config.json", small)], minimumRam: 16_000_000_000)
        let store = makeStore(specs: [big])
        XCTAssertEqual(store.eligible.map(\.id), ["apple-speech", "test-model"])
        do {
            try await store.download("big-model")
            XCTFail("downloaded")
        } catch {
            XCTAssertEqual(error as? ModelStoreError, .unavailable("big-model"))
        }
        XCTAssertThrowsError(try store.select("big-model"))
        XCTAssertTrue(transport.urls.isEmpty)
    }

    // MARK: verification before loading

    func testALinkInsideAnInstalledModelIsRefusedBeforeLoading() async throws {
        let store = makeStore()
        try await store.download("test-model")
        let fileManager = FileManager.default
        let elsewhere = root.deletingLastPathComponent().appendingPathComponent("elsewhere-\(UUID().uuidString).json")
        try small.write(to: elsewhere)
        defer { try? fileManager.removeItem(at: elsewhere) }
        let config = installed().appendingPathComponent("config.json")
        try fileManager.removeItem(at: config)
        try fileManager.createSymbolicLink(at: config, withDestinationURL: elsewhere)
        XCTAssertThrowsError(try store.verifiedDirectory("test-model")) { error in
            XCTAssertEqual(error as? ModelStoreError, .symbolicLink("config.json"))
        }
    }

    func testALinkedModelFolderIsRefused() throws {
        let fileManager = FileManager.default
        let real = root.deletingLastPathComponent().appendingPathComponent("real-\(UUID().uuidString)", isDirectory: true)
        try fileManager.createDirectory(at: real.appendingPathComponent("Encoder.mlmodelc/weights"), withIntermediateDirectories: true)
        try small.write(to: real.appendingPathComponent("config.json"))
        try weights.write(to: real.appendingPathComponent("Encoder.mlmodelc/weights/weight.bin"))
        defer { try? fileManager.removeItem(at: real) }
        let store = makeStore()
        try fileManager.createSymbolicLink(at: installed(), withDestinationURL: real)
        XCTAssertThrowsError(try store.verify(spec, in: installed(), hashing: true))
    }

    func testAChangedFileIsRefusedBeforeLoading() async throws {
        let store = makeStore()
        try await store.download("test-model")
        var changed = weights
        changed[0] ^= 1
        try changed.write(to: installed().appendingPathComponent("Encoder.mlmodelc/weights/weight.bin"))
        XCTAssertThrowsError(try store.verifiedDirectory("test-model")) { error in
            XCTAssertEqual(error as? ModelStoreError, .hashMismatch("Encoder.mlmodelc/weights/weight.bin"))
        }
    }

    func testManifestPathsCannotLeaveTheModelFolder() {
        let folder = URL(fileURLWithPath: "/tmp/model")
        for path in ["../escape", "/etc/passwd", "a/../../b", "a//b", "", "./a"] {
            XCTAssertThrowsError(try ModelStore.resolve(path, in: folder), path)
        }
        XCTAssertEqual(try ModelStore.resolve("a/b.bin", in: folder).path, "/tmp/model/a/b.bin")
    }

    // MARK: redirects

    func testDownloadsGoOnlyToAllowedHostsOverHTTPS() {
        let allowed = ["https://huggingface.co/x", "https://hf.co/x", "https://cdn-lfs.huggingface.co/x",
                       "https://cas-bridge.xethub.hf.co/x", "https://CDN-LFS-US-1.HF.CO/x",
                       "https://tinycloud-models.sam-335.workers.dev/cohere-transcribe-2.0-nano/v1/cohere_nano.q8.tstt"]
        for url in allowed { XCTAssertTrue(DownloadRedirectPolicy.allows(URL(string: url), redirectCount: 1), url) }
        let refused = ["http://huggingface.co/x", "https://huggingface.co.example.com/x", "https://nothf.co/x",
                       "https://other.workers.dev/x", "https://sub.tinycloud-models.sam-335.workers.dev/x",
                       "https://example.com/huggingface.co", "ftp://hf.co/x", "https://hf.co.evil/x"]
        for url in refused { XCTAssertFalse(DownloadRedirectPolicy.allows(URL(string: url), redirectCount: 1), url) }
        XCTAssertTrue(DownloadRedirectPolicy.allows(URL(string: "https://hf.co/x"), redirectCount: 5))
        XCTAssertFalse(DownloadRedirectPolicy.allows(URL(string: "https://hf.co/x"), redirectCount: 6))
        XCTAssertFalse(DownloadRedirectPolicy.allows(nil, redirectCount: 0))
    }

    func testRedirectedRequestsCarryNoCredentialsOrCookies() {
        var request = URLRequest(url: URL(string: "https://cdn-lfs.hf.co/x")!)
        request.setValue("Bearer secret", forHTTPHeaderField: "Authorization")
        request.setValue("session=1", forHTTPHeaderField: "Cookie")
        request.setValue("Basic x", forHTTPHeaderField: "Proxy-Authorization")
        request.setValue("bytes=0-", forHTTPHeaderField: "Range")
        let sanitized = DownloadRedirectPolicy.sanitized(request)
        XCTAssertNil(sanitized.value(forHTTPHeaderField: "Authorization"))
        XCTAssertNil(sanitized.value(forHTTPHeaderField: "Cookie"))
        XCTAssertNil(sanitized.value(forHTTPHeaderField: "Proxy-Authorization"))
        XCTAssertEqual(sanitized.value(forHTTPHeaderField: "Range"), "bytes=0-")
        XCTAssertFalse(sanitized.httpShouldHandleCookies)
    }

    // MARK: selection and removal

    func testTheChoiceIsKeptAndFallsBackToAppleSpeech() async throws {
        let store = makeStore()
        XCTAssertEqual(store.selectedModelId, "apple-speech")
        let before = store.generation
        try store.select("test-model")
        XCTAssertEqual(store.selectedModelId, "test-model")
        XCTAssertEqual(defaults.string(forKey: "exo.stt.selectedModel"), "test-model")
        XCTAssertGreaterThan(store.generation, before)

        // The same choice on a phone that cannot run it falls back to Apple Speech.
        let smallPhone = ModelStore(root: root, specs: [OnDeviceModelCatalog.appleSpeech,
                                                        makeSpec(id: "test-model", files: [("config.json", small)], minimumRam: 16_000_000_000)],
                                    ramBytes: 4_000_000_000, defaults: defaults, transport: transport)
        XCTAssertEqual(smallPhone.selectedModelId, "apple-speech")

        defaults.set("cohere-transcribe-2.0", forKey: "exo.stt.selectedModel")
        XCTAssertEqual(store.selectedModelId, "apple-speech")
        XCTAssertThrowsError(try store.select("nope"))
    }

    func testRemovingTheChosenModelChoosesAppleSpeech() async throws {
        let store = makeStore()
        try await store.download("test-model")
        try store.select("test-model")
        let before = store.generation
        try store.delete("test-model")
        XCTAssertEqual(store.selectedModelId, "apple-speech")
        XCTAssertEqual(store.status("test-model").state, .absent)
        XCTAssertFalse(FileManager.default.fileExists(atPath: installed().path))
        XCTAssertGreaterThan(store.generation, before)
    }

    func testCatalogDefaultsToCohereNanoAndSwitchesToAppleSpeechOnDelete() throws {
        let store = ModelStore(root: root, specs: [OnDeviceModelCatalog.cohereNano, OnDeviceModelCatalog.appleSpeech],
                               ramBytes: 4_000_000_000, defaults: defaults, transport: transport)
        XCTAssertEqual(store.selectedModelId, OnDeviceModelCatalog.cohereNanoId)
        try store.select(OnDeviceModelCatalog.cohereNanoId)
        try store.delete(OnDeviceModelCatalog.cohereNanoId)
        XCTAssertEqual(store.selectedModelId, OnDeviceModelCatalog.appleSpeechId)
    }

    func testAppleSpeechCannotBeRemovedOrDownloaded() async {
        let store = makeStore()
        XCTAssertThrowsError(try store.delete("apple-speech")) { error in
            XCTAssertEqual(error as? ModelStoreError, .builtIn("apple-speech"))
        }
        do {
            try await store.download("apple-speech")
            XCTFail("downloaded")
        } catch {
            XCTAssertEqual(error as? ModelStoreError, .builtIn("apple-speech"))
        }
    }

    // MARK: legacy cleanup at launch

    func testOnlyTheLegacyModelFoldersAreRemoved() throws {
        let fileManager = FileManager.default
        let support = root.appendingPathComponent("support", isDirectory: true)
        let models = support.appendingPathComponent("models", isDirectory: true)
        for name in ["parakeet-tdt-0.6b-v3-int8", "parakeet-tdt-110m-en-int8", "diarization", "unrelated"] {
            try fileManager.createDirectory(at: models.appendingPathComponent(name), withIntermediateDirectories: true)
            try Data("x".utf8).write(to: models.appendingPathComponent(name).appendingPathComponent("model.onnx"))
        }
        // A link named like a legacy folder is left alone, and what it points to is never touched.
        let target = support.appendingPathComponent("elsewhere", isDirectory: true)
        try fileManager.createDirectory(at: target, withIntermediateDirectories: true)
        try Data("keep".utf8).write(to: target.appendingPathComponent("keep.bin"))
        try fileManager.createSymbolicLink(at: models.appendingPathComponent("silero-vad"), withDestinationURL: target)
        let current = support.appendingPathComponent("exo-stt-models/parakeet-tdt-0.6b-v3-coreml", isDirectory: true)
        try fileManager.createDirectory(at: current, withIntermediateDirectories: true)
        try Data("weights".utf8).write(to: current.appendingPathComponent("weight.bin"))

        XCTAssertEqual(Set(ExoSttBootstrap.legacyModelDirectories(applicationSupport: support).map(\.lastPathComponent)),
                       ["parakeet-tdt-0.6b-v3-int8", "parakeet-tdt-110m-en-int8", "diarization"])
        ExoSttBootstrap.removeLegacyModels(applicationSupport: support)

        let left = try fileManager.contentsOfDirectory(atPath: models.path).sorted()
        XCTAssertEqual(left, ["silero-vad", "unrelated"])
        XCTAssertTrue(ModelStore.isSymbolicLink(models.appendingPathComponent("silero-vad")))
        XCTAssertTrue(fileManager.fileExists(atPath: target.appendingPathComponent("keep.bin").path))
        XCTAssertTrue(fileManager.fileExists(atPath: current.appendingPathComponent("weight.bin").path))
    }

    func testTheEmptyLegacyFolderIsRemovedButALinkedOneIsNot() throws {
        let fileManager = FileManager.default
        let support = root.appendingPathComponent("support", isDirectory: true)
        let models = support.appendingPathComponent("models", isDirectory: true)
        try fileManager.createDirectory(at: models.appendingPathComponent("silero-vad"), withIntermediateDirectories: true)
        ExoSttBootstrap.removeLegacyModels(applicationSupport: support)
        XCTAssertFalse(fileManager.fileExists(atPath: models.path))

        let other = root.appendingPathComponent("other-support", isDirectory: true)
        let target = root.appendingPathComponent("linked-models", isDirectory: true)
        try fileManager.createDirectory(at: target.appendingPathComponent("diarization"), withIntermediateDirectories: true)
        try fileManager.createDirectory(at: other, withIntermediateDirectories: true)
        try fileManager.createSymbolicLink(at: other.appendingPathComponent("models"), withDestinationURL: target)
        XCTAssertTrue(ExoSttBootstrap.legacyModelDirectories(applicationSupport: other).isEmpty)
        ExoSttBootstrap.removeLegacyModels(applicationSupport: other)
        XCTAssertTrue(fileManager.fileExists(atPath: target.appendingPathComponent("diarization").path))
    }
}
