import XCTest
@testable import ExoStt

final class ForegroundMetalGateTests: XCTestCase {
    func testNoWindowStartsOutsideTheForeground() {
        let gate = ForegroundMetalGate()
        XCTAssertTrue(gate.isForeground)
        XCTAssertTrue(gate.beginWindow())
        gate.endWindow()
        gate.didEnterBackground()
        XCTAssertFalse(gate.isForeground)
        XCTAssertFalse(gate.beginWindow())
        XCTAssertEqual(gate.windowsInFlight, 0)
    }

    func testBackgroundingWaitsForTheWindowInFlight() {
        let gate = ForegroundMetalGate()
        XCTAssertTrue(gate.beginWindow())
        gate.didEnterBackground()
        let waited = expectation(description: "idle")
        DispatchQueue.global().async {
            XCTAssertTrue(gate.waitForIdle(timeout: 5))
            waited.fulfill()
        }
        Thread.sleep(forTimeInterval: 0.05)
        gate.endWindow()
        wait(for: [waited], timeout: 5)
    }

    func testWaitingIsBounded() {
        let gate = ForegroundMetalGate()
        XCTAssertTrue(gate.beginWindow())
        XCTAssertFalse(gate.waitForIdle(timeout: 0.05))
        gate.endWindow()
        XCTAssertTrue(gate.waitForIdle(timeout: 0.05))
    }

    func testBecomingActiveResumesOnlyAfterBackgrounding() {
        let gate = ForegroundMetalGate()
        var resumed = 0
        gate.onForeground { resumed += 1 }
        gate.didBecomeActive()
        XCTAssertEqual(resumed, 0)
        gate.didEnterBackground()
        gate.didEnterBackground()
        gate.didBecomeActive()
        gate.didBecomeActive()
        XCTAssertEqual(resumed, 1)
        XCTAssertTrue(gate.isForeground)
    }
}
