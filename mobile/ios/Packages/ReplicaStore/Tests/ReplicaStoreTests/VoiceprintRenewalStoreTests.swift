import Foundation
import XCTest
@testable import ReplicaStore

final class VoiceprintRenewalStoreTests: XCTestCase {
    private let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    private let secrets = MemorySecretStore()
    private var store: VoiceprintRenewalStore { VoiceprintRenewalStore(directory: directory, secrets: secrets) }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
    }

    func testRotationAcrossRestartsAndByteLimit() throws {
        XCTAssertNil(try store.read())
        try store.write("first")
        let rotated = String(repeating: "é", count: 8192)
        try store.write(rotated)
        XCTAssertThrowsError(try store.write(rotated + "x"))
        XCTAssertEqual(try store.read(), rotated)
        XCTAssertEqual(try directory.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
        let blob = try Data(contentsOf: directory.appendingPathComponent("renewal"))
        XCTAssertNil(blob.range(of: Data(rotated.utf8)))
        try store.clear()
        try store.clear()
        XCTAssertNil(try store.read())
        XCTAssertTrue(secrets.secrets.isEmpty)
    }

    func testReinstallDoesNotReuseSurvivingKey() throws {
        try store.write("previous installation")
        let file = directory.appendingPathComponent("renewal")
        let oldBlob = try Data(contentsOf: file)
        try FileManager.default.removeItem(at: directory)
        XCTAssertNil(try store.read())
        try store.write("new installation")
        try oldBlob.write(to: file)
        XCTAssertThrowsError(try store.read())
    }

    func testMissingKeyIsNotAnEmptySlot() throws {
        try store.write("record")
        try secrets.deleteAll()
        XCTAssertThrowsError(try store.read())
        try store.clear()
        XCTAssertNil(try store.read())
    }
}
