import CryptoKit
import Foundation

/// One opaque renewal record, independent of replica wipes and the ordinary OpenKey sign-in.
/// Keep only its AES key in the device-only Keychain: the non-backed-up ciphertext disappears
/// with this install even if iOS keeps Keychain items. Callers serialize all operations.
public struct VoiceprintRenewalStore {
    private enum Failure: Error { case invalidRecord, missingKey }
    private static let keyID = "renewal-v1"
    private static let limit = 16 * 1024
    private let directory: URL
    private let secrets: SecretStore
    private var file: URL { directory.appendingPathComponent("renewal") }

    public init() throws {
        let base = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                               appropriateFor: nil, create: true)
        self.init(directory: base.appendingPathComponent("VoiceprintRenewal", isDirectory: true),
                  secrets: KeychainSecretStore(service: "xyz.tinycloud.voiceprint-renewal"))
    }

    init(directory: URL, secrets: SecretStore) {
        self.directory = directory
        self.secrets = secrets
    }

    public func read() throws -> String? {
        let data: Data
        do { data = try Data(contentsOf: file) }
        catch CocoaError.fileReadNoSuchFile { return nil }
        guard let key = try loadKey() else { throw Failure.missingKey }
        let plaintext = try AES.GCM.open(AES.GCM.SealedBox(combined: data), using: key)
        guard plaintext.count <= Self.limit, let value = String(data: plaintext, encoding: .utf8) else {
            throw CocoaError(.fileReadCorruptFile)
        }
        return value
    }

    public func write(_ value: String) throws {
        guard value.utf8.count <= Self.limit else { throw Failure.invalidRecord }
        var folder = directory
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        var excluded = URLResourceValues()
        excluded.isExcludedFromBackup = true
        try folder.setResourceValues(excluded)

        let key = try writingKey()
        guard let sealed = try AES.GCM.seal(Data(value.utf8), using: key).combined else {
            throw CocoaError(.fileWriteUnknown)
        }
        var options: Data.WritingOptions = [.atomic]
        #if os(iOS)
        options.insert(.completeFileProtectionUntilFirstUserAuthentication)
        #endif
        try sealed.write(to: file, options: options)
    }

    public func clear() throws {
        do { try FileManager.default.removeItem(at: file) }
        catch CocoaError.fileNoSuchFile { /* Also remove a leftover key after uninstall or an interrupted write. */ }
        try secrets.delete(Self.keyID)
    }

    private func loadKey() throws -> SymmetricKey? {
        guard let data = try secrets.load(Self.keyID) else { return nil }
        guard data.count == 32 else { throw CocoaError(.fileReadCorruptFile) }
        return SymmetricKey(data: data)
    }

    private func writingKey() throws -> SymmetricKey {
        // Never rotate the key under a live file: replacing the file is the only commit point.
        // A missing file, unlike an I/O failure, means an old install's key can be discarded.
        let hasRecord: Bool
        do {
            _ = try FileManager.default.attributesOfItem(atPath: file.path)
            hasRecord = true
        } catch CocoaError.fileReadNoSuchFile {
            hasRecord = false
        }
        if hasRecord, let key = try loadKey() { return key }
        let key = SymmetricKey(size: .bits256)
        try secrets.save(Self.keyID, key.withUnsafeBytes { Data($0) })
        return key
    }
}
