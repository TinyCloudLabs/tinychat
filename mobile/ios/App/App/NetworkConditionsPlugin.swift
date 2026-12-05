import Capacitor
import Foundation
import Network

/// Exposes iOS network path constraints (`NWPath.isConstrained` for Low Data Mode,
/// `isExpensive` for cellular/hotspot, online reachability) and iOS Low Power Mode
/// to the WebView so background sync pauses automatically when the user or OS wants
/// to conserve data or battery.
@objc(NetworkConditionsPlugin)
public final class NetworkConditionsPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "NetworkConditionsPlugin"
    public let jsName = "NetworkConditions"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
    ]

    private let queue = DispatchQueue(label: "xyz.tinycloud.exo.network", qos: .utility)
    private let monitor = NWPathMonitor()
    private let lock = NSLock()
    private var snapshot: Snapshot = Snapshot(
        online: true,
        constrained: false,
        expensive: false,
        lowPowerMode: ProcessInfo.processInfo.isLowPowerModeEnabled,
        interface: "unknown"
    )
    private var powerObserver: NSObjectProtocol?

    private struct Snapshot: Equatable {
        var online: Bool
        var constrained: Bool
        var expensive: Bool
        var lowPowerMode: Bool
        var interface: String

        var dictionary: [String: Any] {
            [
                "online": online,
                "constrained": constrained,
                "expensive": expensive,
                "lowPowerMode": lowPowerMode,
                "interface": interface,
            ]
        }
    }

    override public func load() {
        monitor.pathUpdateHandler = { [weak self] path in
            self?.updatePath(path)
        }
        monitor.start(queue: queue)
        powerObserver = NotificationCenter.default.addObserver(
            forName: .NSProcessInfoPowerStateDidChange,
            object: nil,
            queue: nil
        ) { [weak self] _ in
            self?.updateLowPowerMode(ProcessInfo.processInfo.isLowPowerModeEnabled)
        }
    }

    deinit {
        monitor.cancel()
        if let powerObserver { NotificationCenter.default.removeObserver(powerObserver) }
    }

    @objc func status(_ call: CAPPluginCall) {
        lock.lock()
        var current = snapshot
        lock.unlock()
        current.lowPowerMode = ProcessInfo.processInfo.isLowPowerModeEnabled
        call.resolve(current.dictionary)
    }

    private func updatePath(_ path: NWPath) {
        let nextInterface: String
        if path.status != .satisfied {
            nextInterface = "none"
        } else if path.usesInterfaceType(.wifi) {
            nextInterface = "wifi"
        } else if path.usesInterfaceType(.wiredEthernet) {
            nextInterface = "wired"
        } else if path.usesInterfaceType(.cellular) {
            nextInterface = "cellular"
        } else {
            nextInterface = "other"
        }
        let next = Snapshot(
            online: path.status == .satisfied,
            constrained: path.isConstrained,
            expensive: path.isExpensive,
            lowPowerMode: ProcessInfo.processInfo.isLowPowerModeEnabled,
            interface: nextInterface
        )
        publishIfChanged(next)
    }

    private func updateLowPowerMode(_ enabled: Bool) {
        lock.lock()
        var next = snapshot
        next.lowPowerMode = enabled
        lock.unlock()
        publishIfChanged(next)
    }

    private func publishIfChanged(_ next: Snapshot) {
        lock.lock()
        guard snapshot != next else {
            lock.unlock()
            return
        }
        snapshot = next
        lock.unlock()
        let payload = next.dictionary
        DispatchQueue.main.async { [weak self] in
            self?.notifyListeners("change", data: payload)
        }
    }
}
