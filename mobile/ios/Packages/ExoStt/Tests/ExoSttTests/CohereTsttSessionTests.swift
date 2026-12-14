import Foundation
import XCTest
@testable import ExoStt

final class CohereTsttSessionTests: XCTestCase {
    private var tempDir: URL!

    override func setUp() {
        super.setUp()
        tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("tstt-session-tests-\(UUID().uuidString)", isDirectory: true)
        try? FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: tempDir)
        super.tearDown()
    }

    func testMissingModelReturnsCleanLoadError() {
        let dir: URL = tempDir
        XCTAssertThrowsError(try CohereTsttSession.load(directory: dir, audioURL: { _ in dir })) { error in
            XCTAssertEqual(error as? CohereTsttSessionError, .loadFailed(CohereTsttSession.modelFileName))
        }
    }

    func testCorruptOrTruncatedModelFileReturnsCleanLoadError() throws {
        let modelURL = tempDir.appendingPathComponent(CohereTsttSession.modelFileName)
        try Data("not-a-valid-tstt-checkpoint".utf8).write(to: modelURL)
        let dir: URL = tempDir
        XCTAssertThrowsError(try CohereTsttSession.load(directory: dir, audioURL: { _ in dir })) { error in
            XCTAssertEqual(error as? CohereTsttSessionError, .loadFailed(CohereTsttSession.modelFileName))
        }
    }
}
