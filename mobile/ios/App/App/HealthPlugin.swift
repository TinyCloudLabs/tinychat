import Capacitor
import Foundation
import HealthKit
import UIKit

/// Apple Health (HealthKit) v1 plugin: read-only foreground access to daily summaries. Compiled into both Debug and
/// Release iOS builds. Same JS contract as `frontend/src/lib/health/nativeHealth.ts`:
///
///   availability()                  → { platform, status, reason, permissionsDeclared, backgroundRead, historyRead }
///   authorizationStatus({ types? }) → { readStateKnowable: false, types: { steps: ... }, background }
///   requestAuthorization({ types? }) → the same, after the Health sheet is answered (read-only)
///   readDailySummaries({ days?, types? }) → { platform, source, timeZone, readAt, notGranted, days: [...] }
///   openSettings()                  → {} (opens the Health app; iOS has no deep link to an app's access)
///
/// HealthKit never tells an app whether it may READ a type: a denied read looks exactly like no data. What the app
/// can learn is whether it has already asked (getRequestStatusForAuthorization: shouldRequest vs unnecessary),
/// so a read type's state is "not_determined" (never asked) or "unknown" (asked; the answer is private).
@objc(HealthPlugin)
public class HealthPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "HealthPlugin"
    public let jsName = "Health"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "availability", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "authorizationStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestAuthorization", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "readDailySummaries", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openSettings", returnType: CAPPluginReturnPromise)
    ]

    static let allTypes = ["steps", "sleep", "heartRate", "restingHeartRate", "hrv"]
    static let supportedTypes = ["steps", "sleep", "heartRate", "restingHeartRate", "hrv"]
    private static let maxDays = 30
    /// HKCategoryValueSleepAnalysis raw values that mean asleep: asleepUnspecified (iOS 15's `asleep`), asleepCore (3),
    /// asleepDeep (4), asleepREM (5). inBed (0) and awake (2) are not sleep.
    private static let asleepValues: Set<Int> = [1, 3, 4, 5]
    private static let coreSleepValue = 3
    private static let deepSleepValue = 4
    private static let remSleepValue = 5
    /// A sleep interval counts for day D when it ends between 18:00 on D-1 and 18:00 on D (the night of the 3rd to
    /// the 4th is the 4th; an afternoon nap is its own day).
    private static let sleepDayStartHour = 18
    private static let bpm = HKUnit.count().unitDivided(by: HKUnit.minute())
    private static let ms = HKUnit.secondUnit(with: .milli)

    private let store = HKHealthStore()

    private static func sampleType(_ type: String) -> HKSampleType? {
        switch type {
        case "steps": return HKObjectType.quantityType(forIdentifier: .stepCount)
        case "heartRate": return HKObjectType.quantityType(forIdentifier: .heartRate)
        case "restingHeartRate": return HKObjectType.quantityType(forIdentifier: .restingHeartRate)
        case "hrv": return HKObjectType.quantityType(forIdentifier: .heartRateVariabilitySDNN)
        case "sleep": return HKObjectType.categoryType(forIdentifier: .sleepAnalysis)
        default: return nil
        }
    }

    /// `types` from the call, default all; rejects the call (and returns nil) on an unknown or empty list.
    private func types(_ call: CAPPluginCall) -> [String]? {
        guard let requested = call.getArray("types", String.self) else { return Self.allTypes }
        var types: [String] = []
        for type in requested {
            guard Self.supportedTypes.contains(type) else {
                call.reject("Unknown health data type: \(type)", "invalid_type")
                return nil
            }
            if !types.contains(type) { types.append(type) }
        }
        if types.isEmpty {
            call.reject("No health data type requested", "invalid_type")
            return nil
        }
        return types
    }

    // MARK: - Availability

    @objc func availability(_ call: CAPPluginCall) {
        let available = HKHealthStore.isHealthDataAvailable()
        var ret: [String: Any] = [
            "platform": "ios",
            "status": available ? "available" : "unavailable",
            "reason": NSNull(),
            "permissionsDeclared": Bundle.main.object(forInfoDictionaryKey: "NSHealthShareUsageDescription") != nil,
            // v1 is foreground-only; background delivery is deferred to Phase 2.
            "backgroundRead": "unavailable",
            "historyRead": "available"
        ]
        if !available { ret["reason"] = "device_unsupported" }
        call.resolve(ret)
    }

    // MARK: - Authorization

    @objc func authorizationStatus(_ call: CAPPluginCall) {
        guard let types = types(call) else { return }
        authorization(for: types) { result in
            switch result {
            case .success(let data): call.resolve(data)
            case .failure(let error): self.reject(call, error, fallback: "permission_check_failed")
            }
        }
    }

    @objc func requestAuthorization(_ call: CAPPluginCall) {
        guard let types = types(call) else { return }
        guard HKHealthStore.isHealthDataAvailable() else {
            call.reject("Health data is not available on this device", "unavailable")
            return
        }
        var read = Set<HKObjectType>()
        for type in types {
            guard let sampleType = Self.sampleType(type) else { continue }
            read.insert(sampleType)
        }
        // Shows the Health sheet only for types never asked for; the completion's `success` says the request was
        // handled, never whether reading was allowed. HealthKit presents its sheet on whatever is on screen: a
        // second request made while the previous sheet is still animating away is never shown ("Attempt to
        // present … on HKHealthPrivacyHostAuthorizationViewController") and its completion never runs, so wait
        // for the screen to be clear before asking, and before reporting.
        afterPresentationsSettle {
            self.store.requestAuthorization(toShare: [], read: read) { _, error in
                if let error = error {
                    self.reject(call, error, fallback: "request_failed")
                    return
                }
                self.afterPresentationsSettle {
                    self.authorization(for: types) { result in
                        switch result {
                        case .success(let data): call.resolve(data)
                        case .failure(let error): self.reject(call, error, fallback: "permission_check_failed")
                        }
                    }
                }
            }
        }
    }

    /// Runs `body` on the main queue once the bridge's view controller presents nothing (or after ~5 s).
    private func afterPresentationsSettle(attempts: Int = 50, _ body: @escaping () -> Void) {
        DispatchQueue.main.async {
            let presented = self.bridge?.viewController?.presentedViewController
            if presented == nil || attempts <= 0 {
                body()
            } else {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) {
                    self.afterPresentationsSettle(attempts: attempts - 1, body)
                }
            }
        }
    }

    private func authorization(for types: [String], completion: @escaping (Result<[String: Any], Error>) -> Void) {
        guard HKHealthStore.isHealthDataAvailable() else {
            var states: [String: String] = [:]
            for type in types { states[type] = "unavailable" }
            completion(.success(["readStateKnowable": false, "types": states, "background": "unavailable"]))
            return
        }
        let group = DispatchGroup()
        let lock = NSLock()
        var states: [String: String] = [:]
        var failure: Error?
        for type in types {
            guard let sampleType = Self.sampleType(type) else { continue }
            group.enter()
            store.getRequestStatusForAuthorization(toShare: [], read: [sampleType]) { status, error in
                lock.lock()
                if let error = error {
                    failure = failure ?? error
                } else {
                    states[type] = status == .shouldRequest ? "not_determined" : "unknown"
                }
                lock.unlock()
                group.leave()
            }
        }
        group.notify(queue: .global(qos: .userInitiated)) {
            if let failure = failure {
                completion(.failure(failure))
                return
            }
            completion(.success([
                "readStateKnowable": false,
                "types": states,
                "background": "not_applicable"
            ]))
        }
    }

    // MARK: - Reading

    private struct Day {
        var steps: Double?
        var sleep: [(Date, Date)] = []
        var coreSleep: [(Date, Date)] = []
        var deepSleep: [(Date, Date)] = []
        var remSleep: [(Date, Date)] = []
        var heartRateMin: Double?
        var heartRateAvg: Double?
        var heartRateMax: Double?
        var restingHeartRateAvg: Double?
        var hrvAvgMs: Double?
        var sources = Set<String>()
    }

    /// One summary per local calendar day, oldest first, for the last `days` days including today. Steps and heart
    /// rate come from HKStatisticsCollectionQuery with daily intervals (HealthKit merges overlapping iPhone and Watch
    /// samples). Sleep is the union of asleep samples per night (the 18:00 rule above), so overlapping sources do
    /// not double count. A type never asked for is skipped and listed in `notGranted`; a denied type cannot be told
    /// apart and simply reads as null.
    @objc func readDailySummaries(_ call: CAPPluginCall) {
        guard let types = types(call) else { return }
        guard HKHealthStore.isHealthDataAvailable() else {
            call.reject("Health data is not available on this device", "unavailable")
            return
        }
        let days = max(1, min(Self.maxDays, call.getInt("days", 7)))
        authorization(for: types) { result in
            switch result {
            case .failure(let error):
                self.reject(call, error, fallback: "permission_check_failed")
            case .success(let auth):
                let states = auth["types"] as? [String: String] ?? [:]
                // A query on a type never requested fails with errorAuthorizationNotDetermined.
                let asked = types.filter { states[$0] == "unknown" }
                self.readDays(types: types, asked: asked, days: days) { result in
                    switch result {
                    case .success(let data): call.resolve(data)
                    case .failure(let error): self.reject(call, error, fallback: "read_failed")
                    }
                }
            }
        }
    }

    private func readDays(types: [String], asked: [String], days: Int, completion: @escaping (Result<[String: Any], Error>) -> Void) {
        let calendar = Calendar.current
        let today = calendar.startOfDay(for: Date())
        guard let first = calendar.date(byAdding: .day, value: -(days - 1), to: today),
              let end = calendar.date(byAdding: .day, value: 1, to: today) else {
            completion(.failure(NSError(domain: "xyz.tinycloud.exo.health", code: 1, userInfo: [NSLocalizedDescriptionKey: "Bad date range"])))
            return
        }
        let dayStarts = (0..<days).compactMap { calendar.date(byAdding: .day, value: $0, to: first) }
        var byDay: [Date: Day] = [:]
        for start in dayStarts { byDay[start] = Day() }
        let lock = NSLock()
        let group = DispatchGroup()
        var failure: Error?

        func record(_ error: Error?) {
            if let error = error, failure == nil { failure = error }
        }

        if asked.contains("steps"), let type = HKObjectType.quantityType(forIdentifier: .stepCount) {
            group.enter()
            statistics(type, options: [.cumulativeSum, .separateBySource], from: first, to: end) { collection, error in
                lock.lock()
                record(error)
                collection?.enumerateStatistics(from: first, to: end) { stats, _ in
                    let day = calendar.startOfDay(for: stats.startDate)
                    guard byDay[day] != nil else { return }
                    if let sum = stats.sumQuantity() { byDay[day]?.steps = sum.doubleValue(for: .count()) }
                    for source in stats.sources ?? [] { byDay[day]?.sources.insert(source.bundleIdentifier) }
                }
                lock.unlock()
                group.leave()
            }
        }

        if asked.contains("heartRate"), let type = HKObjectType.quantityType(forIdentifier: .heartRate) {
            group.enter()
            statistics(type, options: [.discreteMin, .discreteAverage, .discreteMax, .separateBySource], from: first, to: end) { collection, error in
                lock.lock()
                record(error)
                collection?.enumerateStatistics(from: first, to: end) { stats, _ in
                    let day = calendar.startOfDay(for: stats.startDate)
                    guard byDay[day] != nil, let avg = stats.averageQuantity() else { return }
                    byDay[day]?.heartRateAvg = avg.doubleValue(for: Self.bpm)
                    byDay[day]?.heartRateMin = stats.minimumQuantity()?.doubleValue(for: Self.bpm)
                    byDay[day]?.heartRateMax = stats.maximumQuantity()?.doubleValue(for: Self.bpm)
                    for source in stats.sources ?? [] { byDay[day]?.sources.insert(source.bundleIdentifier) }
                }
                lock.unlock()
                group.leave()
            }
        }

        if asked.contains("restingHeartRate"), let type = HKObjectType.quantityType(forIdentifier: .restingHeartRate) {
            group.enter()
            statistics(type, options: [.discreteAverage, .separateBySource], from: first, to: end) { collection, error in
                lock.lock()
                record(error)
                collection?.enumerateStatistics(from: first, to: end) { stats, _ in
                    let day = calendar.startOfDay(for: stats.startDate)
                    guard byDay[day] != nil, let avg = stats.averageQuantity() else { return }
                    byDay[day]?.restingHeartRateAvg = avg.doubleValue(for: Self.bpm)
                    for source in stats.sources ?? [] { byDay[day]?.sources.insert(source.bundleIdentifier) }
                }
                lock.unlock()
                group.leave()
            }
        }

        if asked.contains("hrv"), let type = HKObjectType.quantityType(forIdentifier: .heartRateVariabilitySDNN) {
            group.enter()
            statistics(type, options: [.discreteAverage, .separateBySource], from: first, to: end) { collection, error in
                lock.lock()
                record(error)
                collection?.enumerateStatistics(from: first, to: end) { stats, _ in
                    let day = calendar.startOfDay(for: stats.startDate)
                    guard byDay[day] != nil, let avg = stats.averageQuantity() else { return }
                    byDay[day]?.hrvAvgMs = avg.doubleValue(for: Self.ms)
                    for source in stats.sources ?? [] { byDay[day]?.sources.insert(source.bundleIdentifier) }
                }
                lock.unlock()
                group.leave()
            }
        }

        if asked.contains("sleep"), let type = HKObjectType.categoryType(forIdentifier: .sleepAnalysis),
           let windowStart = calendar.date(byAdding: .hour, value: Self.sleepDayStartHour - 24, to: first),
           let windowEnd = calendar.date(byAdding: .hour, value: Self.sleepDayStartHour, to: today) {
            group.enter()
            let predicate = HKQuery.predicateForSamples(withStart: windowStart, end: windowEnd, options: [])
            let query = HKSampleQuery(sampleType: type, predicate: predicate, limit: HKObjectQueryNoLimit, sortDescriptors: nil) { _, samples, error in
                lock.lock()
                record(error)
                for case let sample as HKCategorySample in samples ?? [] where Self.asleepValues.contains(sample.value) {
                    let day = Self.sleepDay(for: sample.endDate, calendar: calendar)
                    guard byDay[day] != nil else { continue }
                    let interval = (sample.startDate, sample.endDate)
                    byDay[day]?.sleep.append(interval)
                    if sample.value == Self.coreSleepValue { byDay[day]?.coreSleep.append(interval) }
                    else if sample.value == Self.deepSleepValue { byDay[day]?.deepSleep.append(interval) }
                    else if sample.value == Self.remSleepValue { byDay[day]?.remSleep.append(interval) }
                    byDay[day]?.sources.insert(sample.sourceRevision.source.bundleIdentifier)
                }
                lock.unlock()
                group.leave()
            }
            store.execute(query)
        }

        group.notify(queue: .global(qos: .userInitiated)) {
            if let failure = failure {
                completion(.failure(failure))
                return
            }
            var out: [[String: Any]] = []
            for start in dayStarts {
                let day = byDay[start] ?? Day()
                var json: [String: Any] = ["date": Self.dateString(start, calendar: calendar)]
                if types.contains("steps") {
                    if let steps = day.steps {
                        json["steps"] = Int(steps.rounded())
                    } else {
                        json["steps"] = NSNull()
                    }
                }
                if types.contains("sleep") {
                    let (minutes, blocks) = Self.asleep(day.sleep)
                    if blocks > 0 {
                        json["sleepMinutes"] = minutes
                    } else {
                        json["sleepMinutes"] = NSNull()
                    }
                    json["sleepBlocks"] = blocks
                    let (coreMinutes, coreBlocks) = Self.asleep(day.coreSleep)
                    if coreBlocks > 0 { json["coreSleepMinutes"] = coreMinutes }
                    let (deepMinutes, deepBlocks) = Self.asleep(day.deepSleep)
                    if deepBlocks > 0 { json["deepSleepMinutes"] = deepMinutes }
                    let (remMinutes, remBlocks) = Self.asleep(day.remSleep)
                    if remBlocks > 0 { json["remSleepMinutes"] = remMinutes }
                }
                if types.contains("heartRate") {
                    if let avg = day.heartRateAvg {
                        json["heartRate"] = [
                            "min": Int((day.heartRateMin ?? avg).rounded()),
                            "avg": Int(avg.rounded()),
                            "max": Int((day.heartRateMax ?? avg).rounded())
                        ]
                    } else {
                        json["heartRate"] = NSNull()
                    }
                }
                if types.contains("restingHeartRate") {
                    if let rhr = day.restingHeartRateAvg {
                        json["restingHeartRateBpm"] = Int(rhr.rounded())
                    } else {
                        json["restingHeartRateBpm"] = NSNull()
                    }
                }
                if types.contains("hrv") {
                    if let hrv = day.hrvAvgMs {
                        json["hrvMs"] = Int(hrv.rounded())
                    } else {
                        json["hrvMs"] = NSNull()
                    }
                }
                json["sources"] = day.sources.sorted()
                out.append(json)
            }
            completion(.success([
                "platform": "ios",
                "source": "healthkit",
                "timeZone": TimeZone.current.identifier,
                "readAt": Int(Date().timeIntervalSince1970 * 1000),
                "readStateKnowable": false,
                "notGranted": types.filter { !asked.contains($0) },
                "days": out
            ]))
        }
    }

    private func statistics(_ type: HKQuantityType, options: HKStatisticsOptions, from start: Date, to end: Date,
                            completion: @escaping (HKStatisticsCollection?, Error?) -> Void) {
        let query = HKStatisticsCollectionQuery(
            quantityType: type,
            quantitySamplePredicate: HKQuery.predicateForSamples(withStart: start, end: end, options: .strictStartDate),
            options: options,
            anchorDate: start,
            intervalComponents: DateComponents(day: 1)
        )
        query.initialResultsHandler = { _, collection, error in completion(collection, error) }
        store.execute(query)
    }

    private static func sleepDay(for end: Date, calendar: Calendar) -> Date {
        calendar.startOfDay(for: end.addingTimeInterval(TimeInterval((24 - sleepDayStartHour) * 3600)))
    }

    /// Minutes covered by the union of the intervals, and how many separate blocks that union has.
    private static func asleep(_ intervals: [(Date, Date)]) -> (Int, Int) {
        let sorted = intervals.sorted { $0.0 < $1.0 }
        var total: TimeInterval = 0
        var blocks = 0
        var current: (Date, Date)?
        for interval in sorted {
            if let open = current, interval.0 <= open.1 {
                current = (open.0, max(open.1, interval.1))
            } else {
                if let open = current { total += open.1.timeIntervalSince(open.0) }
                current = interval
                blocks += 1
            }
        }
        if let open = current { total += open.1.timeIntervalSince(open.0) }
        return (Int(total / 60), blocks)
    }

    private static func dateString(_ date: Date, calendar: Calendar) -> String {
        let parts = calendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
    }

    @objc func openSettings(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let url = URL(string: "x-apple-health://") else {
                call.reject("Could not open the Health app", "unavailable")
                return
            }
            UIApplication.shared.open(url) { opened in
                if opened { call.resolve() } else { call.reject("Could not open the Health app", "unavailable") }
            }
        }
    }

    // MARK: - Errors

    private func reject(_ call: CAPPluginCall, _ error: Error, fallback: String) {
        let nsError = error as NSError
        var code = fallback
        if nsError.domain == HKErrorDomain, let hkCode = HKError.Code(rawValue: nsError.code) {
            switch hkCode {
            case .errorHealthDataUnavailable, .errorHealthDataRestricted: code = "unavailable"
            // Also what a build without the com.apple.developer.healthkit entitlement gets.
            case .errorAuthorizationDenied: code = "not_authorized"
            case .errorAuthorizationNotDetermined: code = "not_determined"
            case .errorUserCanceled: code = "canceled"
            default: break
            }
        }
        call.reject("\(nsError.localizedDescription) [\(nsError.domain) \(nsError.code)]", code, error)
    }
}
