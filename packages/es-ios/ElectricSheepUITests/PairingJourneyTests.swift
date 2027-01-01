import XCTest

/// Pairing without typing an address (test/porter-serve.mjs: the real gateway behind a LAN front on
/// loopback, advertised over Bonjour as the Mac does while sheep-pair's window is open).
final class PairingJourneyTests: XCTestCase {
    struct Host: Decodable { let control, lan, pin: String }
    struct Run: Decodable { let host: Host }
    var dir: URL { URL(fileURLWithPath: ProcessInfo.processInfo.environment["ES_IOS_RUN"] ?? "/tmp/sheep-run") }
    var host: Host { try! JSONDecoder().decode(Run.self, from: Data(contentsOf: dir.appendingPathComponent("porter.json"))).host }
    override func setUpWithError() throws {
        if !FileManager.default.fileExists(atPath: dir.appendingPathComponent("porter.json").path) { throw XCTSkip("run via test/route-journey.sh") }
        continueAfterFailure = false
    }
    func openWindow() -> String {
        var r = URLRequest(url: URL(string: host.control)!); r.httpMethod = "POST"; r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.httpBody = try! JSONSerialization.data(withJSONObject: ["reset": true, "lan": "up", "openPairing": true])
        let done = expectation(description: "open"); var code = ""
        URLSession.shared.dataTask(with: r) { d, _, _ in code = ((d.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any])?["code"] as? String) ?? ""; done.fulfill() }.resume()
        wait(for: [done], timeout: 10)
        return code
    }
    func shot(_ app: XCUIApplication, _ name: String) {
        let a = XCTAttachment(screenshot: app.screenshot()); a.name = name; a.lifetime = .keepAlways; add(a)
        try? app.screenshot().pngRepresentation.write(to: dir.appendingPathComponent("\(name).png"))
    }
    func allowLocalNetwork() {
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let allow = springboard.buttons["Allow"]
        if allow.waitForExistence(timeout: 3) { allow.tap() }
    }

    func testPickTheMacAndTypeTheCode() {
        let code = openWindow()
        let app = XCUIApplication()
        app.launchArguments = ["-sheep.reset", "YES"]
        app.launch()
        allowLocalNetwork()
        let mac = app.buttons["nearby-ygnium"]
        XCTAssertTrue(mac.waitForExistence(timeout: 20), "the Mac shows up under Nearby")
        shot(app, "pair-01-nearby")
        mac.tap()
        let field = app.textFields["pair-code"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap(); field.typeText(code)
        app.buttons["pair-nearby"].tap()
        XCTAssertTrue(app.tabBars.buttons["Work"].waitForExistence(timeout: 20), "paired: the app opens on Work")
        shot(app, "pair-02-paired")
    }

    func testScanTheQRCode() {
        let code = openWindow()
        let app = XCUIApplication()
        app.launchArguments = ["-sheep.reset", "YES"]
        app.launch()
        allowLocalNetwork()
        let h = host
        let link = "sheep://pair?host=ygnium&lan=\(h.lan.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!)&pin=\(h.pin.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!)&code=\(code)"
        app.open(URL(string: link)!)
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        if springboard.buttons["Open"].waitForExistence(timeout: 3) { springboard.buttons["Open"].tap() }
        XCTAssertTrue(app.tabBars.buttons["Work"].waitForExistence(timeout: 20), "paired from the link alone, nothing typed")
        shot(app, "pair-03-from-qr")
    }
}
