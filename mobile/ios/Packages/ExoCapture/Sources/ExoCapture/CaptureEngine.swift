import AVFoundation
import CaptureCore
import Foundation
import OSLog
import UIKit

public enum CaptureResumeError: Error, LocalizedError {
    case failed
    public var code: String { "resume_failed" }
    public var errorDescription: String? { code }
}

private final class FinishBackgroundTask {
    private let lock = NSLock()
    private let log = Logger(subsystem: "xyz.tinycloud.exo", category: "capture")
    private var identifier: UIBackgroundTaskIdentifier = .invalid

    func begin() {
        identifier = UIApplication.shared.beginBackgroundTask(withName: "Finish voice note") { [self] in
            log.error("Voice-note finalization exceeded background time; recovery will retry on launch")
            end()
        }
    }

    func end() {
        lock.lock()
        let task = identifier
        identifier = .invalid
        lock.unlock()
        guard task != .invalid else { return }
        DispatchQueue.main.async { UIApplication.shared.endBackgroundTask(task) }
    }
}

public final class CaptureEngine {
    public static let shared = CaptureEngine()
    private let libraryReady = DispatchGroup()
    private var initializedLibrary: RecordingLibrary!
    public var library: RecordingLibrary {
        libraryReady.wait()
        return initializedLibrary
    }
    private let log = Logger(subsystem: "xyz.tinycloud.exo", category: "capture")
    private let stopSignposter = OSSignposter(subsystem: "xyz.tinycloud.exo", category: "capture.stop")
    private let engineQueue = DispatchQueue(label: "xyz.tinycloud.exo.capture.engine", qos: .userInitiated)
    private let engineQueueKey = DispatchSpecificKey<UInt8>()
    private let recovery = DispatchGroup()
    private var startedRecovery = false
    private var recoveringIDs: Set<String> = []
    private var audioEngine: AVAudioEngine?
    #if DEBUG && targetEnvironment(simulator)
    private var silentInput: SimulatorSilentInput?
    var debugInputEnvironment: [String: String]?
    var debugHardwareAcquisition: (() throws -> Void)?
    /// Test-root engines use a manually driven silent source (no timer); set true to run the real-time one.
    var debugRealTimeSilentInput = false
    #endif
    private let tapCallbacks = DispatchGroup()
    private let tapTimeLock = NSLock()
    private var lastTapEndSample: AVAudioFramePosition?
    private var lastTapAt: TimeInterval = 0
    private var tapDeliveryCount: UInt64 = 0
    private var firstAudioAt: Int64?
    private var captureStoppedAt: Int64?
    private var lowBatteryReported = false
    private let batteryLock = NSLock()
    private var batteryUnplugged = false
    private var batteryLevel: Float = -1
    private var observedTapDeliveryCount: UInt64 = 0
    private var consecutiveStalls = 0
    private var stallBackoffActive = false
    private var writer: AacAdtsWriter?
    private var stopInProgress = false
    private var pendingStopFinalizations = 0
    private var info: SessionInfo?
    private var intent = "stopped"
    private var availability = "available"
    private var reason: String?
    private var attempts = CaptureAttemptGate()
    private var generation: Int { attempts.generation }
    private let inputRouter = InputRouter()
    private var retryTimer: DispatchSourceTimer?
    private var backoff = CaptureBackoffSchedule()
    private var notificationPending = false
    private var graphActive = false
    private var pausedSince: Int64?
    private var pausedMs: Int64 = 0
    private var audioMs: Int64 = 0
    private var wallClock: CaptureClock = SystemCaptureClock()
    private var spans: [MissingAudioSpan] = []
    private var openSpan: MissingAudioSpan?
    private var lastLevel = Date.distantPast
    private var appActive = false
    private var zeroSince: Date?
    private var noSignalMs: Int64 = 0
    private var options = CaptureOptions()
    private var currentInput: [String: Any]?
    private var currentInputRate: Double?
    private var transitions: CaptureTransitionMachine?
    private var limitTimer: DispatchSourceTimer?
    private var lastDiskCheck = Date.distantPast
    private var observers: [UUID: (String, [String: Any], Bool) -> Void] = [:]
    private var retainedEvents: [(String, [String: Any])] = []
    #if DEBUG
    private var debugTesting = false
    private var debugSuppressTapDelivery = false
    private(set) var debugResetNotifications = 0
    private(set) var debugResumeNotices: [(id: String, epoch: Int, reason: String)] = []
    private(set) var debugSegmentOpenCount = 0
    var debugForeground: Bool?
    var debugActivationError: Error?
    var debugActivationAttempts = 0
    var debugBeforeAttach: (() -> Void)?
    var debugInputRoute: (id: String?, sampleRate: Double?)?
    var debugNow: (() -> TimeInterval)?
    var debugMuxWaitTimeout: TimeInterval?
    var debugMuxStallTimeout: TimeInterval?
    var debugMuxCeiling: TimeInterval?
    /// Receives the id, the backoff delay and the retry itself; the test decides when it runs.
    var debugScheduleTimedOutRetry: ((String, TimeInterval, @escaping () -> Void) -> Void)?
    var debugMuxWaitSeam: RecordingFinalizer.WaitSeam?
    var debugBeforeWriterFinish: (() -> Void)?
    var debugStopInputFailure = false
    #endif
    /// Recovery of one note runs at most once at a time: launch sweep, automatic retry and
    /// "Try again" all claim the id first. The mux itself runs outside the library's queue.
    private let recoveryClaimLock = NSLock()
    private var recoveryClaims = Set<String>()
    /// False only for the Debug-simulator synthetic source, which never acquires the recording
    /// session, applies a preferred input or deactivates a session it did not activate.
    private var usesHardwareSession: Bool {
        #if DEBUG && targetEnvironment(simulator)
        return (try? simulatorInputMode()) == .host
        #else
        return true
        #endif
    }
    #if DEBUG && targetEnvironment(simulator)
    private func simulatorInputMode() throws -> SimulatorSilentInput.Mode {
        try SimulatorSilentInput.mode(environment: debugInputEnvironment ?? ProcessInfo.processInfo.environment)
    }
    #endif
    private var hasInput: Bool {
        #if DEBUG && targetEnvironment(simulator)
        if silentInput != nil { return true }
        #endif
        return audioEngine != nil
    }
    private var inputRunning: Bool {
        #if DEBUG && targetEnvironment(simulator)
        if let silentInput { return silentInput.isRunning }
        #endif
        return audioEngine?.isRunning == true
    }
    private var isForeground: Bool {
        #if DEBUG
        if let debugForeground { return debugForeground }
        #endif
        if appActive { return true }
        if Thread.isMainThread { return MainActor.assumeIsolated { UIApplication.shared.applicationState == .active } }
        return false
    }
    private var retryNow: TimeInterval {
        #if DEBUG
        if let debugNow { return debugNow() }
        #endif
        return ProcessInfo.processInfo.systemUptime
    }

    private func onEngineQueue<T>(_ body: () throws -> T) rethrows -> T {
        if DispatchQueue.getSpecific(key: engineQueueKey) == 1 { return try body() }
        return try engineQueue.sync(execute: body)
    }

    fileprivate func updateBatterySnapshot(unplugged: Bool, level: Float) {
        batteryLock.lock()
        batteryUnplugged = unplugged
        batteryLevel = level
        batteryLock.unlock()
    }

    private func refreshBatteryFromMain() {
        DispatchQueue.main.async { [weak self] in
            UIDevice.current.isBatteryMonitoringEnabled = true
            self?.updateBatterySnapshot(
                unplugged: UIDevice.current.batteryState == .unplugged,
                level: UIDevice.current.batteryLevel
            )
        }
    }

    private init() {
        engineQueue.setSpecific(key: engineQueueKey, value: 1)
        // First on the engine queue, so capture commands and observer setup follow migration.
        // Library calls on other background queues wait on the same readiness barrier.
        engineQueue.async(group: libraryReady) { [self] in
            let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
                .appendingPathComponent("voice-notes", isDirectory: true)
            do {
                let library = try RecordingLibrary(root: base)
                let legacy = UserDefaults.standard.data(forKey: "exo.capture.defaults.v2")
                    .flatMap { try? JSONDecoder().decode(CaptureDefaults.self, from: $0) }
                try library.migrateLegacyAccount(legacy)
                initializedLibrary = library
            } catch { fatalError("Voice-note library unavailable: \(error)") }
        }
    }

    #if DEBUG
    init(testRoot: URL, clock: CaptureClock = SystemCaptureClock()) throws {
        engineQueue.setSpecific(key: engineQueueKey, value: 1)
        let library = try RecordingLibrary(root: testRoot)
        try library.migrateLegacyAccount(nil)
        initializedLibrary = library
        wallClock = clock
        debugTesting = true
    }
    var debugGraphActive: Bool { onEngineQueue { graphActive || inputRunning } }
    /// Stop finalizations (mux + commit) still running in the background. Tests drain this before
    /// deleting their root so a late completion cannot fail a different test.
    var debugPendingStopFinalizations: Int { onEngineQueue { pendingStopFinalizations } }
    #if targetEnvironment(simulator)
    var debugSilentInputRunning: Bool { onEngineQueue { silentInput?.isRunning == true } }
    func debugDeliverSilentTaps(_ buffers: Int = 1) { onEngineQueue { silentInput?.deliver(buffers: buffers) } }
    #endif
    var debugLimitTimerArmed: Bool { onEngineQueue { limitTimer != nil } }
    var debugRetryPending: Bool { onEngineQueue { retryTimer != nil } }
    var debugEpoch: Int { onEngineQueue { attempts.epoch } }
    func debugRetryTick() { onEngineQueue { retryTimer?.cancel(); retryTimer = nil; try? attemptResumeUnlocked(automatic: true) } }
    func debugStopEngineWithoutTransition() { onEngineQueue { stopInputWithoutBookkeeping() } }
    func debugWriterFailure(_ error: Error) { onEngineQueue { writerFailed(error) } }
    func debugAgeLastTap(by seconds: TimeInterval) {
        tapTimeLock.lock(); lastTapAt = retryNow - seconds; tapTimeLock.unlock()
    }
    func debugWatchdogTick() { onEngineQueue { checkDurationLimit() } }
    func debugDisableWatchdog() { onEngineQueue { limitTimer?.cancel(); limitTimer = nil } }
    func debugSuppressTaps() {
        tapTimeLock.lock(); debugSuppressTapDelivery = true; tapTimeLock.unlock()
    }
    func debugRecordDeliveredTap() {
        tapTimeLock.lock()
        tapDeliveryCount &+= 1
        lastTapAt = retryNow
        tapTimeLock.unlock()
    }
    func debugFirstAudio() throws {
        try onEngineQueue {
            guard let id = info?.id else { throw CaptureError.notRecording }
            tapTimeLock.lock(); defer { tapTimeLock.unlock() }
            guard firstAudioAt == nil else { return }
            let at = wallClock.nowMilliseconds()
            try library.appendJournal(id, ["e": "first_audio", "t": at, "a": Int64(0)])
            firstAudioAt = at
        }
    }
    func debugEnqueue(_ buffer: AVAudioPCMBuffer) throws {
        try onEngineQueue {
            guard let writer, intent == "recording" else { throw CaptureError.notRecording }
            writer.enqueue(buffer, generation: generation)
        }
    }
    #endif

    /// The single mux rule for Stop, launch recovery and "Try again".
    private func claimRecovery(_ id: String) -> Bool {
        recoveryClaimLock.lock(); defer { recoveryClaimLock.unlock() }
        return recoveryClaims.insert(id).inserted
    }

    private func releaseRecovery(_ id: String) {
        recoveryClaimLock.lock(); recoveryClaims.remove(id); recoveryClaimLock.unlock()
    }

    private func muxConfig() -> RecordingFinalizer.Config {
        var config = RecordingFinalizer.Config()
        #if DEBUG
        if let debugMuxWaitTimeout { config.waitTimeout = debugMuxWaitTimeout }
        if let debugMuxStallTimeout { config.stallTimeout = debugMuxStallTimeout }
        config.ceilingOverride = debugMuxCeiling
        if let debugMuxWaitSeam { config.seam = debugMuxWaitSeam }
        #endif
        return config
    }

    private func emitAutoStopped(id: String, reason: String, result: Result<[String: Any], Error>,
                                 maxDurationMs: Int64? = nil) {
        var data: [String: Any] = ["id": id, "reason": reason, "at": wallClock.nowMilliseconds()]
        if let maxDurationMs { data["maxDurationMs"] = maxDurationMs }
        switch result {
        case .success(let recording): data["recording"] = recording
        case .failure(let error):
            data["recording"] = NSNull()
            data["error"] = (error as? CaptureError)?.code ?? "finalization_failed"
        }
        emit("autoStopped", data, retained: true)
    }

    public func observe(_ body: @escaping (String, [String: Any], Bool) -> Void) -> UUID {
        let token = UUID()
        onEngineQueue { addObserver(token, body) }
        return token
    }

    public func observeAsync(_ body: @escaping (String, [String: Any], Bool) -> Void) -> UUID {
        let token = UUID()
        engineQueue.async { [self] in addObserver(token, body) }
        return token
    }

    private func addObserver(_ token: UUID, _ body: @escaping (String, [String: Any], Bool) -> Void) {
        observers[token] = body
        for (name, data) in retainedEvents { body(name, data, true) }
        retainedEvents.removeAll()
    }

    public func removeObserver(_ token: UUID) { onEngineQueue { observers.removeValue(forKey: token) } }
    public func removeObserverAsync(_ token: UUID) {
        engineQueue.async { [self] in observers.removeValue(forKey: token) }
    }

    public func setAppActive(_ active: Bool) { onEngineQueue { updateAppActive(active) } }
    public func setAppActiveAsync(_ active: Bool) {
        engineQueue.async { [self] in updateAppActive(active) }
    }

    private func updateAppActive(_ active: Bool) {
        let becameActive = active && !appActive
        appActive = active
        if becameActive, info != nil, intent == "recording", availability != "available" {
            try? attemptResumeUnlocked(automatic: true, retryOnFailure: availability != "blocked")
        }
    }

    /// Set by `ExoSttBootstrap` to `TranscriptionQueue.shared.captureStarted` / `.captureEnded`
    /// (ExoCapture cannot depend on ExoStt directly without a package cycle, since ExoStt depends
    /// on ExoCapture). `captureSessionStarted` is pushed the instant a session begins — it never
    /// blocks, so capture never waits on it before opening the mic (capture-priority handoff, plan
    /// §2.5, round-2 finding 3 override). `captureSessionEnded` is pushed once a session has fully
    /// ended, so the STT queue can resume from its checkpoint.
    public var captureSessionStarted: (() -> Void)?
    public var captureSessionEnded: (() -> Void)?
    private var recordingCommitted: (() -> Void)?

    /// Register the native transcription consumer before any recovery or capture commands run.
    public func installTranscriptionHooks(started: @escaping () -> Void, ended: @escaping () -> Void,
                                          committed: @escaping () -> Void, startup: @escaping () -> Void) {
        engineQueue.async { [self] in
            captureSessionStarted = started
            captureSessionEnded = ended
            recordingCommitted = committed
            startup()
        }
    }

    /// Installs the Live Activity callback and sends current state on the engine queue, in order with capture changes.
    public func observeMicState(_ body: @escaping ([String: Any]) -> Void) {
        engineQueue.async { [self] in
            guard micStateChanged == nil else { return }
            micStateChanged = body
            body(statusUnlocked())
        }
    }

    public var micStateChanged: (([String: Any]) -> Void)?

    private func resumeSttIfIdle() {
        if info == nil && !stopInProgress && pendingStopFinalizations == 0 {
            captureSessionEnded?()
        }
    }
    public func presentRecorder() {
        onEngineQueue { presentRecorderUnlocked() }
    }
    private func presentRecorderUnlocked() {
        if let id = info?.id {
            log.notice("presentRecorder id=\(id, privacy: .public)")
            emit("presentRecorder", ["id": id], retained: true)
        }
    }
    private func emit(_ name: String, _ data: [String: Any], retained: Bool = false) {
        if name == "committed" { recordingCommitted?() }
        if retained && observers.isEmpty { retainedEvents.append((name, data)) }
        for listener in observers.values { listener(name, data, retained) }
    }

    fileprivate func requestRecovery() {
        engineQueue.async { [self] in recoverOnce() }
    }

    public func recoverOnce() {
        let shouldStart = onEngineQueue { () -> Bool in
            guard !startedRecovery else { return false }
            startedRecovery = true
            recovery.enter()
            return true
        }
        guard shouldStart else { return }
        DispatchQueue.global(qos: .utility).async { [self] in
            defer { recovery.leave() }
            do {
                let alreadyQuarantined = Set(try library.listRecoveryFailures().compactMap { failure -> String? in
                    guard failure["quarantined"] as? Bool == true else { return nil }
                    return failure["id"] as? String
                })
                let ids = try library.recoverableSessions()
                for failure in try library.listRecoveryFailures() {
                    guard failure["quarantined"] as? Bool == true,
                          let id = failure["id"] as? String,
                          !alreadyQuarantined.contains(id) else { continue }
                    let message = failure["reason"] as? String ?? "recovery interrupted"
                    engineQueue.async {
                        self.emit("recoveryFailed", ["id": id, "reason": message], retained: true)
                    }
                }
                CaptureRecoverySweep.run(ids: ids, recover: { id in
                    guard !library.isLiveCapture(id) else { return }
                    guard claimRecovery(id) else {
                        log.notice("recovery skipped id=\(id, privacy: .public) reason=already_recovering")
                        return
                    }
                    defer { releaseRecovery(id) }
                    try library.beginRecoveryAttempt(id)
                    try recoverSession(id)
                    try library.clearRecoveryFailure(id)
                }, failed: { id, error in
                        try? library.noteRecoveryFailure(id, reason: String(describing: error))
                        log.error("Recovery failed for \(id, privacy: .public): \(String(describing: error), privacy: .public)")
                        self.engineQueue.async { self.emit("recoveryFailed", ["id": id, "reason": String(describing: error)], retained: true) }
                })
                try importLegacyOrphans()
            } catch {
                log.error("Recovery scan failed: \(String(describing: error), privacy: .public)")
                self.engineQueue.async { self.emit("recoveryFailed", ["reason": String(describing: error)], retained: true) }
            }
        }
    }

    public func awaitRecovery() throws {
        recoverOnce()
        recovery.wait()
    }

    public func accountState() throws -> CaptureAccountState { try library.accountState() }
    public func defaults() -> CaptureDefaults { (try? accountState().defaults) ?? CaptureDefaults() }

    @discardableResult public func setDefaults(_ value: CaptureDefaults) throws -> [String] {
        try onEngineQueue { try setDefaultsUnlocked(value) }
    }

    public func setDefaultsAsync(_ make: @escaping (CaptureDefaults) -> CaptureDefaults,
                                 completion: @escaping (Result<[String], Error>) -> Void) {
        engineQueue.async { [self] in
            let current = defaults()
            completion(Result { try setDefaultsUnlocked(make(current)) })
        }
    }

    private func setDefaultsUnlocked(_ value: CaptureDefaults) throws -> [String] {
        let current = try accountState()
        let old = current.defaults
        try value.validateTransition(from: old)
        let preserveTransition = current.status == "transitioning" && value.transitionGen == current.transitionGen
        guard !preserveTransition || value.accountDid == nil else { throw CaptureError.staleTransition }
        let status = preserveTransition ? "transitioning" : (value.accountDid == nil ? "signed_out" : "signed_in")
        let nextAccountDid = preserveTransition ? current.accountDid : value.accountDid
        var nextRevoked = current.revokedOwnerDid
        if status == "signed_in", let did = nextAccountDid, !did.isEmpty, let revoked = current.revokedOwnerDid {
            if revoked.lowercased() != did.lowercased() {
                _ = try library.purgeAccount(revoked)
            }
            nextRevoked = nil
        }
        try library.setAccountState(CaptureAccountState(status: status,
                                                        accountDid: nextAccountDid,
                                                        transitionGen: value.transitionGen,
                                                        options: CaptureOptions(transcriber: value.transcriber,
                                                                                identifySpeakers: value.identifySpeakers,
                                                                                uploadAudio: value.uploadAudio ?? false),
                                                        revokedOwnerDid: nextRevoked))
        var claimed: [String] = []
        if let did = value.accountDid {
            if var live = info, live.owner == nil {
                try library.appendJournal(live.id, ["e": "owner", "t": wallClock.nowMilliseconds(),
                                                    "a": audioMs, "did": did])
                live.owner = did; info = live
                claimed.append(live.id)
            }
            for item in try library.listCommitted() {
                guard item["version"] as? Int == 2,
                      item["ownerUnknown"] as? Bool != true,
                      item["owner"] == nil || item["owner"] is NSNull,
                      let id = item["id"] as? String else { continue }
                _ = try library.claim(id, did: did, evidence: "signed_out_v2")
                claimed.append(id)
            }
        }
        return claimed
    }

    public func setAccountState(status: String, accountDid: String?, transitionGen: Int64, revoked: Bool = false) throws {
        try onEngineQueue {
            try setAccountStateUnlocked(status: status, accountDid: accountDid, transitionGen: transitionGen, revoked: revoked)
        }
    }

    public func setAccountStateAsync(status: String, accountDid: String?, transitionGen: Int64, revoked: Bool = false,
                                     completion: @escaping (Result<Void, Error>) -> Void) {
        engineQueue.async { [self] in
            completion(Result {
                try setAccountStateUnlocked(status: status, accountDid: accountDid, transitionGen: transitionGen, revoked: revoked)
            })
        }
    }

    private func setAccountStateUnlocked(status: String, accountDid: String?, transitionGen: Int64, revoked: Bool) throws {
        let old = try accountState()
        try checkAccountStateDebugFailure(status: status, previous: old.status)
        var nextRevoked = old.revokedOwnerDid
        if status == "signed_out" && revoked {
            nextRevoked = old.accountDid ?? old.revokedOwnerDid
        } else if status == "signed_in", let did = accountDid, !did.isEmpty, let existingRevoked = old.revokedOwnerDid {
            if existingRevoked.lowercased() != did.lowercased() {
                _ = try library.purgeAccount(existingRevoked)
            }
            nextRevoked = nil
        }
        try library.setAccountState(CaptureAccountState(status: status, accountDid: accountDid,
                                                        transitionGen: transitionGen, options: old.options,
                                                        revokedOwnerDid: nextRevoked))
    }

    @discardableResult
    public func purgeAccount(_ did: String) throws -> Int {
        try onEngineQueue { try purgeAccountUnlocked(did) }
    }

    public func purgeAccountAsync(_ did: String, completion: @escaping (Result<Int, Error>) -> Void) {
        engineQueue.async { [self] in
            completion(Result { try purgeAccountUnlocked(did) })
        }
    }

    private func purgeAccountUnlocked(_ did: String) throws -> Int {
        let purged = try library.purgeAccount(did)
        let old = try accountState()
        if let revoked = old.revokedOwnerDid, revoked.lowercased() == did.lowercased() {
            try library.setAccountState(CaptureAccountState(status: old.status, accountDid: old.accountDid,
                                                            transitionGen: old.transitionGen, options: old.options,
                                                            revokedOwnerDid: nil))
        }
        return purged
    }

    private func checkAccountStateDebugFailure(status: String, previous: String) throws {
        #if DEBUG
        let step = UserDefaults.standard.string(forKey: "exo.debug.failAccountState") ??
            ProcessInfo.processInfo.environment["EXO_DEBUG_FAIL_ACCOUNT_STATE"]
        if (step == "1" && status == "transitioning") ||
           (step == "3" && status == "signed_out") ||
           (step == "compensation" && status == "signed_in" && previous == "transitioning") {
            throw CaptureError.io("debug account-state write failure")
        }
        #endif
    }

    public func start(source: String = "in_app", requestedLimitMs: Int64? = nil,
                      override: CaptureOptions? = nil) throws -> [String: Any] {
        try onEngineQueue { try startUnlocked(source: source, requestedLimitMs: requestedLimitMs, override: override) }
    }

    /// Runs capture startup on the engine's serial queue so CoreAudio session activation,
    /// `AVAudioEngine.start()`, and durable session/segment fsyncs never block the main UI thread.
    public func startAsync(source: String = "in_app", requestedLimitMs: Int64? = nil,
                           makeOverride: @escaping (CaptureOptions) -> CaptureOptions?,
                           completion: @escaping (Result<[String: Any], Error>) -> Void) {
        engineQueue.async { [self] in
            let current = defaults().options
            let override = makeOverride(current)
            completion(Result { try startUnlocked(source: source, requestedLimitMs: requestedLimitMs, override: override) })
        }
    }

    public func startFromShortcutAsync(_ source: ShortcutSource) async throws -> ShortcutStartOutcome {
        try await withCheckedThrowingContinuation { continuation in
            engineQueue.async { [self] in
                continuation.resume(with: Result { try startFromShortcut(source) })
            }
        }
    }

    public func waitUntilReady() async {
        await withCheckedContinuation { continuation in
            libraryReady.notify(queue: .global(qos: .userInitiated)) { continuation.resume() }
        }
    }

    private func startUnlocked(source: String = "in_app", requestedLimitMs: Int64? = nil,
                               override: CaptureOptions? = nil) throws -> [String: Any] {
        recoverOnce()
        guard info == nil && !stopInProgress else { throw CaptureError.alreadyRecording }
        guard let free = try library.root.resourceValues(forKeys: [.volumeAvailableCapacityKey]).volumeAvailableCapacity else {
            throw CaptureError.io("read available storage")
        }
        guard free >= 300 * 1024 * 1024 else { throw CaptureError.insufficientStorage }
        let account = try accountState()
        let settings = account.defaults
        let testLimit = UserDefaults.standard.object(forKey: "exo.voiceNotes.maxDurationMs") as? Int64
        let limit = min(10_800_000, max(1_000, min(requestedLimitMs ?? 10_800_000,
                                                   testLimit.flatMap { $0 > 0 ? $0 : nil } ?? 10_800_000)))
        var selected = override ?? settings.options
        if settings.accountDid == nil { selected.transcriber = "on-device" }
        let now = wallClock.nowMilliseconds()
        let session = SessionInfo(id: UUID().uuidString.lowercased(), maxDurationMs: limit,
                                  source: source, owner: settings.accountDid,
                                  transitionGen: settings.transitionGen, options: selected,
                                  startedAt: now)
        try library.startSession(session)
        info = session; options = selected; intent = "recording"; availability = "available"
        // Capture priority (plan §2.5, round-2 finding 3 override): this never waits for STT.
        // Push the signal and open the mic immediately; the queue releases at its next checkpoint
        // (between windows/segments, never mid-recognize()) and stays idle until captureSessionEnded.
        captureSessionStarted?()
        transitions = CaptureTransitionMachine()
        reason = nil; spans = []; openSpan = nil; audioMs = 0; pausedMs = 0; pausedSince = nil
        currentInput = nil; currentInputRate = nil
        consecutiveStalls = 0; stallBackoffActive = false
        tapTimeLock.lock(); observedTapDeliveryCount = tapDeliveryCount; tapTimeLock.unlock()
        firstAudioAt = nil; captureStoppedAt = nil; lowBatteryReported = false
        refreshBatteryFromMain()
        noSignalMs = 0; zeroSince = nil
        lastDiskCheck = Date()
        let ticket = attempts.startSession(session.id)
        scheduleLimitTimer()
        #if DEBUG
        if !debugTesting { CaptureNotifications.requestOnFirstRecording() }
        #else
        CaptureNotifications.requestOnFirstRecording()
        #endif
        do { try activateGraph(ticket: ticket) }
        catch {
            if info?.id == session.id && intent == "recording" {
                cancelLimitTimer()
                try? library.delete(session.id)
                info = nil; intent = "stopped"; attempts.stop()
                resumeSttIfIdle()
            }
            throw error
        }
        emitState()
        if source != "in_app" { presentRecorderUnlocked() }
        return ["id": session.id, "startedAt": now, "maxDurationMs": limit,
                "options": ["transcriber": options.transcriber, "identifySpeakers": options.identifySpeakers,
                            "uploadAudio": options.uploadAudio ?? false],
                "input": currentInput as Any? ?? NSNull(),
                "owner": session.owner as Any? ?? NSNull()]
    }

    private func scheduleLimitTimer() {
        limitTimer?.cancel()
        let timer = DispatchSource.makeTimerSource(queue: engineQueue)
        timer.schedule(deadline: .now() + 0.5, repeating: 0.5, leeway: .milliseconds(50))
        timer.setEventHandler { [weak self] in self?.checkDurationLimit() }
        timer.resume()
        limitTimer = timer
    }

    private func cancelLimitTimer() {
        limitTimer?.cancel()
        limitTimer = nil
    }

    private func activateGraph(ticket: CaptureAttemptGate.Ticket) throws {
        guard let session = info else { throw CaptureError.notRecording }
        #if DEBUG
        debugActivationAttempts += 1
        if let debugActivationError { throw debugActivationError }
        #endif
        #if DEBUG && targetEnvironment(simulator)
        // Chosen before any recording-session call, so an invalid value is rejected without
        // touching hardware and silence never acquires the session.
        let inputMode = try simulatorInputMode()
        let acquiresHardware = inputMode == .host
        #else
        let acquiresHardware = true
        #endif
        let audioSession = AVAudioSession.sharedInstance()
        var acquired = false
        var pendingEngine: AVAudioEngine?
        defer {
            if !acquired, acquiresHardware {
                pendingEngine?.stop()
                do {
                    try audioSession.setActive(false, options: .notifyOthersOnDeactivation)
                    graphActive = false
                }
                catch { log.error("Audio session cleanup failed: \(String(describing: error), privacy: .public)") }
            }
        }
        if acquiresHardware {
            #if DEBUG && targetEnvironment(simulator)
            try debugHardwareAcquisition?()
            #endif
            _ = try inputRouter.list()
            do { try audioSession.setPrefersNoInterruptionsFromSystemAlerts(true) }
            catch { log.error("Audio session prefersNoInterruptionsFromSystemAlerts failed: \(String(describing: error), privacy: .public)") }
            do { try audioSession.setPrefersInterruptionOnRouteDisconnect(false) }
            catch { log.error("Audio session prefersInterruptionOnRouteDisconnect failed: \(String(describing: error), privacy: .public)") }
            try audioSession.setActive(true)
            graphActive = true
            do { try inputRouter.apply() }
            catch {
                log.error("Audio session preferred input apply failed, using automatic route: \(String(describing: error), privacy: .public)")
                try? audioSession.setPreferredInput(nil)
            }
        }
        let engine: AVAudioEngine?
        let format: AVAudioFormat
        #if DEBUG && targetEnvironment(simulator)
        var clipSamples: [Float]?
        switch inputMode {
        case .silence:
            engine = nil
            format = SimulatorSilentInput.format
            log.notice("Debug simulator: capturing synthetic silence, not the Mac microphone (EXO_SIM_AUDIO_INPUT=host opts in)")
        case .file(let clip):
            // Decoded before any attach so a broken clip fails the start visibly.
            clipSamples = try SimulatorSilentInput.samples(for: clip)
            engine = nil
            format = SimulatorSilentInput.format
            log.notice("Debug simulator: looping bundled clip \(clip.rawValue, privacy: .public), not the Mac microphone")
        case .host:
            log.notice("Debug simulator: EXO_SIM_AUDIO_INPUT=host, capturing the Mac microphone")
            (engine, format) = try openHostInput(pending: &pendingEngine)
        }
        #else
        (engine, format) = try openHostInput(pending: &pendingEngine)
        #endif
        #if DEBUG
        debugBeforeAttach?()
        #endif
        // `start.beforeAttach`: no journal event, writer segment or tap belongs to a cancelled
        // attempt. The pending engine is the only instance this cleanup may stop.
        guard attempts.mayAttach(ticket), info?.id == ticket.id, intent == "recording" else {
            throw CaptureError.cancelled
        }
        let acquiredAt = wallClock.nowMilliseconds()
        // The transition machine emits span_close, availability, and only a changed input.
        let input: (id: String, name: String, kind: String)?
        let inputRate: Double
        #if DEBUG && targetEnvironment(simulator)
        if acquiresHardware {
            input = inputRouter.active()
            inputRate = audioSession.sampleRate
        } else {
            let identity = SimulatorSilentInput.identity(for: inputMode)
            input = (identity.id, identity.name, "other")
            inputRate = SimulatorSilentInput.sampleRate
        }
        #else
        input = inputRouter.active()
        inputRate = audioSession.sampleRate
        #endif
        if let input {
            currentInput = ["id": input.id, "name": input.name, "kind": input.kind]
        }
        currentInputRate = inputRate
        var next = transitions ?? CaptureTransitionMachine()
        for event in next.acquired(at: acquiredAt, audioMs: audioMs, generation: generation, input: input) {
            try library.appendJournal(session.id, event)
        }
        if openSpan != nil { closeSpan(at: acquiredAt, journal: false) }
        transitions = next
        let writer: AacAdtsWriter
        if let existing = self.writer { try existing.reopen(); writer = existing }
        else {
            let openedAt = wallClock.nowMilliseconds()
            try library.openFirstSegment(session.id, at: openedAt)
            writer = try AacAdtsWriter(library: library, id: session.id, segmentOpenedAt: openedAt,
                                       clock: wallClock)
            self.writer = writer
        }
        #if DEBUG
        debugSegmentOpenCount += 1
        #endif
        writer.onLevel = { [weak self] level, peak in
            self?.engineQueue.async { self?.receiveLevel(level, peak: peak) }
        }
        writer.onFrames = { [weak self] audioMs in
            self?.engineQueue.async { self?.receiveFrames(audioMs) }
        }
        writer.onFailure = { [weak self] error in
            self?.engineQueue.async { self?.writerFailed(error) }
        }
        writer.onStall = { [weak self] active, dropped in
            self?.engineQueue.async { self?.writerStallChanged(active, droppedFrames: dropped) }
        }
        writer.onStale = { [weak self] frames in
            self?.engineQueue.async { self?.log.error("Stale tap frames rejected: \(frames)") }
        }
        writer.setGeneration(generation)
        tapTimeLock.lock(); lastTapEndSample = nil; lastTapAt = retryNow; tapTimeLock.unlock()
        let attemptGeneration = generation
        let tapHandler: AVAudioNodeTapBlock = { [weak self, writer] buffer, when in
            self?.tapCallbacks.enter()
            defer { self?.tapCallbacks.leave() }
            var delivered = true
            var firstAt: Int64?
            self?.tapTimeLock.lock()
            #if DEBUG
            if self?.debugSuppressTapDelivery == true { delivered = false }
            #endif
            if let self {
                if delivered {
                    if self.firstAudioAt == nil, buffer.frameLength > 0 {
                        let at = self.wallClock.nowMilliseconds()
                        self.firstAudioAt = at
                        firstAt = at
                    }
                    self.lastTapAt = self.retryNow
                    self.tapDeliveryCount &+= 1
                    if when.isSampleTimeValid {
                        self.lastTapEndSample = when.sampleTime + AVAudioFramePosition(buffer.frameLength)
                    }
                }
            }
            self?.tapTimeLock.unlock()
            if delivered { writer.enqueue(buffer, generation: attemptGeneration, firstAudioAt: firstAt) }
        }
        if let engine {
            engine.inputNode.installTap(onBus: 0, bufferSize: 1024, format: format, block: tapHandler)
            audioEngine = engine
        } else {
            #if DEBUG && targetEnvironment(simulator)
            let source = SimulatorSilentInput(manual: debugTesting && !debugRealTimeSilentInput, samples: clipSamples,
                                              handler: tapHandler)
            silentInput = source
            source.start()
            #endif
        }
        acquired = true
        _ = attempts.succeeded(ticket)
        clearResumeNotification()
    }

    private func openHostInput(pending: inout AVAudioEngine?) throws -> (AVAudioEngine, AVAudioFormat) {
        let engine = AVAudioEngine()
        pending = engine
        let format = engine.inputNode.outputFormat(forBus: 0)
        guard format.sampleRate > 0 else { throw CaptureError.io("microphone input has no format") }
        // Verify the input can actually start before recording a successful acquisition.
        engine.prepare()
        try engine.start()
        return (engine, format)
    }

    private func stopInputWithoutBookkeeping() {
        #if DEBUG && targetEnvironment(simulator)
        silentInput?.stop()
        #endif
        audioEngine?.stop()
    }

    private func deactivateGraph(tapRemoved: Bool = false, deactivateSession: Bool = true) {
        #if DEBUG && targetEnvironment(simulator)
        silentInput?.stop()
        silentInput = nil
        #endif
        if let engine = audioEngine {
            if !tapRemoved { engine.inputNode.removeTap(onBus: 0) }
            engine.stop()
        }
        audioEngine = nil
        guard deactivateSession && usesHardwareSession else { return }
        do {
            try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            graphActive = false
        }
        catch { log.error("Audio session deactivation failed: \(String(describing: error), privacy: .public)") }
    }

    @discardableResult private func stopInput() -> Bool {
        #if DEBUG
        if debugStopInputFailure { return false }
        #endif
        #if DEBUG && targetEnvironment(simulator)
        if let source = silentInput {
            source.stop()
            silentInput = nil
            let stoppedAt = wallClock.nowMilliseconds()
            recordInputStopped(at: stoppedAt, renderEnd: nil)
            return true
        }
        #endif
        guard let engine = audioEngine else { return true }
        let renderTime = engine.inputNode.lastRenderTime
        let renderEnd = renderTime?.isSampleTimeValid == true ? renderTime?.sampleTime : nil
        engine.stop()
        guard !engine.isRunning else { return false }
        let stoppedAt = wallClock.nowMilliseconds()
        engine.inputNode.removeTap(onBus: 0)
        recordInputStopped(at: stoppedAt, renderEnd: renderEnd)
        audioEngine = nil
        return true
    }

    private func recordInputStopped(at stoppedAt: Int64, renderEnd: AVAudioFramePosition?) {
        tapCallbacks.wait()
        tapTimeLock.lock()
        let deliveredEnd = lastTapEndSample
        observedTapDeliveryCount = tapDeliveryCount
        tapTimeLock.unlock()
        captureStoppedAt = stoppedAt
        if let id = info?.id, !FileManager.default.fileExists(atPath: library.url("tombstones/\(id)").path) {
            do { try library.appendJournal(id, ["e": "capture_stopped", "t": stoppedAt, "a": audioMs]) }
            catch {
                log.error("Capture-stop journal failed: \(String(describing: error), privacy: .public)")
                self.engineQueue.async { [self] in
                    emit("writeFailure", ["id": id, "error": String(describing: error)], retained: true)
                }
            }
        }
        if let renderEnd, let deliveredEnd {
            log.notice("Pause/stop tap tail estimate samples=\(max(0, renderEnd - deliveredEnd)); bufferSize=1024")
        }
    }

    private func receiveLevel(_ level: Double, peak: Double) {
        guard !stopInProgress else { return }
        guard intent == "recording", availability == "available" else { return }
        let now = Date()
        if peak == 0 {
            if zeroSince == nil { zeroSince = now }
            if now.timeIntervalSince(zeroSince!) > 2 && reason != "no_signal" {
                reason = "no_signal"; emitState()
            }
        } else {
            closeNoSignal(at: now)
            if reason == "no_signal" { reason = nil; emitState() }
        }
        if appActive && now.timeIntervalSince(lastLevel) >= 0.05 {
            emit("level", ["level": level, "peak": peak]); lastLevel = now
        }
    }

    private func closeNoSignal(at now: Date = Date()) {
        if let since = zeroSince, now.timeIntervalSince(since) > 2 {
            noSignalMs += Int64(now.timeIntervalSince(since) * 1000)
        }
        zeroSince = nil
    }

    private func receiveFrames(_ value: Int64) {
        guard !stopInProgress else { return }
        audioMs = value
    }

    private func checkDurationLimit() {
        guard !stopInProgress else { return }
        if let session = info, intent == "recording", !lowBatteryReported {
            batteryLock.lock()
            let unplugged = batteryUnplugged
            let level = batteryLevel
            batteryLock.unlock()
            if unplugged, level >= 0, level <= 0.05 {
                let percent = Int((level * 100).rounded())
                do {
                    try library.appendJournal(session.id, ["e": "low_battery", "t": wallClock.nowMilliseconds(),
                                                           "a": audioMs, "level": percent])
                    lowBatteryReported = true
                } catch {
                    writerFailed(error)
                    return
                }
            }
        }
        if let session = info, intent == "recording" {
            let elapsed = CaptureTiming.elapsedMilliseconds(startedAt: session.startedAt,
                                                            closedPaused: pausedMs,
                                                            pausedSince: pausedSince,
                                                            now: wallClock.nowMilliseconds())
            if elapsed >= session.maxDurationMs {
                stopUnlocked(reason: "max_duration") { [weak self] result in
                    self?.engineQueue.async {
                        self?.emitAutoStopped(id: session.id, reason: "max_duration", result: result,
                                              maxDurationMs: session.maxDurationMs)
                    }
                }
                return
            }
        }
        if info != nil, intent == "recording", availability == "available" {
            tapTimeLock.lock()
            let last = lastTapAt
            let delivered = tapDeliveryCount
            tapTimeLock.unlock()
            if delivered != observedTapDeliveryCount {
                observedTapDeliveryCount = delivered
                consecutiveStalls = 0
                stallBackoffActive = false
                backoff.reset()
            }
            if last > 0 && retryNow - last > 3 {
                consecutiveStalls += 1
                if consecutiveStalls == 1 {
                    rebuildForRoute("stalled")
                } else {
                    stallBackoffActive = true
                    suspendForInterruption("stalled", notify: false)
                    if availability == "interrupted" { scheduleRetry() }
                }
                return
            }
        }
        if info != nil, Date().timeIntervalSince(lastDiskCheck) >= 5 {
            lastDiskCheck = Date()
            do {
                guard let free = try library.root.resourceValues(forKeys: [.volumeAvailableCapacityKey]).volumeAvailableCapacity else {
                    throw CaptureError.io("read available storage")
                }
                if free < 100 * 1024 * 1024, let id = info?.id {
                    stopUnlocked(reason: "disk_full") { [weak self] result in
                        self?.engineQueue.async {
                            self?.emitAutoStopped(id: id, reason: "disk_full", result: result)
                        }
                    }
                }
            } catch { log.error("Disk capacity check failed: \(String(describing: error), privacy: .public)") }
        }
    }

    private func writerFailed(_ error: Error) {
        guard !stopInProgress, let id = info?.id, intent == "recording" else { return }
        log.error("Writer failed: \(String(describing: error), privacy: .public)")
        emit("writeFailure", ["id": id, "error": String(describing: error)], retained: true)
        stopUnlocked(reason: "write_failed") { [weak self] result in
            self?.engineQueue.async {
                self?.emitAutoStopped(id: id, reason: "write_failed", result: result)
            }
        }
    }

    private func writerStallChanged(_ active: Bool, droppedFrames: Int) {
        guard !stopInProgress, info != nil, intent == "recording" else { return }
        log.error("Writer stall \(active ? "opened" : "closed", privacy: .public); dropped PCM frames=\(droppedFrames)")
        if active { openOmittedSpan("writer_stalled") }
        else if openSpan?.reason == "writer_stalled" { closeSpan() }
    }

    public func pause() throws {
        try onEngineQueue { try pauseUnlocked() }
    }

    public func pauseAsync(completion: @escaping (Result<[String: Any], Error>) -> Void) {
        engineQueue.async { [self] in
            completion(Result {
                try pauseUnlocked()
                return statusUnlocked()
            })
        }
    }

    private func pauseUnlocked() throws {
        guard !stopInProgress else { throw CaptureError.notRecording }
        guard let session = info else { throw CaptureError.notRecording }
        if intent == "paused" { return }
        guard intent == "recording" else { throw CaptureError.notRecording }
        consecutiveStalls = 0; stallBackoffActive = false
        cancelRetry()
        clearResumeNotification()
        var next = transitions ?? CaptureTransitionMachine()
        let input = ClosureInputControl(stop: { [self] in stopInput() }, release: { [self] in
            guard usesHardwareSession else { return }
            try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            graphActive = false
        })
        let frames = ClosureFrameSink(close: { [self] in try writer?.closeForPause() })
        let journal = ClosureJournalSink(write: { [self] event, fullSync in
            try library.appendJournal(session.id, event, fullSync: fullSync)
        })
        let paused: (audioMs: Int64, at: Int64)
        do {
            paused = try next.pause(input: input, frames: frames, journal: journal,
                                    clock: wallClock, currentAudioMs: audioMs) { [self] error in
                log.error("Audio session remained active after Pause: \(String(describing: error), privacy: .public)")
            }
        } catch CaptureError.pauseFailed {
            throw CaptureError.pauseFailed
        } catch {
            writerFailed(error)
            throw CaptureError.pauseFailed
        }
        audioMs = paused.audioMs
        closeNoSignal()
        if openSpan != nil { closeSpan(at: paused.at, journal: false) }
        transitions = next
        intent = "paused"; availability = "available"; reason = "user"; pausedSince = paused.at
        attempts.pause()
        emitState()
    }

    public func resume() throws {
        try onEngineQueue { try resumeUnlocked() }
    }

    public func resumeAsync(completion: @escaping (Result<[String: Any], Error>) -> Void) {
        engineQueue.async { [self] in
            completion(Result {
                try resumeUnlocked()
                return statusUnlocked()
            })
        }
    }

    private func resumeUnlocked() throws {
        guard !stopInProgress else { throw CaptureError.notRecording }
        try attemptResumeUnlocked(automatic: false)
    }

    private func attemptResumeUnlocked(automatic: Bool, allowedBackgroundIntent: Bool = false,
                                       retryOnFailure: Bool = true) throws {
        guard !stopInProgress else { throw CaptureError.notRecording }
        guard let session = info else { throw CaptureError.notRecording }
        guard intent == "paused" || availability != "available" else { return }
        let wasPaused = intent == "paused"
        if !automatic && !isForeground && !allowedBackgroundIntent {
            if wasPaused {
                let now = wallClock.nowMilliseconds()
                var next = transitions ?? CaptureTransitionMachine()
                for event in next.resumed(at: now, audioMs: audioMs) { try library.appendJournal(session.id, event) }
                if let since = pausedSince { pausedMs += max(0, now - since) }
                pausedSince = nil; intent = "recording"; transitions = next
                _ = attempts.resumePaused()
            }
            markBlocked("resume_not_allowed")
            throw CaptureResumeError.failed
        }
        let ticket: CaptureAttemptGate.Ticket?
        if wasPaused {
            let now = wallClock.nowMilliseconds()
            var next = transitions ?? CaptureTransitionMachine()
            for event in next.resumed(at: now, audioMs: audioMs) { try library.appendJournal(session.id, event) }
            if let since = pausedSince { pausedMs += max(0, now - since) }
            pausedSince = nil
            intent = "recording"
            transitions = next
            ticket = attempts.resumePaused()
        } else {
            ticket = attempts.attempt()
        }
        guard let ticket else { throw CaptureError.cancelled }
        if !automatic {
            consecutiveStalls = 0; stallBackoffActive = false
            cancelRetry()
        }
        do {
            try activateGraph(ticket: ticket)
            availability = "available"; reason = nil
            cancelRetry(resetBackoff: !stallBackoffActive)
        } catch {
            log.error("Capture restart failed: \(String(describing: error), privacy: .public)")
            guard attempts.mayAttach(ticket) else { throw CaptureError.cancelled }
            let failureReason = Self.failureReason(error)
            if automatic && (!isForeground || failureReason == "resume_not_allowed") {
                cancelRetry()
                markBlocked("resume_not_allowed")
                return
            }
            if automatic && retryOnFailure { scheduleRetry(); return }
            cancelRetry()
            markBlocked(failureReason)
            if automatic { return }
            throw CaptureResumeError.failed
        }
        emitState()
    }

    public func interruptionBegan() {
        onEngineQueue {
            guard !stopInProgress else { return }
            suspendForInterruption("interruption", notify: true)
        }
    }

    public func interruptionBeganAsync() {
        engineQueue.async { [self] in
            guard !stopInProgress else { return }
            suspendForInterruption("interruption", notify: true)
        }
    }

    public func appWasSuspended() {
        onEngineQueue {
            guard !stopInProgress else { return }
            suspendForInterruption("app_suspended", notify: false)
        }
    }

    public func appWasSuspendedAsync() {
        engineQueue.async { [self] in
            guard !stopInProgress else { return }
            suspendForInterruption("app_suspended", notify: false)
        }
    }

    private static func failureReason(_ error: Error) -> String {
        let code = (error as NSError).code
        if code == AVAudioSession.ErrorCode.cannotStartRecording.rawValue { return "resume_not_allowed" }
        if [AVAudioSession.ErrorCode.insufficientPriority.rawValue,
            AVAudioSession.ErrorCode.isBusy.rawValue,
            AVAudioSession.ErrorCode.cannotInterruptOthers.rawValue].contains(code) {
            return "mic_unavailable"
        }
        return "resume_blocked"
    }

    private func suspendForInterruption(_ cause: String, notify: Bool) {
        guard !stopInProgress else { return }
        guard let session = info, intent == "recording", availability == "available" else { return }
        let notice = attempts.interrupted()
        if cause == "interruption" || cause == "app_suspended" {
            consecutiveStalls = 0; stallBackoffActive = false
        }
        cancelRetry(resetBackoff: !stallBackoffActive)
        guard stopInput() else {
            log.error("Could not stop capture input during interruption")
            return
        }
        do { audioMs = try writer?.closeForPause().audioMs ?? audioMs }
        catch { writerFailed(error); return }
        closeNoSignal()
        deactivateGraph(tapRemoved: true)
        let interruptedAt = wallClock.nowMilliseconds()
        if openSpan != nil { closeSpan(at: interruptedAt) }
        var next = transitions ?? CaptureTransitionMachine()
        let events = next.interrupted(at: interruptedAt, audioMs: audioMs,
                                      generation: generation, reason: cause)
        if events.first?["e"] as? String == "span_open" {
            openSpan = MissingAudioSpan(kind: "omitted", reason: cause,
                                        startedAt: interruptedAt, atAudioMs: audioMs)
        }
        availability = "interrupted"; reason = cause
        do {
            for event in events { try library.appendJournal(session.id, event) }
            transitions = next
        }
        catch { log.error("Journal interruption failed: \(String(describing: error), privacy: .public)") }
        if notify, let notice {
            scheduleResumeNotification(id: notice.id, epoch: notice.epoch, reason: cause)
            notificationPending = true
        }
        emitState()
    }

    public func interruptionEnded() {
        onEngineQueue { interruptionEndedUnlocked() }
    }

    public func interruptionEndedAsync() {
        engineQueue.async { [self] in interruptionEndedUnlocked() }
    }

    private func interruptionEndedUnlocked() {
        guard !stopInProgress else { return }
        guard info != nil, intent == "recording", availability == "interrupted" else { return }
        do { try attemptResumeUnlocked(automatic: true) }
        catch { log.error("Interruption restart failed: \(String(describing: error), privacy: .public)") }
    }

    private func scheduleRetry() {
        guard info != nil, intent == "recording" else { return }
        guard let delay = backoff.nextDelay(at: retryNow) else {
            let reason = stallBackoffActive ? "stalled" : "resume_blocked"
            cancelRetry(); markBlocked(reason); return
        }
        retryTimer?.cancel()
        let timer = DispatchSource.makeTimerSource(queue: engineQueue)
        timer.schedule(deadline: .now() + delay, leeway: .milliseconds(50))
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            self.retryTimer?.cancel(); self.retryTimer = nil
            try? self.attemptResumeUnlocked(automatic: true)
        }
        timer.resume()
        retryTimer = timer
        emitState()
    }

    private func cancelRetry(resetBackoff: Bool = true) {
        retryTimer?.cancel(); retryTimer = nil
        if resetBackoff { backoff.reset() }
    }

    private func clearResumeNotification() {
        guard notificationPending, let id = info?.id else { return }
        notificationPending = false
        #if DEBUG
        if debugTesting { return }
        #endif
        CaptureNotifications.remove(id: id)
    }

    private func scheduleResumeNotification(id: String, epoch: Int, reason: String) {
        #if DEBUG
        if debugTesting {
            debugResumeNotices.append((id, epoch, reason))
            return
        }
        #endif
        CaptureNotifications.schedule(id: id, epoch: epoch, reason: reason)
    }

    private func notifyMediaServicesRestarted(id: String) {
        #if DEBUG
        if debugTesting { debugResetNotifications += 1; return }
        #endif
        CaptureNotifications.mediaServicesRestarted(id: id)
    }

    private func markBlocked(_ why: String) {
        guard let session = info else { return }
        if openSpan == nil { openOmittedSpan(why) }
        availability = "blocked"; reason = why; attempts.blocked()
        var next = transitions ?? CaptureTransitionMachine()
        do {
            for event in next.blocked(at: wallClock.nowMilliseconds(), audioMs: audioMs,
                                      generation: generation, reason: why) {
                try library.appendJournal(session.id, event, fullSync: true)
            }
            transitions = next
        } catch { log.error("Blocked-state journal failed: \(String(describing: error), privacy: .public)") }
        if !notificationPending {
            scheduleResumeNotification(id: session.id, epoch: attempts.epoch, reason: why)
            notificationPending = true
        }
        emitState()
    }

    public func resumeFromNotification(id: String, epoch: Int) {
        onEngineQueue {
            guard !stopInProgress else { return }
            guard attempts.accepts(.init(id: id, epoch: epoch)) else { return }
            presentRecorderUnlocked()
            // Notification taps open the app; input acquisition waits for foreground delivery.
            if isForeground { try? attemptResumeUnlocked(automatic: false) }
        }
    }

    private func openOmittedSpan(_ why: String) {
        guard openSpan == nil, let session = info else { return }
        let at = wallClock.nowMilliseconds()
        openSpan = MissingAudioSpan(kind: "omitted", reason: why, startedAt: at, atAudioMs: audioMs)
        var next = transitions ?? CaptureTransitionMachine()
        do {
            for event in next.openedSpan(at: at, audioMs: audioMs, kind: "omitted", reason: why) {
                try library.appendJournal(session.id, event)
            }
            transitions = next
        }
        catch { log.error("Journal span open failed: \(String(describing: error), privacy: .public)") }
    }

    private func closeSpan(at timestamp: Int64? = nil, journal: Bool = true) {
        guard var span = openSpan else { return }
        span.endedAt = timestamp ?? wallClock.nowMilliseconds()
        if span.kind == "silenced" { span.audioMs = max(0, audioMs - span.atAudioMs) }
        spans.append(span); openSpan = nil
        if journal, let session = info {
            var next = transitions ?? CaptureTransitionMachine()
            do {
                for event in next.closedSpan(at: span.endedAt!, audioMs: audioMs) {
                    try library.appendJournal(session.id, event)
                }
                transitions = next
            }
            catch { log.error("Journal span close failed: \(String(describing: error), privacy: .public)") }
        }
    }

    public func inputMuteChanged(_ muted: Bool) {
        onEngineQueue { inputMuteChangedUnlocked(muted) }
    }

    public func inputMuteChangedAsync(_ muted: Bool) {
        engineQueue.async { [self] in inputMuteChangedUnlocked(muted) }
    }

    private func inputMuteChangedUnlocked(_ muted: Bool) {
        guard !stopInProgress else { return }
        guard let session = info, intent == "recording" else { return }
        if muted {
            guard openSpan == nil else { return }
            let at = wallClock.nowMilliseconds()
            openSpan = MissingAudioSpan(kind: "silenced", reason: "input_muted",
                                        startedAt: at, atAudioMs: audioMs)
            reason = "input_muted"
            var next = transitions ?? CaptureTransitionMachine()
            do {
                for event in next.openedSpan(at: at, audioMs: audioMs, kind: "silenced", reason: "input_muted") {
                    try library.appendJournal(session.id, event)
                }
                transitions = next
            }
            catch { log.error("Journal mute failed: \(String(describing: error), privacy: .public)") }
        } else { closeSpan(); reason = nil }
        emitState()
    }

    public func stop(reason stopReason: String = "user",
                     completion: @escaping (Result<[String: Any], Error>) -> Void) {
        onEngineQueue { stopUnlocked(reason: stopReason, completion: completion) }
    }

    public func stopAsync(reason stopReason: String = "user",
                          completion: @escaping (Result<[String: Any], Error>) -> Void) {
        engineQueue.async { [self] in
            stopUnlocked(reason: stopReason, completion: completion)
        }
    }

    private func stopUnlocked(reason stopReason: String = "user",
                              completion: @escaping (Result<[String: Any], Error>) -> Void) {
        let signpost = stopSignposter.beginInterval("Stop Main Handoff")
        defer { stopSignposter.endInterval("Stop Main Handoff", signpost) }
        guard !stopInProgress else { DispatchQueue.main.async { completion(.failure(CaptureError.notRecording)) }; return }
        guard let session = info else { DispatchQueue.main.async { completion(.failure(CaptureError.notRecording)) }; return }
        stopInProgress = true
        guard stopInput() else {
            // The input may still be running. Keep the tap and live session intact for Retry Stop.
            stopInProgress = false
            DispatchQueue.main.async { completion(.failure(CaptureError.io("stop capture input"))) }
            return
        }
        let stoppedAt = wallClock.nowMilliseconds()
        let releaseSession = usesHardwareSession
        deactivateGraph(tapRemoved: true, deactivateSession: false)
        clearResumeNotification(); attempts.stop(); cancelRetry()
        cancelLimitTimer()
        let backgroundTask = FinishBackgroundTask()
        backgroundTask.begin()
        let finishingWriter = writer
        #if DEBUG
        let beforeWriterFinish = debugBeforeWriterFinish
        #endif
        DispatchQueue.global(qos: .userInitiated).async { [self] in
            #if DEBUG
            beforeWriterFinish?()
            #endif
            let result = Result { try finishingWriter?.finish(at: stoppedAt) ?? (audioMs: 0, heartbeatAt: nil) }
            let deactivated: Bool
            if releaseSession {
                do {
                    try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
                    deactivated = true
                } catch {
                    log.error("Audio session deactivation failed: \(String(describing: error), privacy: .public)")
                    deactivated = false
                }
            } else { deactivated = false }
            self.engineQueue.async {
                if deactivated { self.graphActive = false }
                switch result {
                case .success(let final):
                    self.finishStop(session: session, stopReason: stopReason, stoppedAt: stoppedAt,
                                    audioMs: final.audioMs, heartbeatAt: final.heartbeatAt,
                                    backgroundTask: backgroundTask, completion: completion)
                case .failure(let error):
                    self.failStop(session: session, error: error, backgroundTask: backgroundTask,
                                  completion: completion)
                }
            }
        }
    }

    private func failStop(session: SessionInfo, error: Error, backgroundTask: FinishBackgroundTask,
                          completion: @escaping (Result<[String: Any], Error>) -> Void) {
        let id = session.id
        backgroundTask.end()
        emit("writeFailure", ["id": id, "error": String(describing: error)], retained: true)
        library.endLiveCapture(id)
        writer = nil; info = nil; intent = "stopped"; availability = "available"; reason = "write_failed"
        stopInProgress = false
        resumeSttIfIdle()
        emitState()
        DispatchQueue.global(qos: .utility).async { [self] in
            guard claimRecovery(id) else {
                log.notice("recovery skipped id=\(id, privacy: .public) reason=already_recovering")
                return
            }
            defer { releaseRecovery(id) }
            do { try recoverSession(id) }
            catch {
                log.error("Write-failure recovery failed: \(String(describing: error), privacy: .public)")
                self.engineQueue.async {
                    self.emit("recoveryFailed", ["id": id, "reason": String(describing: error)], retained: true)
                }
            }
        }
        DispatchQueue.main.async { completion(.failure(error)) }
    }

    private func finishStop(session: SessionInfo, stopReason: String, stoppedAt: Int64,
                            audioMs finalAudioMs: Int64, heartbeatAt: Int64?,
                            backgroundTask: FinishBackgroundTask,
                            completion: @escaping (Result<[String: Any], Error>) -> Void) {
        closeNoSignal()
        // Keep the live mark until commit publishes its sidecar. A launch sweep can still be
        // running here; dropping the mark would let it commit this stop as a recovered note.
        if openSpan != nil { closeSpan(at: stoppedAt, journal: false) }
        var next = transitions ?? CaptureTransitionMachine()
        let stopEvents = next.stopped(at: stoppedAt, audioMs: finalAudioMs, reason: stopReason)
        transitions = next
        if let since = pausedSince { pausedMs += max(0, stoppedAt - since) }
        let paused = pausedMs
        let spans = self.spans
        let input = currentInput
        let noSignal = noSignalMs
        let firstAudio = firstAudioAt
        let inputStopped = captureStoppedAt
        let muxConfig = self.muxConfig()
        writer = nil; info = nil; intent = "stopped"; availability = "available"; reason = stopReason
        stopInProgress = false
        pendingStopFinalizations += 1
        emitState()
        // STT reads the committed audio, so resume it only once the mux has published that file.
        DispatchQueue.global(qos: .userInitiated).async { [self] in
            defer { backgroundTask.end() }
            do {
                let duration = finalAudioMs
                guard duration > 0 else {
                    try library.delete(session.id)
                    throw CaptureError.noAudio
                }
                for (index, event) in stopEvents.enumerated() {
                    try library.appendJournal(session.id, event, fullSync: index == stopEvents.count - 1)
                }
                let lastHeartbeat: Int64?
                if let at = heartbeatAt { lastHeartbeat = at }
                else {
                    lastHeartbeat = try library.readJournal(session.id)
                        .last(where: { $0["e"] as? String == "hb" })?["t"] as? Int64
                }
                let sidecar = makeSidecar(session, duration: duration,
                                          wallMs: max(0, stoppedAt - session.startedAt),
                                          pausedMs: paused, spans: spans, recovered: false,
                                          endedUnexpectedly: false,
                                          lastHeartbeatAt: lastHeartbeat, input: input,
                                          noSignalMs: noSignal,
                                          firstAudioAt: firstAudio,
                                          captureStoppedAt: inputStopped)
                log.notice("finalize stage=mux_start id=\(session.id, privacy: .public) durationMs=\(duration)")
                let committed = try library.commit(session.id, sidecar: sidecar) { staged in
                    try RecordingFinalizer.mux(segments: RecordingFinalizer.segments(in: library.sessionURL(session.id)),
                                               expectedAudioMs: duration, to: staged, config: muxConfig)
                }
                log.notice("finalize stage=committed id=\(session.id, privacy: .public)")
                let flushes = library.syncMetrics()
                for kind in ["F_FULLFSYNC", "F_BARRIERFSYNC", "fsync_fallback"] {
                    if let metric = flushes[kind] {
                        log.notice("\(kind, privacy: .public) count=\(metric.count) meanMs=\(metric.meanMs) maxMs=\(metric.maxMs)")
                    }
                }
                self.engineQueue.async {
                    self.emit("committed", committed, retained: true)
                    self.pendingStopFinalizations -= 1
                    self.resumeSttIfIdle()
                    self.emitFinalized(session.id)
                    DispatchQueue.main.async { completion(.success(committed)) }
                }
            } catch {
                library.endLiveCapture(session.id)
                log.error("finalize stage=failed id=\(session.id, privacy: .public) error=\(String(describing: error), privacy: .public)")
                self.engineQueue.async {
                    self.pendingStopFinalizations -= 1
                    self.resumeSttIfIdle()
                    self.emitFinalized(session.id)
                    if let captureError = error as? CaptureError,
                       case .finalizationTimedOut = captureError {
                        self.retryTimedOutSession(session.id)
                    }
                    DispatchQueue.main.async { completion(.failure(error)) }
                }
            }
        }
    }

    /// A timed-out Stop is retried automatically with backoff (2 s, 30 s) and then left to the
    /// next launch's recovery sweep. Every attempt writes the recovery marker, so the note can
    /// be retried from the UI ("Try again") at any point and quarantine accounting stays exact.
    private func retryTimedOutSession(_ id: String, afterFailures failures: Int = 0) {
        guard let delay = FinalizeRetrySchedule.delay(afterFailures: failures) else { return }
        log.notice("finalize stage=recovery_scheduled id=\(id, privacy: .public) attempt=\(failures + 1) delaySeconds=\(delay)")
        let run: () -> Void = { [weak self] in self?.runTimedOutRetry(id, failures: failures) }
        #if DEBUG
        if let debugScheduleTimedOutRetry {
            debugScheduleTimedOutRetry(id, delay) { run() }
            return
        }
        #endif
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + delay) { run() }
    }

    private func runTimedOutRetry(_ id: String, failures: Int) {
        guard claimRecovery(id) else {
            log.notice("finalize stage=recovery_skipped id=\(id, privacy: .public) reason=already_recovering")
            return
        }
        defer { releaseRecovery(id) }
        guard FileManager.default.fileExists(atPath: library.sessionURL(id).path),
              !FileManager.default.fileExists(atPath: library.sidecarURL(id).path),
              !library.isLiveCapture(id) else {
            log.notice("finalize stage=recovery_skipped id=\(id, privacy: .public) reason=session_resolved_elsewhere")
            return
        }
        do {
            try library.beginRecoveryAttempt(id)
            try recoverSession(id)
            try library.clearRecoveryFailure(id)
            log.notice("finalize stage=recovery_completed id=\(id, privacy: .public) attempt=\(failures + 1)")
        } catch {
            log.error("finalize stage=recovery_failed id=\(id, privacy: .public) attempt=\(failures + 1) error=\(String(describing: error), privacy: .public)")
            var parked = false
            do {
                try library.noteRecoveryFailure(id, reason: String(describing: error))
                parked = try library.listRecoveryFailures().contains {
                    $0["id"] as? String == id && $0["quarantined"] as? Bool == true
                }
            } catch {
                log.error("finalize stage=recovery_marker_failed id=\(id, privacy: .public) error=\(String(describing: error), privacy: .public)")
            }
            if !parked, FinalizeRetrySchedule.delay(afterFailures: failures + 1) != nil {
                retryTimedOutSession(id, afterFailures: failures + 1)
                return
            }
            self.engineQueue.async {
                self.emit("recoveryFailed", ["id": id, "reason": String(describing: error)], retained: true)
            }
        }
    }

    public func discard() throws -> String? {
        try onEngineQueue { try discardUnlocked() }
    }

    public func discardAsync(completion: @escaping (Result<String?, Error>) -> Void) {
        engineQueue.async { [self] in
            completion(Result { try discardUnlocked() })
        }
    }

    private func discardUnlocked() throws -> String? {
        guard !stopInProgress else { throw CaptureError.notRecording }
        guard let session = info else { return nil }
        clearResumeNotification(); attempts.stop(); cancelRetry()
        try library.delete(session.id)
        _ = stopInput()
        deactivateGraph(tapRemoved: true)
        _ = try? writer?.finish(at: wallClock.nowMilliseconds())
        writer = nil; info = nil; intent = "stopped"; reason = "user"
        resumeSttIfIdle()
        cancelLimitTimer()
        emitState()
        return session.id
    }

    public func setRecordingOptions(_ changed: CaptureOptions) throws {
        try onEngineQueue { try setRecordingOptionsUnlocked(changed) }
    }

    public func setRecordingOptionsAsync(_ make: @escaping ([String: Any]) -> CaptureOptions,
                                         completion: @escaping (Result<Void, Error>) -> Void) {
        engineQueue.async { [self] in
            let current = statusUnlocked()["options"] as? [String: Any] ?? [:]
            completion(Result { try setRecordingOptionsUnlocked(make(current)) })
        }
    }

    private func setRecordingOptionsUnlocked(_ changed: CaptureOptions) throws {
        guard !stopInProgress else { throw CaptureError.notRecording }
        guard let session = info else { throw CaptureError.notRecording }
        var actual = changed
        if session.owner == nil { actual.transcriber = "on-device" }
        var optionEvent: [String: Any] = ["e": "options", "t": wallClock.nowMilliseconds(), "a": audioMs,
                                          "transcriber": actual.transcriber, "identifySpeakers": actual.identifySpeakers]
        if let uploadAudio = actual.uploadAudio { optionEvent["uploadAudio"] = uploadAudio }
        try library.appendJournal(session.id, optionEvent)
        options = actual
        info?.options = actual
    }

    public func status() -> [String: Any] {
        onEngineQueue { statusUnlocked() }
    }

    public func statusAsync(completion: @escaping ([String: Any]) -> Void) {
        engineQueue.async { [self] in
            completion(statusUnlocked())
        }
    }

    private func statusUnlocked() -> [String: Any] {
        let state: String = intent == "stopped" ? "idle" : intent == "paused" ? "paused" :
            availability == "interrupted" ? "interrupted" : availability == "blocked" ? "needs_user" :
            openSpan?.kind == "silenced" ? "silenced" : "recording"
        let now = wallClock.nowMilliseconds()
        let elapsed = info.map { CaptureTiming.elapsedMilliseconds(startedAt: $0.startedAt,
            closedPaused: pausedMs, pausedSince: pausedSince, now: now) } ?? 0
        return ["state": state, "reason": reason as Any? ?? NSNull(), "id": info?.id as Any? ?? NSNull(),
                "intent": intent, "availability": availability, "startedAt": info?.startedAt as Any? ?? NSNull(),
                "elapsedMs": elapsed, "audioMs": audioMs,
                "pausedMs": CaptureTiming.pausedMilliseconds(closed: pausedMs, since: pausedSince, now: now),
                "maxDurationMs": info?.maxDurationMs ?? 10_800_000,
                "spans": spans.map(Self.spanObject), "openSpan": openSpan.map(Self.spanObject) as Any? ?? NSNull(),
                "source": info?.source as Any? ?? NSNull(),
                "options": ["transcriber": options.transcriber, "identifySpeakers": options.identifySpeakers,
                            "uploadAudio": options.uploadAudio ?? false],
                "input": currentInput as Any? ?? NSNull(), "owner": info?.owner as Any? ?? NSNull(),
                "transitionGen": info?.transitionGen ?? defaults().transitionGen,
                // A stopped recording is still being saved: until this is false, a missing note may yet be committed.
                "finalizing": pendingStopFinalizations > 0]
    }

    public func listInputs() throws -> [String: Any] {
        try onEngineQueue { try listInputsUnlocked() }
    }

    public func listInputsAsync(completion: @escaping (Result<[String: Any], Error>) -> Void) {
        engineQueue.async { [self] in
            completion(Result { try listInputsUnlocked() })
        }
    }

    private func listInputsUnlocked() throws -> [String: Any] {
        #if DEBUG && targetEnvironment(simulator)
        // The synthetic source is the only input, so the menu checks the one actually in use.
        let mode = try simulatorInputMode()
        if mode != .host {
            let identity = SimulatorSilentInput.identity(for: mode)
            return ["inputs": [["id": identity.id, "name": identity.name, "kind": "other"]],
                    "selectedId": NSNull(), "activeId": identity.id]
        }
        #endif
        return try inputRouter.list()
    }

    public func selectInput(_ id: String?) throws {
        try onEngineQueue { try selectInputUnlocked(id) }
    }

    public func selectInputAsync(_ id: String?, completion: @escaping (Result<Void, Error>) -> Void) {
        engineQueue.async { [self] in
            completion(Result { try selectInputUnlocked(id) })
        }
    }

    private func selectInputUnlocked(_ id: String?) throws {
        guard !stopInProgress else { throw CaptureError.notRecording }
        #if DEBUG && targetEnvironment(simulator)
        let mode = try simulatorInputMode()
        if mode != .host {
            guard id == nil || id == SimulatorSilentInput.identity(for: mode).id else { throw CaptureError.invalidArgument }
            return
        }
        #endif
        let selected = inputRouter.selectedID
        try inputRouter.select(id)
        let active = currentInput?["id"] as? String
        if selected != id, id != active, info != nil && intent == "recording" && availability == "available" {
            rebuildForRoute("route_change")
        }
    }

    public func routeChanged() {
        onEngineQueue { routeChangedUnlocked() }
    }

    public func routeChangedAsync() {
        engineQueue.async { [self] in routeChangedUnlocked() }
    }

    private func routeChangedUnlocked() {
        guard !stopInProgress else { return }
        defer {
            do { emit("inputs", try listInputsUnlocked()) }
            catch { log.error("Could not publish inputs after route change (inputs_unavailable): \(String(describing: error), privacy: .public)") }
        }
        guard info != nil else { return }
        if intent == "paused" {
            // The list is read afresh at Resume; an OS route event cannot activate the input.
            emitState()
        } else if availability == "available" {
            // The synthetic source has no hardware route to follow.
            guard usesHardwareSession else { return }
            #if DEBUG
            let route = debugInputRoute ?? (inputRouter.active()?.id, AVAudioSession.sharedInstance().sampleRate)
            #else
            let route = (inputRouter.active()?.id, AVAudioSession.sharedInstance().sampleRate)
            #endif
            guard route.0 != currentInput?["id"] as? String ||
                    (route.1 != nil && route.1 != currentInputRate) else { return }
            rebuildForRoute("route_change")
        }
    }

    public func engineConfigurationChanged(_ engine: AVAudioEngine?) {
        onEngineQueue { engineConfigurationChangedUnlocked(engine) }
    }

    public func engineConfigurationChangedAsync(_ engine: AVAudioEngine?) {
        engineQueue.async { [self] in engineConfigurationChangedUnlocked(engine) }
    }

    private func engineConfigurationChangedUnlocked(_ engine: AVAudioEngine?) {
        guard !stopInProgress else { return }
        guard engine != nil, engine === audioEngine else { return }
        if intent == "recording", availability == "available" { rebuildForRoute("route_change") }
    }

    #if DEBUG
    func debugConfigurationRebuild() {
        onEngineQueue {
            guard !stopInProgress else { return }
            if intent == "recording", availability == "available" { rebuildForRoute("route_change") }
        }
    }
    #endif

    public func mediaServicesReset() {
        onEngineQueue { mediaServicesResetUnlocked() }
    }

    public func mediaServicesResetAsync() {
        engineQueue.async { [self] in mediaServicesResetUnlocked() }
    }

    private func mediaServicesResetUnlocked() {
        guard !stopInProgress else { return }
        guard info != nil else { return }
        if intent == "paused" { return }
        if availability == "available", rebuildForRoute("media_services_reset"), let id = info?.id {
            notifyMediaServicesRestarted(id: id)
            emit("captureAlert", ["id": id, "reason": "media_services_reset",
                                  "message": "Recording restarted after an audio system reset"], retained: true)
        }
    }

    @discardableResult private func rebuildForRoute(_ cause: String) -> Bool {
        suspendForInterruption(cause, notify: false)
        guard availability == "interrupted" else { return false }
        do { try attemptResumeUnlocked(automatic: true) }
        catch { log.error("Route restart failed: \(String(describing: error), privacy: .public)") }
        return availability == "available"
    }

    /// Deterministic simulator probe of the same generation/epoch gate used at attach and on tap.
    public func simulate(_ scenario: String) -> [String: Any] {
        onEngineQueue { simulateUnlocked(scenario) }
    }

    private func simulateUnlocked(_ scenario: String) -> [String: Any] {
        guard scenario == "transitions" else { return ["error": "unknown_scenario"] }
        var gate = CaptureAttemptGate()
        let id = UUID().uuidString
        _ = gate.startSession(id)
        let notice = gate.interrupted()!
        let retry = gate.attempt()!
        let epochDuringRetry = gate.epoch == notice.epoch
        gate.pause()
        let staleTapIgnored = !gate.accepts(notice) && gate.intent == "paused"
        let staleAttachRejected = !gate.mayAttach(retry)
        let pausedCallIgnored = gate.interrupted() == nil && gate.intent == "paused"
        let resumed = gate.resumePaused()!
        let newSegmentAllowed = gate.mayAttach(resumed) && gate.succeeded(resumed)
        let noOldNotice = !gate.accepts(notice)
        gate.stop()
        let stopRejectsAttach = !gate.mayAttach(resumed)
        var manual = CaptureAttemptGate()
        _ = manual.startSession("manual")
        let noEndedNotice = manual.interrupted()!
        let failed = manual.attempt()!
        manual.blocked()
        let noEndedNoticeValid = manual.accepts(noEndedNotice)
        let manualTicket = manual.attempt()!
        let manualAfterFailedRestart = !manual.mayAttach(failed) && manual.succeeded(manualTicket)
        var stoppedBackoff = CaptureAttemptGate()
        _ = stoppedBackoff.startSession("backoff")
        _ = stoppedBackoff.interrupted()
        let pendingBackoff = stoppedBackoff.attempt()!
        stoppedBackoff.stop()
        var refused = CaptureTransitionMachine()
        _ = try? refused.paused(at: 1, audioMs: 0, inputStopped: true)
        _ = refused.resumed(at: 2, audioMs: 0)
        let refusal = refused.blocked(at: 3, audioMs: 0, generation: 2,
                                      reason: "resume_not_allowed")
        let elapsed = CaptureTiming.elapsedMilliseconds(startedAt: 0,
            closedPaused: 7_200_000, pausedSince: nil, now: 18_000_000)
        var result: [String: Any] = ["epochDuringRetry": epochDuringRetry, "staleTapIgnored": staleTapIgnored,
                "staleAttachRejected": staleAttachRejected, "pausedCallIgnored": pausedCallIgnored,
                "newSegmentAllowed": newSegmentAllowed, "noOldNotice": noOldNotice,
                "stopRejectsAttach": stopRejectsAttach, "recordedLimitMs": elapsed,
                "sessionInactive": !graphActive && !hasInput,
                "noEndedNotice": noEndedNoticeValid,
                "manualAfterFailedRestart": manualAfterFailedRestart,
                "stopDuringBackoff": !stoppedBackoff.mayAttach(pendingBackoff),
                "backgroundRefusal": refusal.first?["reason"] as? String == "resume_not_allowed"]
        do { result["live"] = try simulateLivePause() }
        catch { result["live"] = ["error": String(describing: error)] }
        return result
    }

    private func simulateLivePause() throws -> [String: Any] {
        let started = try start(source: "in_app")
        let id = started["id"] as! String
        defer { if info?.id == id { _ = try? discard() } }
        try pause()
        let inactiveOnPause = !hasInput && !graphActive && status()["state"] as? String == "paused"
        interruptionBegan(); interruptionEnded()
        let stayedPaused = status()["state"] as? String == "paused" && !hasInput
        mediaServicesReset()
        try resume()
        let resumedRecording = status()["state"] as? String == "recording" && inputRunning
        let events = try library.readJournal(id)
        let segments = events.filter { $0["e"] as? String == "segment" }.count
        let noPauseSpan = !events.contains { $0["e"] as? String == "span_open" }
        let beforeUnchangedRoute = segments
        routeChanged()
        let routeUnchanged = try library.readJournal(id).filter { $0["e"] as? String == "segment" }.count == beforeUnchangedRoute
        stopInputWithoutBookkeeping() // Simulate a graph that stopped without an interruption notification.
        tapTimeLock.lock(); lastTapAt = retryNow - 4; tapTimeLock.unlock()
        checkDurationLimit()
        let stalledEvents = try library.readJournal(id)
        let stalledRebuild = stalledEvents.contains {
            $0["e"] as? String == "span_open" && $0["reason"] as? String == "stalled"
        } && stalledEvents.filter { $0["e"] as? String == "segment" }.count == segments + 1
        inputMuteChanged(true)
        interruptionBegan()
        let silencedClosedForCall = spans.last?.kind == "silenced" &&
            openSpan?.kind == "omitted" && openSpan?.reason == "interruption"
        _ = try discard()
        return ["inactiveOnPause": inactiveOnPause, "stayedPaused": stayedPaused,
                "resumedRecording": resumedRecording, "newSegment": segments >= 2,
                "noPauseSpan": noPauseSpan, "routeUnchanged": routeUnchanged,
                "stalledRebuild": stalledRebuild, "silencedClosedForCall": silencedClosedForCall,
                "inactiveAfterDiscard": !hasInput && !graphActive]
    }

    /// A stopped recording's save has ended, committed or not, so `finalizing` may be false again. Its own event, not a
    /// second micState: the mic did not change. A web app waiting on a Stop it did not make (the Live Activity's) settles
    /// on it (frontend voiceNoteRecorderController).
    private func emitFinalized(_ id: String) {
        emit("captureFinalized", ["id": id, "finalizing": pendingStopFinalizations > 0])
    }

    private func emitState() {
        let state = statusUnlocked().merging(["at": wallClock.nowMilliseconds()]) { _, newer in newer }
        emit("micState", state, retained: true)
        micStateChanged?(state)
    }

    private static func spanObject(_ span: MissingAudioSpan) -> [String: Any] {
        ["kind": span.kind, "reason": span.reason, "startedAt": span.startedAt,
         "endedAt": span.endedAt as Any? ?? NSNull(), "atAudioMs": span.atAudioMs, "audioMs": span.audioMs]
    }

    private func makeSidecar(_ session: SessionInfo, duration: Int64, wallMs: Int64,
                             pausedMs: Int64, spans: [MissingAudioSpan], recovered: Bool,
                             endedUnexpectedly: Bool, lastHeartbeatAt: Int64?,
                             input: [String: Any]?, noSignalMs: Int64 = 0,
                             firstAudioAt: Int64? = nil, captureStoppedAt: Int64? = nil) -> [String: Any] {
        SidecarFactory.v2(session: session, durationMs: duration, wallMs: wallMs,
                          pausedMs: pausedMs, spans: spans, input: input,
                          recovered: recovered, endedUnexpectedly: endedUnexpectedly,
                          lastHeartbeatAt: lastHeartbeatAt, noSignalMs: noSignalMs,
                          firstAudioAt: firstAudioAt, captureStoppedAt: captureStoppedAt)
    }

    private func recoverSession(_ id: String) throws {
        guard !library.isLiveCapture(id) else { return }
        if FileManager.default.fileExists(atPath: library.sidecarURL(id).path) {
            try library.cleanupCommittedSession(id)
            return
        }
        if !FileManager.default.fileExists(atPath: library.journalURL(id).path) {
            // A concurrent commit may have published the note after the sidecar check above.
            try library.deleteUncommitted(id)
            return
        }
        let events = try library.readJournal(id)
        guard let first = events.first, first["e"] as? String == "session",
              let startedAt = first["t"] as? Int64 else { throw CaptureError.io("invalid session journal") }
        let recovered = try JournalRecovery(events: events)
        let lastIntent = events.last(where: { $0["e"] as? String == "intent" })
        let pausedAt = lastIntent?["value"] as? String == "paused" ? lastIntent?["t"] as? Int64 : nil
        let now = wallClock.nowMilliseconds()
        let configuredIdle = UserDefaults.standard.object(forKey: "exo.voiceNotes.pauseIdleLimitMs") as? Int64
        let idleLimit = min(3_600_000, max(1_000, configuredIdle ?? 3_600_000))
        if let pausedAt, !events.contains(where: { $0["e"] as? String == "stop" }) {
            if now - pausedAt < idleLimit {
                try adoptParkedSession(id, events: events, startedAt: startedAt, pausedAt: pausedAt,
                                       recovered: recovered)
                return
            }
            let a = events.last?["a"] as? Int64 ?? 0
            try library.appendJournal(id, ["e": "intent", "t": now, "a": a,
                                           "value": "stopped", "by": "pause_timeout"])
            try library.appendJournal(id, ["e": "stop", "t": now, "a": a,
                                           "reason": "pause_timeout"], fullSync: true)
            return try recoverSession(id)
        }
        let segments = try RecordingFinalizer.segments(in: library.sessionURL(id))
        let frames = try segments.reduce(0) { sum, path in sum + ADTS.fullFrameCount(try Data(contentsOf: path)) }
        guard frames > 0 else { try library.deleteUncommitted(id); return }
        let option = events.last(where: { $0["e"] as? String == "options" }) ??
            (first["options"] as? [String: Any] ?? [:])
        let session = SessionInfo(id: id, rate: first["rate"] as? Int ?? 48_000,
                                  bitrate: first["bitrate"] as? Int ?? 64_000,
                                  maxDurationMs: first["maxDurationMs"] as? Int64 ?? 10_800_000,
                                  source: first["source"] as? String ?? "in_app", owner: recovered.owner,
                                  transitionGen: first["transitionGen"] as? Int64 ?? 0,
                                  options: CaptureOptions(transcriber: option["transcriber"] as? String ?? "on-device",
                                                          identifySpeakers: option["identifySpeakers"] as? Bool ?? false,
                                                          uploadAudio: option["uploadAudio"] as? Bool),
                                  startedAt: startedAt)
        var sidecar = makeSidecar(session, duration: Int64(frames) * 1024 * 1000 / 48_000,
                                  wallMs: recovered.wallMs, pausedMs: recovered.pausedMs,
                                  spans: recovered.spans, recovered: true,
                                  endedUnexpectedly: recovered.endedUnexpectedly,
                                  lastHeartbeatAt: recovered.lastHeartbeatAt, input: recovered.input,
                                  firstAudioAt: recovered.firstAudioAt,
                                  captureStoppedAt: recovered.captureStoppedAt)
        if events.last(where: { $0["e"] as? String == "stop" })?["reason"] as? String == "pause_timeout" {
            sidecar["exitReason"] = "pause_timeout"
        }
        let muxConfig = self.muxConfig()
        let committed = try library.commit(id, sidecar: sidecar) { staged in
            try RecordingFinalizer.mux(segments: segments,
                                       expectedAudioMs: sidecar["durationMs"] as? Int64 ?? 0, to: staged,
                                       config: muxConfig)
        }
        try library.clearRecoveryFailure(id)
        engineQueue.async { [weak self] in
            guard let self else { return }
            #if DEBUG
            if !self.debugTesting {
                CaptureNotifications.recovered(id: id, pauseTimedOut: committed["exitReason"] as? String == "pause_timeout")
            }
            #else
            CaptureNotifications.recovered(id: id, pauseTimedOut: committed["exitReason"] as? String == "pause_timeout")
            #endif
            self.emit("recovered", committed, retained: true)
            self.emit("committed", committed, retained: true)
        }
    }

    private func adoptParkedSession(_ id: String, events: [[String: Any]], startedAt: Int64,
                                    pausedAt: Int64, recovered: JournalRecovery) throws {
        let first = events[0]
        let segments = try RecordingFinalizer.segments(in: library.sessionURL(id))
        let frames = try segments.reduce(Int64(0)) { sum, path in
            sum + Int64(try ADTS.fullFrameCount(Data(contentsOf: path)))
        }
        guard frames > 0 else { try library.deleteUncommitted(id); return }
        let choice = events.last(where: { $0["e"] as? String == "options" }) ??
            (first["options"] as? [String: Any] ?? [:])
        let session = SessionInfo(id: id, rate: first["rate"] as? Int ?? 48_000,
                                  bitrate: first["bitrate"] as? Int ?? 64_000,
                                  maxDurationMs: first["maxDurationMs"] as? Int64 ?? 10_800_000,
                                  source: first["source"] as? String ?? "in_app", owner: recovered.owner,
                                  transitionGen: first["transitionGen"] as? Int64 ?? 0,
                                  options: CaptureOptions(transcriber: choice["transcriber"] as? String ?? "on-device",
                                                          identifySpeakers: choice["identifySpeakers"] as? Bool ?? false,
                                                          uploadAudio: choice["uploadAudio"] as? Bool),
                                  startedAt: startedAt)
        let lastSegment = events.compactMap { $0["e"] as? String == "segment" ? $0["index"] as? Int : nil }.last ?? 0
        try onEngineQueue {
            guard info == nil else {
                // A cold quick action may start a new capture before the launch sweep arrives.
                // Surface the parked recording in this pass so it is not silently skipped.
                emit("recoveryFailed", ["id": id, "reason": "Paused recording is waiting while another recording is active"], retained: true)
                return
            }
            try library.adoptParkedSession(id)
            info = session; options = session.options; intent = "paused"; availability = "available"
            reason = "user"; audioMs = frames * 1024 * 1000 / 48_000
            let lastT = events.last?["t"] as? Int64 ?? pausedAt
            pausedMs = max(0, recovered.pausedMs - max(0, lastT - pausedAt))
            pausedSince = pausedAt; spans = recovered.spans
            writer = AacAdtsWriter(parkedLibrary: library, id: id, lastSegment: lastSegment,
                                   audioFrames: frames * 1024, clock: wallClock)
            var next = CaptureTransitionMachine()
            _ = try next.paused(at: pausedAt, audioMs: audioMs, inputStopped: true)
            transitions = next
            _ = attempts.startSession(id); attempts.pause()
            captureSessionStarted?()
            emitState(); presentRecorderUnlocked()
        }
    }

    public func retryRecovery(_ id: String) throws {
        guard RecordingLibrary.validID(id) else { throw CaptureError.invalidArgument }
        guard claimRecovery(id) else { throw CaptureError.recordingInProgress }
        defer { releaseRecovery(id) }
        try library.prepareRecoveryRetry(id)
        try library.beginRecoveryAttempt(id)
        do { try recoverSession(id); try library.clearRecoveryFailure(id) }
        catch { try? library.noteRecoveryFailure(id, reason: String(describing: error)); throw error }
    }

    public func discardFailedRecording(_ id: String) throws {
        try library.discardFailedRecording(id)
    }

    private func importLegacyOrphans() throws {
        let files = try FileManager.default.contentsOfDirectory(at: library.root, includingPropertiesForKeys: [.creationDateKey])
        for audio in files where audio.pathExtension == "m4a" {
            let id = audio.deletingPathExtension().lastPathComponent
            guard RecordingLibrary.validID(id),
                  !FileManager.default.fileExists(atPath: library.sessionURL(id).path),
                  !FileManager.default.fileExists(atPath: library.url("quarantine/\(id).session").path),
                  !FileManager.default.fileExists(atPath: library.url("quarantine/\(id).recovery.json").path),
                  !FileManager.default.fileExists(atPath: library.url("tombstones/\(id)").path) else { continue }
            if FileManager.default.fileExists(atPath: library.sidecarURL(id).path),
               (try? library.readSidecar(id)) != nil { continue }
            do {
                try library.probeLegacy(id) {
                let asset = AVURLAsset(url: audio)
                let seconds = CMTimeGetSeconds(asset.duration)
                guard !asset.tracks(withMediaType: .audio).isEmpty, seconds.isFinite, seconds >= 0.5 else {
                    return nil
                }
                let started = Int64(((try? audio.resourceValues(forKeys: [.creationDateKey]).creationDate) ?? Date()).timeIntervalSince1970 * 1000)
                let session = SessionInfo(id: id, source: "in_app", owner: nil,
                                          transitionGen: 0, options: CaptureOptions(), startedAt: started)
                var item = SidecarFactory.v2(session: session, durationMs: Int64(seconds * 1000),
                                              wallMs: Int64(seconds * 1000), pausedMs: 0, spans: [], input: nil,
                                              recovered: true, endedUnexpectedly: false,
                                              lastHeartbeatAt: nil)
                item["legacyImport"] = true; item["ownerUnknown"] = true
                item["sizeBytes"] = (try? audio.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
                return item
                }
            } catch {
                log.error("Legacy import failed for \(id, privacy: .public): \(String(describing: error), privacy: .public)")
                self.engineQueue.async { [weak self] in
                    self?.emit("recoveryFailed", ["id": id, "reason": String(describing: error)], retained: true)
                }
            }
        }
    }
}

public enum ExoCaptureBootstrap {
    public static func start() {
        if Thread.isMainThread {
            let active = MainActor.assumeIsolated { UIApplication.shared.applicationState == .active }
            CaptureEngine.shared.setAppActiveAsync(active)
        }
        CaptureEngine.shared.requestRecovery()
        let center = NotificationCenter.default
        center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: nil) { note in
            guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                  let kind = AVAudioSession.InterruptionType(rawValue: raw) else { return }
            if kind == .began {
                let reason = note.userInfo?[AVAudioSessionInterruptionReasonKey] as? UInt
                if reason == AVAudioSession.InterruptionReason.appWasSuspended.rawValue {
                    CaptureEngine.shared.appWasSuspendedAsync()
                } else { CaptureEngine.shared.interruptionBeganAsync() }
            }
            else { CaptureEngine.shared.interruptionEndedAsync() }
        }
        center.addObserver(forName: AVAudioApplication.inputMuteStateChangeNotification, object: nil, queue: nil) { _ in
            CaptureEngine.shared.inputMuteChangedAsync(AVAudioApplication.shared.isInputMuted)
        }
        center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: nil) { note in
            guard let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
                  let reason = AVAudioSession.RouteChangeReason(rawValue: raw),
                  reason != .categoryChange else { return }
            CaptureEngine.shared.routeChangedAsync()
        }
        center.addObserver(forName: Notification.Name("AVAudioEngineConfigurationChangeNotification"), object: nil, queue: nil) { note in
            CaptureEngine.shared.engineConfigurationChangedAsync(note.object as? AVAudioEngine)
        }
        center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: nil) { _ in
            CaptureEngine.shared.mediaServicesResetAsync()
        }
        center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
            CaptureEngine.shared.setAppActiveAsync(true)
        }
        center.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { _ in
            CaptureEngine.shared.setAppActiveAsync(false)
        }
        let syncBattery: (Notification) -> Void = { _ in
            CaptureEngine.shared.updateBatterySnapshot(
                unplugged: UIDevice.current.batteryState == .unplugged,
                level: UIDevice.current.batteryLevel
            )
        }
        center.addObserver(forName: UIDevice.batteryLevelDidChangeNotification, object: nil, queue: .main, using: syncBattery)
        center.addObserver(forName: UIDevice.batteryStateDidChangeNotification, object: nil, queue: .main, using: syncBattery)
    }
}
