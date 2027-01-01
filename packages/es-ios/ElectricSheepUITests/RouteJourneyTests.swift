import XCTest

/// The real iOS networking stack (ATS with NSAllowsLocalNetworking, URLSession pinning) against one
/// host's two routes on loopback (test/porter-serve.mjs, via test/route-journey.sh): the LAN front
/// with its own key, and a fake Cloudflare Access edge. Reads what each route saw from its control.
final class RouteJourneyTests: XCTestCase {
    struct Token: Decodable { let id, secret: String }
    struct Host: Decodable { let id, code, control, lan, pin, impostor, cf, link: String; let token: Token }
    struct Run: Decodable { let host: Host }
    var dir: URL { URL(fileURLWithPath: ProcessInfo.processInfo.environment["ES_IOS_RUN"] ?? "/tmp/sheep-run") }
    var host: Host { try! JSONDecoder().decode(Run.self, from: Data(contentsOf: dir.appendingPathComponent("porter.json"))).host }

    override func setUpWithError() throws {
        if !FileManager.default.fileExists(atPath: dir.appendingPathComponent("porter.json").path) { throw XCTSkip("run via test/route-journey.sh") }
    }
    @discardableResult
    func control(_ body: [String: Any]) -> [String: Any] {
        var r = URLRequest(url: URL(string: host.control)!); r.httpMethod = "POST"; r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.httpBody = try! JSONSerialization.data(withJSONObject: body)
        let done = expectation(description: "control"); var out: [String: Any] = [:]
        URLSession.shared.dataTask(with: r) { d, _, _ in out = (d.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]) ?? [:]; done.fulfill() }.resume()
        wait(for: [done], timeout: 10)
        return out
    }
    func seen(_ route: String) -> [[String: Any]] { ((control([:])["seen"] as? [String: Any])?[route] as? [[String: Any]]) ?? [] }
    func waitSeen(_ route: String, timeout: TimeInterval = 20, _ match: ([String: Any]) -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline { if seen(route).contains(where: match) { return true }; usleep(400_000) }
        return false
    }
    func shot(_ app: XCUIApplication, _ name: String) {
        let a = XCTAttachment(screenshot: app.screenshot()); a.name = name; a.lifetime = .keepAlways; add(a)
        try? app.screenshot().pngRepresentation.write(to: dir.appendingPathComponent("\(name).png"))
    }
    func launch(_ link: String, reset: Bool) -> XCUIApplication {
        let app = XCUIApplication()
        let h = host
        let code = (control(["openPairing": true])["code"] as? String) ?? ""
        app.launchArguments = (reset ? ["-sheep.reset", "YES"] : []) + ["-sheep.routeLog", dir.appendingPathComponent("route-attempts.log").path, "-sheep.link", link, "-sheep.code", code, "-sheep.clientID", h.token.id, "-sheep.secret", h.token.secret]
        app.launch()
        return app
    }
    func linkWith(lan: String) -> String {
        let h = host
        return h.link.replacingOccurrences(of: h.lan.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!, with: lan.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!)
    }

    func testHomeNetworkThenCloudflare() throws {
        control(["reset": true, "lan": "up", "cf": "up"])
        // 1. Paired from the link over the pinned LAN front: ATS lets it through, the pin matches.
        var app = launch(host.link, reset: true)
        XCTAssertTrue(waitSeen("lan") { ($0["path"] as? String) == "/__es/device-pair" }, "paired over LAN")
        XCTAssertTrue(waitSeen("lan") { ($0["cookie"] as? Bool) == true }, "paired requests ride the LAN route")
        sleep(2)
        shot(app, "route-01-lan")
        XCTAssertFalse(seen("lan").contains { ($0["token"] as? Bool) == true }, "no Access token on LAN")
        XCTAssertTrue(seen("cf").isEmpty, "Cloudflare untouched while home; saw \(seen("cf"))")
        app.terminate()

        // 2. Away from home: the LAN front is gone; the same pairing works over Cloudflare with the token.
        control(["reset": true, "lan": "down"])
        app = launch(host.link, reset: false)
        XCTAssertTrue(waitSeen("cf") { ($0["cookie"] as? Bool) == true && ($0["token"] as? Bool) == true }, "same cookie, plus the token, over Cloudflare")
        sleep(2)
        shot(app, "route-02-cloudflare")
        XCTAssertFalse(seen("cf").contains { ($0["path"] as? String) == "/__es/pair" }, "no second pairing")
        app.terminate()
    }

    func testImpostorKeyIsRefused() throws {
        control(["reset": true, "lan": "up", "cf": "down"])
        // Someone else's network answers at the LAN address with another key; Cloudflare unreachable.
        let app = launch(linkWith(lan: host.impostor), reset: true)
        sleep(6)
        shot(app, "route-03-impostor")
        XCTAssertTrue(seen("impostor").isEmpty, "TLS refused: not one HTTP request, so no cookie, code or token reached it")
        control(["cf": "up"])
    }
}
