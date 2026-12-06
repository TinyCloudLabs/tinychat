import AppIntents
import Foundation
import os
#if !EXO_WIDGET_EXTENSION
import AVFoundation
import CaptureCore
import ExoCapture
import UIKit
#endif

// Compiled into the app and the ExoWidgets extension. The control and the Live Activity's Stop button name these
// intents; as AudioRecordingIntent + LiveActivityIntent they always perform in the app process, which owns the
// capture engine. The extension's copies only describe them.

private let intentLog = Logger(subsystem: "xyz.tinycloud.exo", category: "shortcuts")

/// The Control Center / Lock Screen control. Records in the background with the Live Activity (tapping that opens
/// the recorder); it comes forward only to ask for the microphone the first time, or when iOS refuses to start
/// the microphone in the background.
struct RecordControlIntent: AudioRecordingIntent, LiveActivityIntent {
    static let title: LocalizedStringResource = "Record"
    static let description = IntentDescription("Starts recording a voice note in TinyCloud One.")
    static let isDiscoverable = false
    static let supportedModes: IntentModes = [.background, .foreground(.dynamic)]

    func perform() async throws -> some IntentResult {
        #if EXO_WIDGET_EXTENSION
        intentLog.error("EXO_SHORTCUT RecordControlIntent reached the widget extension")
        return .result()
        #else
        let context = systemContext.currentMode
        let foreground: RecordingShortcut.Foreground = context == .foreground ? .already
            : context.canContinueInForeground ? .available { try await continueInForeground(alwaysConfirm: false) }
            : .unavailable
        _ = try await RecordingShortcut.start(.control, foreground: foreground)
        return .result()
        #endif
    }
}

/// "Stop recording in TinyCloud One", and the Live Activity's Stop button. The note is saved natively; a web app
/// showing the recording sees it idle, and lands the note like its own Stop (frontend voiceNoteRecorderController).
struct StopRecordingIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "Stop Recording"
    static let description = IntentDescription("Stops and saves the voice note TinyCloud One is recording.")
    static let supportedModes: IntentModes = .background

    func perform() async throws -> some IntentResult {
        #if EXO_WIDGET_EXTENSION
        intentLog.error("EXO_SHORTCUT StopRecordingIntent reached the widget extension")
        return .result()
        #else
        try await RecordingShortcut.stop()
        return .result()
        #endif
    }
}

#if !EXO_WIDGET_EXTENSION
/// "Start recording in TinyCloud One": Siri, Spotlight, the Shortcuts app and the Action button.
/// Recording starts in the background (so it works from the Lock Screen, with the Live Activity), then the app
/// comes forward on the recorder when the phone allows it.
struct StartRecordingIntent: AudioRecordingIntent, LiveActivityIntent {
    static let title: LocalizedStringResource = "Record a Voice Note"
    static let description = IntentDescription("Starts recording a voice note in TinyCloud One.")
    static let supportedModes: IntentModes = [.background, .foreground(.dynamic)]

    func perform() async throws -> some IntentResult {
        let context = systemContext.currentMode
        let foreground: RecordingShortcut.Foreground = context == .foreground ? .already
            : context.canContinueInForeground ? .available { try await continueInForeground(alwaysConfirm: false) }
            : .unavailable
        let landed = try await RecordingShortcut.start(.intent, foreground: foreground)
        // Land on the recorder. `start` already came forward if it had to.
        if !landed, case .available(let bringForward) = foreground {
            await RecordingShortcut.bringForwardBestEffort(bringForward)
            // If Live Activity couldn't start in the background, retry now that the app is foregrounded.
            if !CaptureLiveActivity.hasActiveActivity {
                await CaptureLiveActivity.refresh()
            }
        }
        return .result()
    }
}

struct TinyCloudHomeShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: StartRecordingIntent(), phrases: [
            "Start recording in \(.applicationName)",
            "Record a note in \(.applicationName)",
            "Record a voice note in \(.applicationName)",
            "New voice note in \(.applicationName)",
            "Record in \(.applicationName)",
        ], shortTitle: "Record", systemImageName: "mic.fill")
        AppShortcut(intent: StopRecordingIntent(), phrases: [
            "Stop recording in \(.applicationName)",
        ], shortTitle: "Stop Recording", systemImageName: "stop.fill")
    }
}

enum RecordingShortcutError: Error, CustomLocalizedStringResourceConvertible {
    case microphoneDenied
    case microphoneNeedsApp
    case insufficientStorage
    case backgroundUnavailable
    case startFailed(String)
    case stopFailed(String)

    var localizedStringResource: LocalizedStringResource {
        switch self {
        case .microphoneDenied:
            "TinyCloud One can't use the microphone. Allow it in Settings, then try again."
        case .microphoneNeedsApp:
            "Open TinyCloud One once to allow the microphone, then try again."
        case .insufficientStorage:
            "Not enough free storage on this iPhone to record a voice note."
        case .backgroundUnavailable:
            "Couldn't start the microphone in the background. Unlock your iPhone or open TinyCloud One to record."
        case .startFailed(let detail):
            "Couldn't start recording (\(detail)). Open TinyCloud One to record."
        case .stopFailed(let detail):
            "Couldn't stop recording (\(detail)). Open TinyCloud One to stop it."
        }
    }
}

/// The app side of every recording shortcut: microphone permission, then the engine's shared start.
@MainActor enum RecordingShortcut {
    enum Foreground {
        /// The app is on screen (the quick action, or an intent that already runs in the foreground).
        case already
        /// The intent runs in the background and may come forward.
        case available(() async throws -> Void)
        /// Background only, for example on the Lock Screen.
        case unavailable
    }

    /// Starts (or presents) a recording. Returns whether it brought the app forward to do so.
    @discardableResult
    static func start(_ source: ShortcutSource, foreground: Foreground) async throws -> Bool {
        CaptureLiveActivity.ensureInstalled()
        var cameForward = false
        switch AVAudioApplication.shared.recordPermission {
        case .granted: break
        case .denied: throw RecordingShortcutError.microphoneDenied
        default:
            // The permission prompt needs the app on screen.
            switch foreground {
            case .already: break
            case .available(let bringForward):
                try await bringForwardForStart(bringForward)
                cameForward = true
            case .unavailable: throw RecordingShortcutError.microphoneNeedsApp
            }
            guard await AVAudioApplication.requestRecordPermission() else { throw RecordingShortcutError.microphoneDenied }
        }
        let outcome: ShortcutStartOutcome
        do {
            outcome = try await CaptureEngine.shared.startFromShortcutAsync(source)
        } catch {
            intentLog.error("EXO_SHORTCUT start failed source=\(source.rawValue, privacy: .public) cameForward=\(cameForward, privacy: .public) error=\(String(describing: error), privacy: .public)")
            guard !cameForward, shouldRetryInForeground(error), case .available(let bringForward) = foreground else {
                throw mapStartError(error, inBackground: !cameForward)
            }
            intentLog.notice("EXO_SHORTCUT retrying in foreground after background failure")
            await bringForwardBestEffort(bringForward)
            cameForward = true
            do {
                outcome = try await CaptureEngine.shared.startFromShortcutAsync(source)
            } catch {
                intentLog.error("EXO_SHORTCUT foreground retry failed source=\(source.rawValue, privacy: .public) error=\(String(describing: error), privacy: .public)")
                throw mapStartError(error, inBackground: false)
            }
        }
        // Ensure a Live Activity is active for both fresh and already-running recordings (AudioRecordingIntent requirement).
        if !CaptureLiveActivity.hasActiveActivity {
            await CaptureLiveActivity.refresh()
        }
        switch outcome {
        case .started(let id): intentLog.notice("EXO_SHORTCUT started source=\(source.rawValue, privacy: .public) id=\(id, privacy: .public)")
        case .presentedExisting: intentLog.notice("EXO_SHORTCUT presented existing recording source=\(source.rawValue, privacy: .public)")
        }
        return cameForward
    }

    static func bringForwardBestEffort(_ bringForward: () async throws -> Void) async {
        do {
            try await bringForward()
        } catch {
            // UIKit on iOS 26 can report UISceneConnectionOptionDefinitionError (code 4) even after activating the scene.
            intentLog.error("EXO_SHORTCUT continueInForeground reported error: \(String(describing: error), privacy: .public)")
        }
        if UIApplication.shared.applicationState != .active {
            // Give the newly activated scene a brief beat to become active before retrying hardware audio.
            for _ in 0..<6 where UIApplication.shared.applicationState != .active {
                try? await Task.sleep(for: .milliseconds(50))
            }
        }
    }

    private static func bringForwardForStart(_ bringForward: () async throws -> Void) async throws {
        do {
            try await bringForward()
        } catch {
            intentLog.error("EXO_SHORTCUT continueInForeground for permission reported error: \(String(describing: error), privacy: .public)")
            for _ in 0..<6 where UIApplication.shared.applicationState != .active {
                try? await Task.sleep(for: .milliseconds(50))
            }
            if UIApplication.shared.applicationState != .active {
                throw RecordingShortcutError.microphoneNeedsApp
            }
        }
    }

    private static func shouldRetryInForeground(_ error: Error) -> Bool {
        if let shortcutError = error as? RecordingShortcutError {
            switch shortcutError {
            case .microphoneDenied, .insufficientStorage: return false
            default: return true
            }
        }
        return ShortcutStartFailurePolicy.shouldRetryInForeground(error)
    }

    private static func mapStartError(_ error: Error, inBackground: Bool) -> RecordingShortcutError {
        if let shortcutError = error as? RecordingShortcutError { return shortcutError }
        if let captureError = error as? CaptureError, captureError == .insufficientStorage {
            return .insufficientStorage
        }
        if inBackground && ShortcutStartFailurePolicy.isBackgroundAudioRefusal(error) {
            return .backgroundUnavailable
        }
        return .startFailed(ShortcutStartFailurePolicy.shortDetail(for: error))
    }

    /// Stops the live recording. Returns once the microphone is off; saving continues natively (with a background
    /// task and launch recovery), so a slow or failed save is not reported as a failed Stop.
    static func stop() async throws {
        CaptureLiveActivity.ensureInstalled()
        await CaptureEngine.shared.waitUntilReady()
        var stopping = true
        var inputError: Error?
        CaptureEngine.shared.stop { result in
            guard case .failure(let error) = result, (error as? CaptureError) != .notRecording else { return }
            if stopping { inputError = error }  // the input would not stop: the recording is still live
            else { intentLog.error("EXO_SHORTCUT stop did not save: \(String(describing: error), privacy: .public)") }
        }
        stopping = false
        if let inputError {
            intentLog.error("EXO_SHORTCUT stop failed: \(String(describing: inputError), privacy: .public)")
            throw RecordingShortcutError.stopFailed(ShortcutStartFailurePolicy.shortDetail(for: inputError))
        }
    }
}
#endif
