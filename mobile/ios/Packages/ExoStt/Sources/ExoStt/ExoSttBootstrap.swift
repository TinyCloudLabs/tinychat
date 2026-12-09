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
        // The lifecycle observers themselves are installed by the app (`ForegroundMetalGate.installObservers()`).
        ForegroundMetalGate.shared.onForeground { TranscriptionQueue.shared.resumeFromBackground() }
        DispatchQueue.global(qos: .utility).async {
            UserDefaults.standard.removeObject(forKey: "exo.stt.autoDownload")
            let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            removeLegacyModels(applicationSupport: support)
        }
    }()
    #endif

    /// The sherpa-onnx models builds before TC-919 downloaded (about 640 MB) under `Application Support/models`.
    /// Only these folders are ever removed; today's models live in `exo-stt-models`, which this never touches.
    static let legacyModelFolders = ["parakeet-tdt-0.6b-v3-int8", "parakeet-tdt-110m-en-int8", "silero-vad", "diarization"]

    /// The legacy folders to remove: each one that exists as a real folder (a link is left alone, not followed).
    static func legacyModelDirectories(applicationSupport: URL) -> [URL] {
        let models = applicationSupport.appendingPathComponent("models", isDirectory: true)
        guard !ModelStore.isSymbolicLink(models) else { return [] }
        return legacyModelFolders.map { models.appendingPathComponent($0, isDirectory: true) }.filter { folder in
            var info = stat()
            guard lstat(folder.path, &info) == 0 else { return false }
            return (info.st_mode & S_IFMT) == S_IFDIR
        }
    }

    /// Removes the legacy downloaded models, then `models` itself once it is empty.
    static func removeLegacyModels(applicationSupport: URL) {
        let fileManager = FileManager.default
        for folder in legacyModelDirectories(applicationSupport: applicationSupport) {
            do { try fileManager.removeItem(at: folder) }
            catch { NSLog("ExoStt could not remove an old downloaded model: %@", String(describing: error)) }
        }
        let models = applicationSupport.appendingPathComponent("models", isDirectory: true)
        guard !ModelStore.isSymbolicLink(models),
              let remaining = try? fileManager.contentsOfDirectory(atPath: models.path), remaining.isEmpty else { return }
        try? fileManager.removeItem(at: models)
    }
}
