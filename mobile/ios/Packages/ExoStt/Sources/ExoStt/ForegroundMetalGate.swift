import Foundation
#if os(iOS)
import UIKit
#endif

/// Keeps GPU (Metal) work to the time the app is open. iOS does not let a backgrounded app submit GPU work,
/// so a model that decodes on the GPU (`foregroundOnly`) asks `beginWindow()` before each window and stops
/// between tokens once `isForeground` turns false. The flag drops the instant the app resigns active, ahead of
/// backgrounding; a bounded background task then waits (`waitForIdle`) for the window in flight to stop before
/// the app is suspended. `onForeground` runs when the app is active again, which resumes the paused queue.
public final class ForegroundMetalGate: @unchecked Sendable {
    public static let shared = ForegroundMetalGate()

    private let condition = NSCondition()
    private var foreground: Bool
    private var inFlight = 0
    private var handlers: [() -> Void] = []

    init(isForeground: Bool = true) {
        foreground = isForeground
    }

    public var isForeground: Bool {
        condition.lock(); defer { condition.unlock() }
        return foreground
    }

    /// Adds a callback for the app becoming active again after `didEnterBackground`.
    public func onForeground(_ handler: @escaping () -> Void) {
        condition.lock(); defer { condition.unlock() }
        handlers.append(handler)
    }

    /// Starts one GPU window; false (nothing may start) while the app is not in the foreground. Every `true`
    /// must be followed by `endWindow()`.
    func beginWindow() -> Bool {
        condition.lock(); defer { condition.unlock() }
        guard foreground else { return false }
        inFlight += 1
        return true
    }

    func endWindow() {
        condition.lock(); defer { condition.unlock() }
        inFlight = max(0, inFlight - 1)
        if inFlight == 0 { condition.broadcast() }
    }

    var windowsInFlight: Int {
        condition.lock(); defer { condition.unlock() }
        return inFlight
    }

    /// The app is resigning active or going to the background: no new GPU work starts from now on.
    func didEnterBackground() {
        condition.lock(); foreground = false; condition.unlock()
    }

    /// The app is active again: GPU work may run, and the paused queue is resumed.
    func didBecomeActive() {
        condition.lock()
        let resumed = !foreground
        foreground = true
        let callbacks = handlers
        condition.unlock()
        if resumed { for callback in callbacks { callback() } }
    }

    /// Waits until no window is in flight; false if `timeout` passed first.
    @discardableResult
    func waitForIdle(timeout: TimeInterval) -> Bool {
        condition.lock(); defer { condition.unlock() }
        let deadline = Date().addingTimeInterval(timeout)
        while inFlight > 0 {
            if !condition.wait(until: deadline) { return inFlight == 0 }
        }
        return true
    }

    #if os(iOS)
    /// How long backgrounding waits for a window in flight to stop. A window stops between tokens, so this is a bound, not the usual wait.
    static let flushTimeout: TimeInterval = 10

    private var observers: [NSObjectProtocol] = []

    /// Observes the app's lifecycle. Call once, on the main thread, at launch.
    @MainActor
    public func installObservers() {
        guard observers.isEmpty else { return }
        if UIApplication.shared.applicationState == .background { didEnterBackground() }
        let center = NotificationCenter.default
        for name in [UIApplication.willResignActiveNotification, UIApplication.didEnterBackgroundNotification,
                     UIScene.didEnterBackgroundNotification] {
            observers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.backgrounding() }
            })
        }
        for name in [UIApplication.didBecomeActiveNotification, UIScene.willEnterForegroundNotification] {
            observers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                self?.didBecomeActive()
            })
        }
    }

    /// Stops new GPU work at once, and holds a bounded background task until the window in flight has stopped.
    @MainActor
    private func backgrounding() {
        didEnterBackground()
        guard windowsInFlight > 0 else { return }
        let app = UIApplication.shared
        var task = UIBackgroundTaskIdentifier.invalid
        let finish = {
            guard task != .invalid else { return }
            app.endBackgroundTask(task)
            task = .invalid
        }
        task = app.beginBackgroundTask(withName: "xyz.tinycloud.exo.stt.gpu-flush") { finish() }
        DispatchQueue.global(qos: .userInitiated).async { [self] in
            waitForIdle(timeout: Self.flushTimeout)
            DispatchQueue.main.async { finish() }
        }
    }
    #endif
}
