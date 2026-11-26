import XCTest
import Testing

// Results the Testing view reads from a run: XCTest's console lines and xcodebuild's result stream. Every outcome and
// every form in which the stream names a failing test appears here once.

final class FailingCase: XCTestCase {
    func testFails() { XCTAssertEqual(1, 2, "one is not two") }
    func testPasses() {}
    func testSkipped() throws { throw XCTSkip("not here") }
}

@Suite("Display Suite") struct FailingSuite {
    @Test func failing() { #expect(1 == 2) }
    @Test func passing() {}
    @Test(arguments: [1, 2, 3]) func cases(value: Int) { #expect(value != 2) }
    @Test(.disabled("off")) func disabledOne() {}
    @Test func knownIssue() { withKnownIssue { #expect(1 == 2) } }

    @Suite struct Nested {
        @Test func deep() {}
        @Test func innerFails() { #expect(Bool(false)) }
    }
}

@Test func freeFails() { #expect(Bool(false)) }
