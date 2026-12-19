import Capacitor
import Foundation
import ReplicaStore
import WebKit

// Capacitor can also load a plugin by Objective-C class name. Use the same name as the
// JS plugin so MainFrameBridgeMessages checks the source of either form of call.
@objc(VoiceprintRenewal)
public final class VoiceprintRenewalPlugin: CAPPlugin, CAPBridgedPlugin {
    static let name = "VoiceprintRenewal"
    public let identifier = "VoiceprintRenewalPlugin"
    public let jsName = VoiceprintRenewalPlugin.name
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "read", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "write", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clear", returnType: CAPPluginReturnPromise),
    ]

    private static let queue = DispatchQueue(label: "xyz.tinycloud.voiceprint-renewal", qos: .userInitiated)

    static func isLocal(_ url: URL?) -> Bool {
        guard let url else { return false }
        return url.scheme == "capacitor" && url.host == "localhost" && url.port == nil &&
            url.user == nil && url.password == nil
    }

    static func isBundled(_ config: InstanceConfiguration) -> Bool {
        isLocal(config.serverURL) && !config.loggingEnabled &&
            config.appLocation == Bundle.main.url(forResource: "public", withExtension: nil)
    }

    // Capacitor uses prefix matching for top-level navigations and delivers asynchronous
    // replies into the current page. Never let a lookalike capacitor://localhost… receive one.
    public override func shouldOverrideLoad(_ navigationAction: WKNavigationAction) -> NSNumber? {
        guard navigationAction.targetFrame?.isMainFrame == true, let url = navigationAction.request.url,
              url.scheme == "capacitor", !Self.isLocal(url) else { return nil }
        return true
    }

    @objc func read(_ call: CAPPluginCall) {
        run(call) { store in
            let value = try store.read()
            DispatchQueue.main.async {
                guard self.isTrustedPage else { call.unavailable(); return }
                call.resolve(["value": value ?? NSNull()])
            }
        }
    }

    @objc func write(_ call: CAPPluginCall) {
        guard let value = call.getString("value") else {
            call.reject("Invalid renewal record", "INVALID_ARGUMENT")
            return
        }
        run(call) { store in
            try store.write(value)
            call.resolve()
        }
    }

    @objc func clear(_ call: CAPPluginCall) {
        run(call) { store in
            try store.clear()
            call.resolve()
        }
    }

    private var isTrustedPage: Bool {
        guard let bridge else { return false }
        return Self.isBundled(bridge.config) && Self.isLocal(webView?.url) && !CAPLog.enableLogging
    }

    private func run(_ call: CAPPluginCall, _ body: @escaping (VoiceprintRenewalStore) throws -> Void) {
        DispatchQueue.main.async {
            guard self.isTrustedPage else { call.unavailable(); return }
            Self.queue.async {
                do { try body(VoiceprintRenewalStore()) }
                catch { call.reject("Protected renewal storage unavailable", "IO") }
            }
        }
    }
}
