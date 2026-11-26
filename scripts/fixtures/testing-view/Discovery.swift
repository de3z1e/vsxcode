import XCTest
import Testing

// The Testing view's check adds this file to the test target of the background-build fixture. Before SourceKit-LSP listed
// the tests, the view found only classes declared directly on XCTestCase and the test methods written in their bodies.

/// A base class of the project's own, with no tests of its own.
class SandboxBase: XCTestCase {}

class BaseWithTest: XCTestCase {
    func testInheritedFromBase() {}
}

final class DerivedCase: BaseWithTest {
    func testOwn() {}
}

extension DerivedCase {
    func testInExtension() {}
}

final class OnSandbox: SandboxBase {
    func testOnSandbox() async throws {}
}

@Suite struct DiscoverySuite {
    @Test func plain() {}
    @Test("Named display", arguments: [1, 2]) func parameterized(value: Int) {}
}

@Test func freeFunction() {}
