import XCTest
@testable import SheepKit

/// No server needed: nothing listens on the address, so pairing must say which address and why.
final class PairingErrorTests: XCTestCase {
    func testUnreachableSaysWhereAndWhyNotNoRoute() async throws {
        let before = LocalPairing.retryFor
        LocalPairing.retryFor = 0
        defer { LocalPairing.retryFor = before }
        do {
            _ = try await LocalPairing.pair(lan: "https://127.0.0.1:1", pin: "AAAA", code: "ABCDEFGHJK", expectHost: nil, device: "t", name: "t", credentials: MemoryCredentials())
            XCTFail("paired with nothing")
        } catch let e as LocalPairingError {
            let text = e.errorDescription ?? ""
            XCTAssertTrue(text.contains("127.0.0.1"), text)
            XCTAssertFalse(text.contains("No route to the host"), text)
        }
    }
}
