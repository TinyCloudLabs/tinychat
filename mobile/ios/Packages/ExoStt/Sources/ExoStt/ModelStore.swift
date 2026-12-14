import CryptoKit
import Foundation

/// A downloadable model's state on this phone, as `status().models[].state` reports it.
public enum LocalModelState: String, Sendable {
    case absent, downloading, verifying, ready, failed
}

public struct LocalModelStatus: Equatable, Sendable {
    public var state: LocalModelState
    public var bytes: Int64
    public var error: String?

    public static let absent = LocalModelStatus(state: .absent, bytes: 0, error: nil)
}

public enum ModelStoreError: Error, Equatable, CustomStringConvertible {
    case unavailable(String)
    case builtIn(String)
    case cancelled
    case badPath(String)
    case symbolicLink(String)
    case notRegularFile(String)
    case sizeMismatch(path: String, expected: Int64, actual: Int64)
    case sizeExceeded(path: String, limit: Int64)
    case hashMismatch(String)
    case httpStatus(Int)
    case redirectRefused
    case missing(String)

    public var description: String {
        switch self {
        case .unavailable(let id): return "\(id) is not available on this iPhone"
        case .builtIn(let id): return "\(id) is built in"
        case .cancelled: return "The download was cancelled"
        case .badPath(let path): return "Unexpected path \(path)"
        case .symbolicLink(let path): return "\(path) is a link"
        case .notRegularFile(let path): return "\(path) is not a file"
        case .sizeMismatch(let path, let expected, let actual): return "\(path) is \(actual) bytes, expected \(expected)"
        case .sizeExceeded(let path, let limit): return "\(path) is larger than \(limit) bytes"
        case .hashMismatch(let path): return "\(path) did not match its checksum"
        case .httpStatus(let code): return "The server answered \(code)"
        case .redirectRefused: return "The download was redirected somewhere unexpected"
        case .missing(let path): return "\(path) is missing"
        }
    }
}

/// Streams one URL. `receive` gets each chunk in order on one serial queue and throws to stop the transfer;
/// `finish` runs once, with nil when every byte arrived.
protocol ModelDownloadTransport: AnyObject {
    func start(_ url: URL, receive: @escaping (Data) throws -> Void, finish: @escaping (Error?) -> Void) -> ModelDownloadTask
}

protocol ModelDownloadTask: AnyObject {
    func cancel()
}

/// Where model downloads may go: HTTPS on Hugging Face's own hosts only, at most five redirects, and nothing
/// that identifies the user (no cookies, no auth headers).
enum DownloadRedirectPolicy {
    static let maxRedirects = 5
    static let allowedDomains = ["huggingface.co", "hf.co"]
    static let allowedExactHosts = ["tinycloud-models.sam-335.workers.dev"]

    static func isAllowedHost(_ host: String?) -> Bool {
        guard let host = host?.lowercased(), !host.isEmpty else { return false }
        if allowedExactHosts.contains(host) { return true }
        return allowedDomains.contains { host == $0 || host.hasSuffix("." + $0) }
    }

    static func allows(_ url: URL?, redirectCount: Int) -> Bool {
        guard let url, url.scheme?.lowercased() == "https", redirectCount <= maxRedirects else { return false }
        return isAllowedHost(url.host)
    }

    /// The request without credentials or cookies.
    static func sanitized(_ request: URLRequest) -> URLRequest {
        var request = request
        request.httpShouldHandleCookies = false
        for header in ["Authorization", "Proxy-Authorization", "Cookie"] {
            request.setValue(nil, forHTTPHeaderField: header)
        }
        return request
    }
}

/// The real transport: an ephemeral `URLSession` (no cookies, no cache, no credentials) whose data delegate hands
/// every chunk straight to `receive`, which writes it to disk: nothing is held in memory beyond one chunk.
final class URLSessionModelTransport: NSObject, ModelDownloadTransport, URLSessionDataDelegate {
    private final class Transfer: ModelDownloadTask {
        let receive: (Data) throws -> Void
        let finish: (Error?) -> Void
        weak var task: URLSessionDataTask?
        var redirects = 0
        var failure: Error?

        init(receive: @escaping (Data) throws -> Void, finish: @escaping (Error?) -> Void) {
            self.receive = receive
            self.finish = finish
        }

        func cancel() { task?.cancel() }
    }

    private let lock = NSLock()
    private var transfers: [Int: Transfer] = [:]
    private lazy var session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.httpCookieAcceptPolicy = .never
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.allowsConstrainedNetworkAccess = false
        configuration.timeoutIntervalForRequest = 60
        configuration.timeoutIntervalForResource = 6 * 60 * 60
        let queue = OperationQueue()
        queue.maxConcurrentOperationCount = 1
        queue.name = "xyz.tinycloud.exo.stt.download"
        return URLSession(configuration: configuration, delegate: self, delegateQueue: queue)
    }()

    func start(_ url: URL, receive: @escaping (Data) throws -> Void, finish: @escaping (Error?) -> Void) -> ModelDownloadTask {
        let transfer = Transfer(receive: receive, finish: finish)
        guard DownloadRedirectPolicy.allows(url, redirectCount: 0) else {
            DispatchQueue.global(qos: .utility).async { finish(ModelStoreError.redirectRefused) }
            return transfer
        }
        let task = session.dataTask(with: DownloadRedirectPolicy.sanitized(URLRequest(url: url)))
        transfer.task = task
        lock.withLock { transfers[task.taskIdentifier] = transfer }
        task.resume()
        return transfer
    }

    private func transfer(_ task: URLSessionTask) -> Transfer? {
        lock.withLock { transfers[task.taskIdentifier] }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        guard let transfer = transfer(task) else { completionHandler(nil); return }
        transfer.redirects += 1
        guard DownloadRedirectPolicy.allows(request.url, redirectCount: transfer.redirects) else {
            transfer.failure = ModelStoreError.redirectRefused
            completionHandler(nil)
            task.cancel()
            return
        }
        completionHandler(DownloadRedirectPolicy.sanitized(request))
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void) {
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        var failure: ModelStoreError?
        if !(200...299).contains(status) {
            failure = .httpStatus(status)
        } else if !DownloadRedirectPolicy.allows(response.url, redirectCount: 0) {
            failure = .redirectRefused
        }
        if let failure {
            transfer(dataTask)?.failure = failure
            completionHandler(.cancel)
            return
        }
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard let transfer = transfer(dataTask), transfer.failure == nil else { return }
        do {
            try transfer.receive(data)
        } catch {
            transfer.failure = error
            dataTask.cancel()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let transfer = lock.withLock({ transfers.removeValue(forKey: task.taskIdentifier) }) else { return }
        if let failure = transfer.failure {
            transfer.finish(failure)
        } else if let error {
            transfer.finish((error as? URLError)?.code == .cancelled ? ModelStoreError.cancelled : error)
        } else {
            transfer.finish(nil)
        }
    }
}

/// The downloadable local models on this phone, under `Application Support/exo-stt-models/<model-id>/` (excluded
/// from backup). A download streams every manifest file into a fresh `.staging.<uuid>` folder, capping each file at
/// its pinned size and hashing it as it arrives; the whole folder is then checked again from disk (sizes, SHA-256,
/// no links) and only then moved into place in one rename. Loading a model checks its folder the same way first.
/// Also holds which model transcribes (`exo.stt.selectedModel`), falling back to Apple Speech.
public final class ModelStore {
    public static let selectedModelKey = "exo.stt.selectedModel"
    static let stagingPrefix = ".staging."
    private static let chunkBytes = 1 << 20

    let root: URL
    let specs: [OnDeviceModelSpec]
    let ramBytes: UInt64
    private let defaults: UserDefaults
    private let transport: ModelDownloadTransport
    private let fileManager = FileManager.default

    private final class Download {
        var cancelled = false
        var task: ModelDownloadTask?
        var run: Task<Void, Error>?
    }

    private let lock = NSLock()
    private var statuses: [String: LocalModelStatus] = [:]
    private var downloads: [String: Download] = [:]
    private var lastPercent: [String: Int] = [:]
    private var storedGeneration = 0
    /// Called (on any thread) when a model's state, its downloaded bytes (by whole percent) or the selection changed.
    public var onChanged: (() -> Void)?

    public static let shared = ModelStore(
        root: FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("exo-stt-models", isDirectory: true))

    init(root: URL, specs: [OnDeviceModelSpec] = OnDeviceModelCatalog.all,
         ramBytes: UInt64 = ProcessInfo.processInfo.physicalMemory,
         defaults: UserDefaults = .standard, transport: ModelDownloadTransport = URLSessionModelTransport()) {
        self.root = root
        self.specs = specs
        self.ramBytes = ramBytes
        self.defaults = defaults
        self.transport = transport
        prepareRoot()
        for spec in specs where !spec.builtIn {
            statuses[spec.id] = (try? verify(spec, in: directory(for: spec.id), hashing: false)) != nil
                ? LocalModelStatus(state: .ready, bytes: spec.totalBytes, error: nil) : .absent
        }
    }

    // MARK: models and selection

    /// The models this phone can run, in picker order.
    public var eligible: [OnDeviceModelSpec] { specs.filter { $0.eligible(ramBytes: ramBytes) } }

    public func spec(_ id: String) -> OnDeviceModelSpec? { specs.first { $0.id == id } }

    private func eligibleSpec(_ id: String) -> OnDeviceModelSpec? {
        guard let spec = spec(id), spec.eligible(ramBytes: ramBytes) else { return nil }
        return spec
    }

    /// The state of a downloadable model; built-in models report `.absent` here (their state is the OS's).
    public func status(_ id: String) -> LocalModelStatus {
        lock.withLock { statuses[id] ?? .absent }
    }

    /// Moves on with every change of selection and every removal, so a running pass knows to reload.
    public var generation: Int { lock.withLock { storedGeneration } }

    /// The model that transcribes: the stored choice while this phone can run it, else Cohere Nano (or Apple Speech).
    public var selectedModelId: String {
        if let stored = defaults.string(forKey: Self.selectedModelKey), eligibleSpec(stored) != nil { return stored }
        if eligibleSpec(OnDeviceModelCatalog.cohereNanoId) != nil { return OnDeviceModelCatalog.cohereNanoId }
        return OnDeviceModelCatalog.appleSpeechId
    }

    /// Persists the choice. Throws `unavailable` for a model this phone cannot run. Never starts a download.
    public func select(_ id: String) throws {
        guard eligibleSpec(id) != nil else { throw ModelStoreError.unavailable(id) }
        let changed = selectedModelId != id
        defaults.set(id, forKey: Self.selectedModelKey)
        if changed {
            lock.withLock { storedGeneration += 1 }
            onChanged?()
        }
    }

    // MARK: download

    /// Downloads and verifies a model, joining a download of it already running. Returns once it is ready.
    public func download(_ id: String) async throws {
        guard let spec = eligibleSpec(id) else { throw ModelStoreError.unavailable(id) }
        guard !spec.builtIn else { throw ModelStoreError.builtIn(id) }
        let run = lock.withLock { () -> Task<Void, Error> in
            if let existing = downloads[id]?.run { return existing }
            let download = Download()
            let run = Task.detached(priority: .utility) { [self] in try await perform(spec, download) }
            download.run = run
            downloads[id] = download
            return run
        }
        try await run.value
    }

    /// Stops a running download of `id` (or of every model with nil) and removes what it had written.
    public func cancelDownload(_ id: String? = nil) {
        let targets = lock.withLock { () -> [Download] in
            let matching = downloads.filter { id == nil || $0.key == id }.map(\.value)
            for download in matching { download.cancelled = true }
            return matching
        }
        for download in targets { download.task?.cancel() }
    }

    private func perform(_ spec: OnDeviceModelSpec, _ download: Download) async throws {
        defer { lock.withLock { downloads[spec.id] = nil } }
        if (try? verify(spec, in: directory(for: spec.id), hashing: false)) != nil {
            setStatus(spec.id, LocalModelStatus(state: .ready, bytes: spec.totalBytes, error: nil))
            return
        }
        let staging = root.appendingPathComponent(Self.stagingPrefix + UUID().uuidString, isDirectory: true)
        setStatus(spec.id, LocalModelStatus(state: .downloading, bytes: 0, error: nil))
        do {
            try prepareRootOrThrow()
            try fileManager.createDirectory(at: staging, withIntermediateDirectories: false)
            var done: Int64 = 0
            for file in spec.manifest {
                try checkCancelled(download)
                try await fetch(file, of: spec, into: staging, download: download) { written in
                    self.progress(spec, bytes: done + written)
                }
                done += file.bytes
            }
            try checkCancelled(download)
            setStatus(spec.id, LocalModelStatus(state: .verifying, bytes: spec.totalBytes, error: nil))
            try verify(spec, in: staging, hashing: true)
            try checkCancelled(download)
            try install(staging, as: spec.id)
            setStatus(spec.id, LocalModelStatus(state: .ready, bytes: spec.totalBytes, error: nil))
        } catch {
            try? removeEntry(staging)
            let cancelled = lock.withLock { download.cancelled } || (error as? ModelStoreError) == .cancelled
            if cancelled {
                setStatus(spec.id, .absent)
                throw ModelStoreError.cancelled
            }
            NSLog("ExoStt model download failed id=%@ error=%@", spec.id, String(describing: error))
            setStatus(spec.id, LocalModelStatus(state: .failed, bytes: 0, error: String(describing: error)))
            throw error
        }
    }

    private func checkCancelled(_ download: Download) throws {
        if lock.withLock({ download.cancelled }) { throw ModelStoreError.cancelled }
    }

    /// Streams one manifest file to `staging/<path>`: written as it arrives, never past its pinned size, hashed on the way.
    private func fetch(_ file: ModelFile, of spec: OnDeviceModelSpec, into staging: URL, download: Download,
                       progress: @escaping (Int64) -> Void) async throws {
        let destination = try Self.resolve(file.path, in: staging)
        try fileManager.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
        guard fileManager.createFile(atPath: destination.path, contents: nil) else { throw ModelStoreError.missing(file.path) }
        let handle = try FileHandle(forWritingTo: destination)
        defer { try? handle.close() }
        var hasher = SHA256()
        var written: Int64 = 0
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            let task = transport.start(spec.url(for: file), receive: { data in
                written += Int64(data.count)
                guard written <= file.bytes else { throw ModelStoreError.sizeExceeded(path: file.path, limit: file.bytes) }
                hasher.update(data: data)
                try handle.write(contentsOf: data)
                progress(written)
            }, finish: { error in
                if let error { continuation.resume(throwing: error) } else { continuation.resume() }
            })
            let cancelledAlready = lock.withLock { () -> Bool in
                download.task = task
                return download.cancelled
            }
            if cancelledAlready { task.cancel() }
        }
        lock.withLock { download.task = nil }
        guard written == file.bytes else {
            throw ModelStoreError.sizeMismatch(path: file.path, expected: file.bytes, actual: written)
        }
        guard Self.hex(hasher.finalize()) == file.sha256 else { throw ModelStoreError.hashMismatch(file.path) }
    }

    private func progress(_ spec: OnDeviceModelSpec, bytes: Int64) {
        let percent = spec.totalBytes > 0 ? Int(bytes * 100 / spec.totalBytes) : 0
        let changed = lock.withLock { () -> Bool in
            guard statuses[spec.id]?.state == .downloading else { return false }
            statuses[spec.id]?.bytes = bytes
            guard lastPercent[spec.id] != percent else { return false }
            lastPercent[spec.id] = percent
            return true
        }
        if changed { onChanged?() }
    }

    private func setStatus(_ id: String, _ status: LocalModelStatus) {
        lock.withLock {
            statuses[id] = status
            lastPercent[id] = nil
        }
        onChanged?()
    }

    /// Moves a verified staging folder into place in one rename (replacing an older install the same way).
    private func install(_ staging: URL, as id: String) throws {
        let destination = directory(for: id)
        if Self.isSymbolicLink(destination) { try fileManager.removeItem(at: destination) }
        if fileManager.fileExists(atPath: destination.path) {
            _ = try fileManager.replaceItemAt(destination, withItemAt: staging)
        } else {
            try fileManager.moveItem(at: staging, to: destination)
        }
        Self.excludeFromBackup(destination)
    }

    // MARK: delete

    /// Removes a downloaded model. Built-in models cannot be removed. If it was the chosen model, Apple Speech is chosen.
    public func delete(_ id: String) throws {
        guard let spec = spec(id) else { throw ModelStoreError.unavailable(id) }
        guard !spec.builtIn else { throw ModelStoreError.builtIn(id) }
        cancelDownload(id)
        try removeEntry(directory(for: id))
        if defaults.string(forKey: Self.selectedModelKey) == id {
            defaults.set(OnDeviceModelCatalog.appleSpeechId, forKey: Self.selectedModelKey)
        }
        lock.withLock { storedGeneration += 1 }
        setStatus(id, .absent)
    }

    /// A downloaded model failed its check before loading: removed, and shown as failed.
    func markBroken(_ id: String, error: Error) {
        try? removeEntry(directory(for: id))
        lock.withLock { storedGeneration += 1 }
        setStatus(id, LocalModelStatus(state: .failed, bytes: 0, error: String(describing: error)))
    }

    // MARK: verification

    func directory(for id: String) -> URL { root.appendingPathComponent(id, isDirectory: true) }

    /// The model's folder after checking every manifest file again (size, SHA-256, no links): call before loading it.
    public func verifiedDirectory(_ id: String) throws -> URL {
        guard let spec = eligibleSpec(id), !spec.builtIn else { throw ModelStoreError.unavailable(id) }
        let folder = directory(for: id)
        try verify(spec, in: folder, hashing: true)
        return folder
    }

    /// Checks a model folder against its manifest: the folder and every file (and every folder on the way to it)
    /// are real, not links; each file has its exact size and, when `hashing`, its SHA-256, read from disk a
    /// megabyte at a time; no link anywhere inside.
    func verify(_ spec: OnDeviceModelSpec, in folder: URL, hashing: Bool) throws {
        guard !Self.isSymbolicLink(root), !Self.isSymbolicLink(folder) else { throw ModelStoreError.symbolicLink(folder.lastPathComponent) }
        var isDirectory: ObjCBool = false
        guard fileManager.fileExists(atPath: folder.path, isDirectory: &isDirectory), isDirectory.boolValue else {
            throw ModelStoreError.missing(folder.lastPathComponent)
        }
        if let enumerator = fileManager.enumerator(at: folder, includingPropertiesForKeys: [.isSymbolicLinkKey],
                                                   options: [], errorHandler: nil) {
            for case let url as URL in enumerator where Self.isSymbolicLink(url) {
                throw ModelStoreError.symbolicLink(url.lastPathComponent)
            }
        }
        for file in spec.manifest {
            let url = try Self.resolve(file.path, in: folder)
            var walked = folder
            for component in file.path.split(separator: "/") {
                walked = walked.appendingPathComponent(String(component))
                if Self.isSymbolicLink(walked) { throw ModelStoreError.symbolicLink(file.path) }
            }
            guard let size = Self.regularFileSize(url) else {
                if fileManager.fileExists(atPath: url.path) { throw ModelStoreError.notRegularFile(file.path) }
                throw ModelStoreError.missing(file.path)
            }
            guard size == file.bytes else { throw ModelStoreError.sizeMismatch(path: file.path, expected: file.bytes, actual: size) }
            if hashing, try Self.sha256(of: url) != file.sha256 { throw ModelStoreError.hashMismatch(file.path) }
        }
    }

    /// `path` inside `folder`, refusing absolute paths and `..`.
    static func resolve(_ path: String, in folder: URL) throws -> URL {
        let components = path.split(separator: "/", omittingEmptySubsequences: false)
        guard !path.hasPrefix("/"), !components.isEmpty,
              components.allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." }) else { throw ModelStoreError.badPath(path) }
        return components.reduce(folder) { $0.appendingPathComponent(String($1)) }
    }

    static func sha256(of url: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        var hasher = SHA256()
        while true {
            let more = try autoreleasepool { () -> Bool in
                guard let chunk = try handle.read(upToCount: chunkBytes), !chunk.isEmpty else { return false }
                hasher.update(data: chunk)
                return true
            }
            if !more { break }
        }
        return hex(hasher.finalize())
    }

    static func hex(_ digest: SHA256.Digest) -> String {
        digest.map { String(format: "%02x", $0) }.joined()
    }

    /// Whether `url` itself is a symbolic link, without following it (`lstat`).
    static func isSymbolicLink(_ url: URL) -> Bool {
        var info = stat()
        guard lstat(url.path, &info) == 0 else { return false }
        return (info.st_mode & S_IFMT) == S_IFLNK
    }

    /// The size of a regular file (not following links); nil for anything else or nothing.
    static func regularFileSize(_ url: URL) -> Int64? {
        var info = stat()
        guard lstat(url.path, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG else { return nil }
        return Int64(info.st_size)
    }

    // MARK: files

    private func prepareRoot() {
        do { try prepareRootOrThrow() } catch { NSLog("ExoStt could not prepare the model folder: %@", String(describing: error)) }
        removeStaleStaging()
    }

    private func prepareRootOrThrow() throws {
        guard !Self.isSymbolicLink(root) else { throw ModelStoreError.symbolicLink(root.lastPathComponent) }
        try fileManager.createDirectory(at: root, withIntermediateDirectories: true)
        Self.excludeFromBackup(root)
    }

    /// Removes staging folders left by a download the app did not finish (it died or was killed meanwhile).
    func removeStaleStaging() {
        guard let entries = try? fileManager.contentsOfDirectory(atPath: root.path) else { return }
        let running = lock.withLock { !downloads.isEmpty }
        guard !running else { return }
        for name in entries where name.hasPrefix(Self.stagingPrefix) {
            try? removeEntry(root.appendingPathComponent(name))
        }
    }

    /// Removes a file or folder; a link is removed itself, never what it points to.
    private func removeEntry(_ url: URL) throws {
        if Self.isSymbolicLink(url) || fileManager.fileExists(atPath: url.path) {
            try fileManager.removeItem(at: url)
        }
    }

    private static func excludeFromBackup(_ url: URL) {
        var url = url
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? url.setResourceValues(values)
    }
}
