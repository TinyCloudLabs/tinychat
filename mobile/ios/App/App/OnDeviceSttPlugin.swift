import Capacitor
import ExoStt
import Foundation

@objc(OnDeviceSttPlugin)
public final class OnDeviceSttPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "OnDeviceSttPlugin"
    public let jsName = "OnDeviceStt"
    public var pluginMethods: [CAPPluginMethod] {
        ["status", "installSpeechAssets", "selectModel", "downloadModel", "cancelDownload", "deleteModel",
         "downloadNow", "deleteModels", "enqueue", "enqueueAgain", "cancel"]
            .map { CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise) }
    }

    private let assets = AppleSpeechAssets.shared
    private let store = ModelStore.shared
    private let queue = TranscriptionQueue.shared

    override public func load() {
        queue.onQueueChanged = { [weak self] in self?.emitStatus() }
        assets.onChanged = { [weak self] in self?.emitStatus() }
        store.onChanged = { [weak self] in self?.emitStatus() }
        queue.onProgress = { [weak self] id, percent in
            DispatchQueue.main.async { self?.notifyListeners("progress", data: ["id": id, "percent": percent]) }
        }
        queue.onTranscribed = { [weak self] id, outcome in
            DispatchQueue.main.async { self?.notifyListeners("transcribed", data: ["id": id, "outcome": outcome], retainUntilConsumed: true) }
        }
        queue.onFailed = { [weak self] id, code, message in
            DispatchQueue.main.async { self?.notifyListeners("failed", data: ["id": id, "code": code, "message": message], retainUntilConsumed: true) }
        }
    }

    /// Never reports before the first asset check has finished, so the app never sees a made-up "unsupported".
    private func emitStatus() {
        assets.whenChecked { [weak self] in
            DispatchQueue.main.async { self?.notifyListeners("status", data: self?.statusDict() ?? [:], retainUntilConsumed: true) }
        }
    }

    /// The local models this iPhone can run (Apple's built-in speech first), the chosen one, and the queue.
    /// `download` stays the OS's speech-asset install; each downloadable model reports its own progress.
    private func statusDict() -> [String: Any] {
        let (state, install) = assets.current
        let selected = store.selectedModelId
        let models: [[String: Any]] = store.eligible.map { spec in
            if spec.builtIn {
                let rowState: String
                if state == .ready { rowState = "ready" }
                else if install == .running { rowState = "downloading" }
                else if install == .failed { rowState = "failed" }
                else { rowState = "absent" }
                return ["id": spec.id, "label": spec.label, "state": rowState, "bytes": 0, "totalBytes": 0,
                        "builtIn": true, "foregroundOnly": false, "error": NSNull()]
            }
            let model = store.status(spec.id)
            return ["id": spec.id, "label": spec.label, "state": model.state.rawValue, "bytes": Int(model.bytes),
                    "totalBytes": Int(spec.totalBytes), "builtIn": false, "foregroundOnly": spec.foregroundOnly,
                    "error": model.error.map { $0 as Any } ?? NSNull()]
        }
        return [
            "models": models, "selectedModel": selected, "engine": OnDeviceModelCatalog.engine(for: selected),
            "appleSpeech": state.rawValue, "pausedReason": queue.pausedReason.map { $0 as Any } ?? NSNull(),
            "pack": "full", "autoDownload": false,
            "download": ["policy": "system", "state": install.rawValue],
            "queue": queue.queueSnapshot(),
        ]
    }

    @objc public func status(_ call: CAPPluginCall) {
        assets.whenChecked { [self] in call.resolve(statusDict()) }
    }

    @objc public func installSpeechAssets(_ call: CAPPluginCall) {
        Task {
            do {
                try await assets.installAssets()
                queue.reconcile()
                call.resolve()
            } catch {
                call.reject("Could not get speech from iOS", "asset_install_failed", error)
            }
        }
    }

    /// Chooses the model that transcribes. Never starts a download.
    @objc public func selectModel(_ call: CAPPluginCall) {
        guard let id = call.getString("id") else { call.reject("id is required", "invalid_argument"); return }
        do {
            try store.select(id)
        } catch {
            call.reject("This model is not available on this iPhone", "model_unavailable", error)
            return
        }
        queue.modelSelectionChanged()
        emitStatus()
        call.resolve()
    }

    /// Downloads and verifies a model; resolves once it is ready to transcribe.
    @objc public func downloadModel(_ call: CAPPluginCall) {
        guard let id = call.getString("id") else { call.reject("id is required", "invalid_argument"); return }
        download(id, call)
    }

    private func download(_ id: String, _ call: CAPPluginCall) {
        Task.detached(priority: .utility) { [store, queue] in
            do {
                try await store.download(id)
                queue.modelSelectionChanged()
                call.resolve()
            } catch let error as ModelStoreError {
                switch error {
                case .cancelled: call.reject("The download was cancelled", "download_cancelled", error)
                case .unavailable, .builtIn: call.reject("This model is not available to download", "model_unavailable", error)
                default: call.reject(error.description, "download_failed", error)
                }
            } catch {
                call.reject(error.localizedDescription, "download_failed", error)
            }
        }
    }

    /// Stops the download of `id`, or of every model without one.
    @objc public func cancelDownload(_ call: CAPPluginCall) {
        store.cancelDownload(call.getString("id"))
        call.resolve()
    }

    /// Removes a downloaded model; Apple Speech is chosen if it was the chosen one. A note decoding with it
    /// stops at its next window and continues with Apple Speech.
    @objc public func deleteModel(_ call: CAPPluginCall) {
        guard let id = call.getString("id") else { call.reject("id is required", "invalid_argument"); return }
        if OnDeviceModelCatalog.spec(id)?.builtIn == true {
            call.reject("Apple Speech is built into iOS", "builtin_model")
            return
        }
        DispatchQueue.global(qos: .utility).async { [store, queue] in
            do {
                try store.delete(id)
                queue.modelSelectionChanged()
                call.resolve()
            } catch {
                call.reject("Could not remove this model", "delete_failed", error)
            }
        }
    }

    /// Gets the chosen model: Apple's speech assets from iOS, or the chosen download.
    @objc public func downloadNow(_ call: CAPPluginCall) {
        let selected = store.selectedModelId
        if selected == OnDeviceModelCatalog.appleSpeechId {
            installSpeechAssets(call)
        } else {
            download(selected, call)
        }
    }

    /// Removes every downloaded model; Apple Speech is chosen.
    @objc public func deleteModels(_ call: CAPPluginCall) {
        DispatchQueue.global(qos: .utility).async { [store, queue] in
            var failure: Error?
            for spec in OnDeviceModelCatalog.all where !spec.builtIn {
                do { try store.delete(spec.id) } catch { failure = error }
            }
            queue.modelSelectionChanged()
            if let failure { call.reject("Could not remove the downloaded models", "delete_failed", failure) } else { call.resolve() }
        }
    }

    @objc public func enqueue(_ call: CAPPluginCall) {
        guard let id = call.getString("id") else { call.reject("id is required", "invalid_argument"); return }
        queue.enqueue(id: id, accepted: { accepted in
            if accepted { call.resolve() } else { call.reject("This note already has a transcript", "already_transcribed") }
        }, failed: { error in
            call.reject("Could not queue this note", "enqueue_failed", error)
        })
    }
    @objc public func enqueueAgain(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), let rev = call.getInt("rev"), rev > 0,
              let baseRev = call.getInt("baseRev"), baseRev > 0,
              let baseHash = call.getString("baseHash"), !baseHash.isEmpty else {
            call.reject("id, positive rev and baseRev, and baseHash are required", "invalid_argument")
            return
        }
        queue.enqueueAgain(id: id, rev: rev, baseRev: baseRev, baseHash: baseHash, accepted: { accepted in
            if accepted { call.resolve() } else { call.reject("Could not queue this note", "enqueue_failed") }
        }, failed: { error in
            call.reject("Could not queue this note", "enqueue_failed", error)
        })
    }

    @objc public func cancel(_ call: CAPPluginCall) {
        guard let id = call.getString("id") else { call.reject("id is required", "invalid_argument"); return }
        queue.cancel(id: id)
        call.resolve()
    }
}
