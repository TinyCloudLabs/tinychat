#if os(iOS)
import ExoCapture
#endif
import Foundation

public enum ExoSttBootstrap {
    public static func start() {
        #if os(iOS)
        _ = install
        #endif
    }

    #if os(iOS)
    private static let install: Void = {
        CaptureEngine.shared.installTranscriptionHooks(
            started: { TranscriptionQueue.shared.captureStarted() },
            ended: { TranscriptionQueue.shared.captureEnded() },
            committed: { TranscriptionQueue.shared.reconcile() },
            startup: { TranscriptionQueue.shared.reconcileAtLaunch() }
        )
        DispatchQueue.global(qos: .utility).async { removeDownloadedModels() }
    }()

    /// Builds before TC-919 transcribed with a downloaded Parakeet model (~640 MB) kept under
    /// Application Support/models; Apple's built-in speech replaced it, so any left on this phone is deleted.
    private static func removeDownloadedModels() {
        UserDefaults.standard.removeObject(forKey: "exo.stt.autoDownload")
        let models = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("models", isDirectory: true)
        guard FileManager.default.fileExists(atPath: models.path) else { return }
        do { try FileManager.default.removeItem(at: models) }
        catch { NSLog("ExoStt could not remove the old downloaded models: %@", String(describing: error)) }
    }
    #endif
}
