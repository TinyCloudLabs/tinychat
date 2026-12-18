import CryptoKit
import Foundation
import XCTest
@testable import ReplicaStore

final class MemorySecretStore: SecretStore {
    var secrets: [String: Data] = [:]
    func load(_ id: String) throws -> Data? { secrets[id] }
    func save(_ id: String, _ secret: Data) throws { secrets[id] = secret }
    func delete(_ id: String) throws { secrets[id] = nil }
    func deleteAll() throws { secrets.removeAll() }
}

final class ReplicaStoreCoreTests: XCTestCase {
    private var directory: URL!
    private var secrets: MemorySecretStore!
    private let alice = "did:pkh:eip155:1:0x00000000000000000000000000000000000a11ce"
    private let bob = "did:pkh:eip155:1:0x0000000000000000000000000000000000000b0b"

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("replica-tests-\(UUID().uuidString)", isDirectory: true)
        secrets = MemorySecretStore()
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
    }

    private func makeCore() -> ReplicaStoreCore {
        ReplicaStoreCore(directory: directory, secrets: secrets, freeBytes: { 1234 })
    }

    private func assertCode(_ code: String, _ body: () throws -> Void, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertThrowsError(try body(), file: file, line: line) { error in
            XCTAssertEqual((error as? ReplicaStoreError)?.code, code, "\(error)", file: file, line: line)
        }
    }

    private func files() -> [String] {
        ((try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? []).sorted()
    }

    private func databaseKey(_ account: String) -> Data {
        AccountKeys(secret: secrets.secrets[ReplicaStoreCore.accountId(account)]!).database
    }

    func testDatabaseKeyIsPerAccountAndStable() throws {
        let core = makeCore()
        try core.open(account: alice)
        try core.write([.put(store: "s", key: "k", value: "v")])
        let first = databaseKey(alice)
        try core.open(account: bob)
        XCTAssertEqual(first.count, 32)
        XCTAssertNotEqual(first, databaseKey(bob))
        core.close()
        // A later process opens alice's file with the same key and reads her data.
        let later = makeCore()
        XCTAssertFalse(try later.open(account: alice).created)
        XCTAssertEqual(databaseKey(alice), first)
        XCTAssertEqual(try later.get(store: "s", key: "k"), "v")
    }

    /// The key is used raw: the same hex as a passphrase (PBKDF2-derived) does not open the file.
    func testKeyIsRawNotAPassphrase() throws {
        let core = makeCore()
        try core.open(account: alice)
        try core.write([.put(store: "s", key: "k", value: "v")])
        core.close()
        let hex = databaseKey(alice).map { String(format: "%02x", $0) }.joined()
        let raw = try SQLiteDB(path: core.databaseURL(account: alice).path, key: databaseKey(alice))
        XCTAssertTrue(raw.isReadable())
        raw.close()
        let passphrase = try SQLiteDB(path: core.databaseURL(account: alice).path, pragmaKey: "'\(hex)'")
        XCTAssertFalse(passphrase.isReadable())
        passphrase.close()
    }

    func testFileIsEncryptedAsAWhole() throws {
        let core = makeCore()
        try core.open(account: alice)
        try core.write([.put(store: "s", key: "k", value: "v")])
        core.close()
        let raw = try Data(contentsOf: core.databaseURL(account: alice))
        XCTAssertNil(raw.range(of: Data("SQLite format 3".utf8)), "no plaintext SQLite header")
        XCTAssertNil(raw.range(of: Data("CREATE TABLE".utf8)), "schema is not readable")
    }

    func testFileThisKeyCannotOpenIsRecreated() throws {
        let core = makeCore()
        try core.open(account: alice)
        try core.write([.put(store: "s", key: "k", value: "v")])
        core.close()
        for suffix in ["-wal", "-shm"] {
            try? FileManager.default.removeItem(atPath: core.databaseURL(account: alice).path + suffix)
        }
        try Data(repeating: 0x5a, count: 8192).write(to: core.databaseURL(account: alice))
        XCTAssertTrue(try core.open(account: alice).created)
        XCTAssertNil(try core.get(store: "s", key: "k"))
        try core.write([.put(store: "s", key: "k", value: "again")])
        XCTAssertEqual(try core.get(store: "s", key: "k"), "again")
    }

    func testWrongKeyOrPlaintextFileIsRecreated() throws {
        let core = makeCore()
        try core.open(account: alice)
        try core.write([.put(store: "s", key: "k", value: "v")])
        core.close()
        // The secret changed (the old one lost): the file no longer opens with the new key.
        secrets.secrets[ReplicaStoreCore.accountId(alice)] = Data(repeating: 7, count: 32)
        XCTAssertTrue(try core.open(account: alice).created)
        XCTAssertNil(try core.get(store: "s", key: "k"))
        core.close()
        // A plaintext SQLite file at the path, as an unencrypted build would have left.
        let url = core.databaseURL(account: alice)
        for suffix in ["", "-wal", "-shm"] { try? FileManager.default.removeItem(atPath: url.path + suffix) }
        let plain = try SQLiteDB(path: url.path, pragmaKey: nil)
        try plain.exec("CREATE TABLE kv(x); INSERT INTO kv VALUES (1);")
        plain.close()
        XCTAssertTrue(try core.open(account: alice).created)
    }

    /// A page past page 1 that fails SQLCipher's HMAC: the account is wiped instead of failing until sign-out.
    func testCorruptPageWipesTheAccount() throws {
        let core = makeCore()
        try core.open(account: alice)
        try core.write((0..<200).map { .put(store: "s", key: "k\($0)", value: String(repeating: "x", count: 200)) })
        core.close()
        let url = core.databaseURL(account: alice)
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path + "-wal") &&
                       ((try? Data(contentsOf: URL(fileURLWithPath: url.path + "-wal")).count) ?? 0) > 0,
                       "closing checkpoints the WAL into the file")
        var bytes = try Data(contentsOf: url)
        XCTAssertGreaterThan(bytes.count, 4096 * 3)
        bytes[4096 * 2 + 200] ^= 0xff
        try bytes.write(to: url)
        try core.open(account: alice)
        XCTAssertThrowsError(try core.list(store: "s")) { XCTAssertEqual(($0 as? ReplicaStoreError)?.code, "CORRUPT") }
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
        XCTAssertNil(secrets.secrets[ReplicaStoreCore.accountId(alice)])
        XCTAssertTrue(try core.open(account: alice).created)
    }

    func testPutGetRoundTrip() throws {
        let core = makeCore()
        let opened = try core.open(account: alice)
        XCTAssertEqual(opened.schemaVersion, 1)
        XCTAssertTrue(opened.created)
        try core.write([.put(store: "entries", key: "notes/a", value: "hello")])
        XCTAssertEqual(try core.get(store: "entries", key: "notes/a"), "hello")
        XCTAssertNil(try core.get(store: "entries", key: "notes/missing"))
        XCTAssertNil(try core.get(store: "meta", key: "notes/a"), "stores are separate")
        try core.write([.put(store: "entries", key: "notes/a", value: "replaced")])
        XCTAssertEqual(try core.get(store: "entries", key: "notes/a"), "replaced")
    }

    func testGetManyKeepsOrderWithMisses() throws {
        let core = makeCore()
        try core.open(account: alice)
        try core.write([.put(store: "s", key: "a", value: "1"), .put(store: "s", key: "c", value: "3")])
        XCTAssertEqual(try core.getMany(store: "s", keys: ["c", "b", "a"]), ["3", nil, "1"])
    }

    func testListFiltersByPrefixSortsByUtf8BytesAndLimits() throws {
        let core = makeCore()
        try core.open(account: alice)
        // UTF-8 byte order puts "é" (0xC3 0xA9) after "z"; "notes/" excludes "notesX".
        try core.write([
            .put(store: "s", key: "notes/z", value: "z"),
            .put(store: "s", key: "notes/é", value: "e-acute"),
            .put(store: "s", key: "notes/a", value: "a"),
            .put(store: "s", key: "notesX", value: "x"),
            .put(store: "other", key: "notes/b", value: "b"),
        ])
        XCTAssertEqual(try core.list(store: "s", prefix: "notes/").map(\.key), ["notes/a", "notes/z", "notes/é"])
        XCTAssertEqual(try core.list(store: "s", prefix: "notes/", limit: 2).map(\.value), ["a", "z"])
        XCTAssertEqual(try core.list(store: "s").count, 4)
    }

    func testDeleteAndClear() throws {
        let core = makeCore()
        try core.open(account: alice)
        try core.write([.put(store: "s", key: "a", value: "1"), .put(store: "s", key: "b", value: "2"),
                        .put(store: "t", key: "a", value: "3")])
        try core.write([.delete(store: "s", key: "a")])
        XCTAssertNil(try core.get(store: "s", key: "a"))
        try core.write([.clear(store: "s")])
        XCTAssertEqual(try core.list(store: "s").count, 0)
        XCTAssertEqual(try core.get(store: "t", key: "a"), "3")
    }

    func testWriteIsAtomic() throws {
        let core = makeCore()
        try core.open(account: alice)
        assertCode("INVALID_ARGUMENT") {
            try core.write([.put(store: "s", key: "a", value: "1"), .put(store: "", key: "b", value: "2")])
        }
        XCTAssertNil(try core.get(store: "s", key: "a"))
    }

    func testDataSurvivesARestart() throws {
        try makeCore().open(account: alice)
        let first = makeCore()
        try first.open(account: alice)
        try first.write([.put(store: "s", key: "k", value: "kept")])
        first.close()
        let second = makeCore()
        XCTAssertFalse(try second.open(account: alice).created)
        XCTAssertEqual(try second.get(store: "s", key: "k"), "kept")
    }

    func testAccountsAreIsolated() throws {
        let core = makeCore()
        try core.open(account: alice)
        try core.write([.put(store: "s", key: "k", value: "alice")])
        try core.open(account: bob)
        XCTAssertNil(try core.get(store: "s", key: "k"))
        try core.write([.put(store: "s", key: "k", value: "bob")])
        try core.open(account: alice)
        XCTAssertEqual(try core.get(store: "s", key: "k"), "alice")
        XCTAssertNotEqual(core.databaseURL(account: alice), core.databaseURL(account: bob))
        XCTAssertEqual(secrets.secrets.count, 2)
        XCTAssertFalse(files().contains { $0.contains("a11ce") }, "file names never contain the account")
    }

    func testWipeDeletesFilesAndSecret() throws {
        let core = makeCore()
        try core.open(account: alice)
        try core.write([.put(store: "s", key: "k", value: "v")])
        try core.open(account: bob)
        try core.write([.put(store: "s", key: "k", value: "v")])
        try core.wipe(account: bob)
        let aliceId = ReplicaStoreCore.accountId(alice)
        XCTAssertEqual(files().filter { !$0.hasPrefix(aliceId) }, [".installed"])
        XCTAssertNil(secrets.secrets[ReplicaStoreCore.accountId(bob)])
        XCTAssertNotNil(secrets.secrets[aliceId])
        assertCode("NOT_OPEN") { _ = try core.get(store: "s", key: "k") }
        XCTAssertTrue(try core.open(account: bob).created)
        XCTAssertNil(try core.get(store: "s", key: "k"))
        try core.wipe(account: "did:pkh:eip155:1:0xnever-opened")
    }

    func testWipeAllKeepsOnlyTheMarker() throws {
        let core = makeCore()
        try core.open(account: alice)
        try core.write([.put(store: "s", key: "k", value: "v")])
        try core.open(account: bob)
        try core.wipeAll()
        XCTAssertEqual(files(), [".installed"])
        XCTAssertTrue(secrets.secrets.isEmpty)
        assertCode("NOT_OPEN") { try core.write([]) }
    }

    func testRowsAreSealedAtRest() throws {
        let core = makeCore()
        try core.open(account: alice)
        let key = "transcripts/very-secret-key-name"
        let value = "very secret transcript text"
        try core.write([.put(store: "entries", key: key, value: value)])
        core.close()
        var raw = Data()
        for name in files() where name.contains(".sqlite") {
            raw.append(try Data(contentsOf: directory.appendingPathComponent(name)))
        }
        XCTAssertFalse(raw.isEmpty)
        XCTAssertNil(raw.range(of: Data(key.utf8)), "key name is not stored in the clear")
        XCTAssertNil(raw.range(of: Data(value.utf8)), "value is not stored in the clear")
        XCTAssertNil(raw.range(of: Data(alice.utf8)), "account is not stored in the clear")
    }

    func testTamperedRowIsCorruptAndWipesTheAccount() throws {
        let core = makeCore()
        try core.open(account: alice)
        try core.write([.put(store: "s", key: "k", value: "v")])
        core.close()
        let db = try SQLiteDB(path: core.databaseURL(account: alice).path, key: databaseKey(alice))
        try db.exec("UPDATE kv SET sealed = zeroblob(64)")
        db.close()
        try core.open(account: alice)
        assertCode("CORRUPT") { _ = try core.get(store: "s", key: "k") }
        XCTAssertNil(secrets.secrets[ReplicaStoreCore.accountId(alice)])
        XCTAssertFalse(FileManager.default.fileExists(atPath: core.databaseURL(account: alice).path))
    }

    func testRowMovedToAnotherKeyIsCorrupt() throws {
        let core = makeCore()
        try core.open(account: alice)
        try core.write([.put(store: "s", key: "a", value: "1"), .put(store: "s", key: "b", value: "2")])
        core.close()
        let keys = AccountKeys(secret: secrets.secrets[ReplicaStoreCore.accountId(alice)]!)
        let db = try SQLiteDB(path: core.databaseURL(account: alice).path, key: databaseKey(alice))
        // Copy a's sealed row over b's: AAD binds the row to its kmac, so this must fail.
        try db.run("UPDATE kv SET sealed = (SELECT sealed FROM kv WHERE kmac = ?) WHERE kmac = ?",
                   [.blob(keys.kmac(store: "s", key: "a")), .blob(keys.kmac(store: "s", key: "b"))])
        db.close()
        try core.open(account: alice)
        assertCode("CORRUPT") { _ = try core.get(store: "s", key: "b") }
    }

    func testNotOpen() {
        let core = makeCore()
        assertCode("NOT_OPEN") { _ = try core.get(store: "s", key: "k") }
        assertCode("NOT_OPEN") { _ = try core.list(store: "s") }
        assertCode("NOT_OPEN") { try core.write([.clear(store: "s")]) }
        XCTAssertEqual(try core.estimate().usedBytes, 0)
    }

    func testBudgetRollsBackTheWrite() throws {
        let core = makeCore()
        try core.open(account: alice, maxBytes: 10)
        try core.write([.put(store: "s", key: "a", value: "12345")])
        assertCode("STORAGE_BUDGET") {
            try core.write([.put(store: "s", key: "b", value: "123456")])
        }
        XCTAssertNil(try core.get(store: "s", key: "b"))
        let estimate = try core.estimate()
        XCTAssertEqual(estimate.usedBytes, 5)
        XCTAssertEqual(estimate.freeBytes, 1234)
    }

    func testOverBudgetStoreCanStillShrink() throws {
        let core = makeCore()
        try core.open(account: alice)
        try core.write([.put(store: "s", key: "a", value: "1234567890"), .put(store: "s", key: "b", value: "1234567890")])
        try core.open(account: alice, maxBytes: 5)
        // Still over budget afterwards, but smaller: allowed. Growing is not.
        try core.write([.delete(store: "s", key: "a")])
        XCTAssertEqual(try core.estimate().usedBytes, 10)
        assertCode("STORAGE_BUDGET") { try core.write([.put(store: "s", key: "c", value: "1")]) }
        try core.write([.clear(store: "s")])
        XCTAssertEqual(try core.estimate().usedBytes, 0)
    }

    func testInvalidArgumentsAreRejected() throws {
        let core = makeCore()
        assertCode("INVALID_ARGUMENT") { try core.open(account: alice, maxBytes: -1) }
        assertCode("INVALID_ARGUMENT") { try core.wipe(account: "") }
        try core.open(account: alice)
        assertCode("INVALID_ARGUMENT") { _ = try core.list(store: "s", limit: -1) }
    }

    func testMissingInstallMarkerClearsOrphanSecrets() throws {
        secrets.secrets["left-over-from-a-previous-install"] = Data(repeating: 1, count: 32)
        let core = makeCore()
        try core.open(account: alice)
        XCTAssertEqual(Array(secrets.secrets.keys), [ReplicaStoreCore.accountId(alice)])
        XCTAssertTrue(files().contains(".installed"))
        // With the marker present, a later process keeps existing secrets.
        let later = makeCore()
        try later.open(account: bob)
        XCTAssertEqual(secrets.secrets.count, 2)
    }

    func testFileWithoutSecretStartsOver() throws {
        let core = makeCore()
        try core.open(account: alice)
        try core.write([.put(store: "s", key: "k", value: "v")])
        core.close()
        secrets.secrets[ReplicaStoreCore.accountId(alice)] = nil
        XCTAssertTrue(try core.open(account: alice).created)
        XCTAssertNil(try core.get(store: "s", key: "k"))
    }

    func testNewerSchemaIsRecreated() throws {
        let core = makeCore()
        try core.open(account: alice)
        try core.write([.put(store: "s", key: "k", value: "v")])
        core.close()
        let db = try SQLiteDB(path: core.databaseURL(account: alice).path, key: databaseKey(alice))
        try db.exec("PRAGMA user_version=99")
        db.close()
        XCTAssertTrue(try core.open(account: alice).created)
        XCTAssertNil(try core.get(store: "s", key: "k"))
        try core.write([.put(store: "s", key: "k", value: "again")])
        XCTAssertEqual(try core.get(store: "s", key: "k"), "again")
    }

    func testDirectoryIsExcludedFromBackup() throws {
        try makeCore().open(account: alice)
        let values = try directory.resourceValues(forKeys: [.isExcludedFromBackupKey])
        XCTAssertEqual(values.isExcludedFromBackup, true)
    }

    /// The same derivation as the Android implementation: RFC 5869 test case 3 (empty salt and info).
    func testHkdfMatchesRfc5869EmptySalt() {
        let ikm = SymmetricKey(data: Data(repeating: 0x0b, count: 22))
        let okm = HKDF<SHA256>.deriveKey(inputKeyMaterial: ikm, salt: Data(), info: Data(), outputByteCount: 42)
        let hex = okm.withUnsafeBytes { Data($0) }.map { String(format: "%02x", $0) }.joined()
        XCTAssertEqual(hex, "8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8")
    }

    func testReplicaStorePerf1000Rows() throws {
        let core = makeCore()
        try core.open(account: alice)
        let ops = (0..<1000).map { index in
            ReplicaOp.put(store: "entries", key: String(format: "k/%04d", index), value: "payload-\(index)")
        }
        let writeStart = Date().timeIntervalSinceReferenceDate
        try core.write(ops)
        let writeMs = (Date().timeIntervalSinceReferenceDate - writeStart) * 1000.0

        let listStart = Date().timeIntervalSinceReferenceDate
        let listed = try core.list(store: "entries")
        let listMs = (Date().timeIntervalSinceReferenceDate - listStart) * 1000.0
        XCTAssertEqual(listed.count, 1000)

        let keys = (0..<50).map { String(format: "k/%04d", ($0 * 17) % 1000) }
        let getManyStart = Date().timeIntervalSinceReferenceDate
        let values = try core.getMany(store: "entries", keys: keys)
        let getManyMs = (Date().timeIntervalSinceReferenceDate - getManyStart) * 1000.0
        XCTAssertEqual(values.compactMap { $0 }.count, 50)

        core.close()
        let reopenStart = Date().timeIntervalSinceReferenceDate
        try core.open(account: alice)
        let reopened = try core.list(store: "entries")
        let openListMs = (Date().timeIntervalSinceReferenceDate - reopenStart) * 1000.0
        XCTAssertEqual(reopened.count, 1000)

        let summary: [String: Any] = [
            "rows": 1000,
            "writeMs": (writeMs * 100.0).rounded() / 100.0,
            "listMs": (listMs * 100.0).rounded() / 100.0,
            "getMany50Ms": (getManyMs * 100.0).rounded() / 100.0,
            "openListMs": (openListMs * 100.0).rounded() / 100.0,
        ]
        if let data = try? JSONSerialization.data(withJSONObject: summary, options: [.sortedKeys]),
           let json = String(data: data, encoding: .utf8) {
            print("EXO_REPLICA_PERF \(json)")
            fflush(stdout)
        }
    }
}
