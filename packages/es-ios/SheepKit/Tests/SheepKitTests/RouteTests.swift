import XCTest
@testable import SheepKit

final class PairingLinkTests: XCTestCase {
    let pin = Data(repeating: 7, count: 32).base64EncodedString()

    func testOneHostTwoRoutes() throws {
        let l = try XCTUnwrap(PairingLink("sheep://pair?host=ygnium&lan=https://ygnium.local:47143&pin=\(pin.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!)&cf=https://sheep-ygnium.murtaza.earth"))
        XCTAssertEqual(l.hostID, "ygnium")
        XCTAssertEqual(l.routes.map(\.kind), [.lan, .cloudflare])
        XCTAssertEqual(l.canonical, Origin.normalize("https://sheep-ygnium.murtaza.earth"), "one cookie jar, keyed by the Cloudflare name")
        XCTAssertEqual(l.routes[0].pin, pin)
    }
    func testLANNeedsTLSAndAPin() {
        XCTAssertEqual(PairingLink("sheep://pair?host=y&lan=http://ygnium.local:47143&pin=\(pin)&cf=https://a.example")?.routes.map(\.kind), [.cloudflare])
        XCTAssertEqual(PairingLink("sheep://pair?host=y&lan=https://ygnium.local:47143&cf=https://a.example")?.routes.map(\.kind), [.cloudflare])
        XCTAssertNil(PairingLink("sheep://pair?host=y&lan=https://ygnium.local:47143&pin=short"))
        XCTAssertNil(PairingLink("sheep://pair?lan=https://x&pin=\(pin)"), "no host id")
        XCTAssertNil(PairingLink("sheep://pair?host=y&cf=http://sheep.example"), "Cloudflare route is https")
    }
    func testAccessTokenNeverOnLAN() throws {
        let creds = MemoryCredentials()
        let lan = HostRoute(kind: .lan, origin: "https://ygnium.local:47143", pin: pin)
        let cf = HostRoute(kind: .cloudflare, origin: "https://sheep.example")
        creds.setToken(cf.origin, AccessToken(clientID: "id", secret: "s"))
        creds.setToken(lan.origin, AccessToken(clientID: "id", secret: "s")) // even if one were stored there by mistake
        creds.setCookies(cf.origin, ["es_remote": "n.h"])
        let g = Gateway(origin: cf.origin, credentials: creds, routes: [lan, cf])
        let r = try g.makeRequest("POST", "/oc/session/x/input", body: Data("{}".utf8))
        let onLAN = g.target(r, lan), onCF = g.target(r, cf)
        XCTAssertNil(onLAN.value(forHTTPHeaderField: "CF-Access-Client-Secret"))
        XCTAssertEqual(onLAN.value(forHTTPHeaderField: "Origin"), lan.origin)
        XCTAssertEqual(onLAN.url?.absoluteString, "https://ygnium.local:47143/oc/session/x/input")
        XCTAssertEqual(onLAN.value(forHTTPHeaderField: "Cookie"), "es_remote=n.h", "one pairing serves both routes")
        XCTAssertEqual(onCF.value(forHTTPHeaderField: "CF-Access-Client-Secret"), "s")
        XCTAssertEqual(onCF.value(forHTTPHeaderField: "Origin"), cf.origin)
    }
    func testUnpinnedLANRouteIsDropped() {
        let g = Gateway(origin: "https://sheep.example", credentials: MemoryCredentials(), routes: [HostRoute(kind: .lan, origin: "https://x.local:1"), HostRoute(kind: .cloudflare, origin: "https://sheep.example")])
        XCTAssertEqual(g.routes.map(\.kind), [.cloudflare])
    }
}

/// One host behind the LAN front and a fake Cloudflare edge, all on loopback (test/porter-serve.mjs).
final class RouteTests: XCTestCase {
    struct Token: Decodable { let id, secret: String }
    struct Host: Decodable { let id, code, control, lan, pin, impostor, blackhole, cf, link, `public`: String; let token: Token }
    struct Run: Decodable { let control, clips: String; let host: Host }
    var run: Run!
    var host: Host { run.host }

    // XCTest runs the async setUp before setUpWithError, so everything is here.
    override func setUp() async throws {
        guard let dir = ProcessInfo.processInfo.environment["ES_PORTER_RUN"] else { throw XCTSkip("set ES_PORTER_RUN (test/porter-serve.mjs)") }
        run = try JSONDecoder().decode(Run.self, from: Data(contentsOf: URL(fileURLWithPath: dir).appendingPathComponent("porter.json")))
        try await post(run.host.control, ["reset": true, "lan": "up", "cf": "up", "after": ""])
        try await post(run.control, [:])
    }
    @discardableResult
    func post(_ url: String?, _ body: [String: Any]) async throws -> JSON {
        guard let url else { return .null }
        var r = URLRequest(url: URL(string: url)!); r.httpMethod = "POST"; r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.httpBody = try JSONSerialization.data(withJSONObject: body)
        return try JSON.parse(try await URLSession.shared.data(for: r).0)
    }
    func routesLog() async throws -> JSON { try await post(host.control, [:]) }
    func fixtureLog() async throws -> JSON { try JSON.parse(try await URLSession.shared.data(from: URL(string: run.control)!).0) }
    func inputs(_ j: JSON) -> [JSON] { j["writes"].array.filter { ($0["path"].string ?? "").hasSuffix("/input") } }

    /// A phone paired from the host's link: one cookie jar, the Access token stored for the CF route only.
    func gateway(lan: String? = nil, pin: String? = nil, token: Token? = nil, withCF: Bool = true, pairOn: HostRoute.Kind? = nil) async throws -> Gateway {
        var routes = try XCTUnwrap(PairingLink(host.link)).routes
        if let lan { routes[0] = HostRoute(kind: .lan, origin: lan, pin: pin ?? host.pin) }
        if !withCF { routes.removeAll { $0.kind == .cloudflare } }
        let creds = MemoryCredentials()
        let t = token ?? host.token
        creds.setToken(host.cf, AccessToken(clientID: t.id, secret: t.secret))
        // Pair over a route that works (the real pairing happens at home or over Cloudflare once).
        let pairer = Gateway(origin: host.cf, credentials: creds, routes: try XCTUnwrap(PairingLink(host.link)).routes.filter { pairOn == nil || $0.kind == pairOn })
        pairer.lanEligible = { true }
        if pairOn == .lan {
            // On the LAN the front pairs by a one-time code (sheep-pair); the long code is refused there.
            let code = try await post(host.control, ["openPairing": true])["code"].string ?? ""
            let r = try await LocalPairing.pair(lan: host.lan, pin: host.pin, code: code, expectHost: "ygnium", device: "test-device-\(UUID().uuidString.prefix(8))", name: "test", credentials: creds)
            creds.setCookies(host.cf, creds.cookies(r.route.origin))
        } else if token == nil { let ok = try await pairer.pair(code: host.code); XCTAssertTrue(ok) }
        let g = Gateway(origin: host.cf, credentials: creds, routes: routes)
        g.lanEligible = { true }
        return g
    }
    func time<T>(_ f: () async throws -> T) async rethrows -> (T, Int) {
        let start = Date(); let v = try await f(); return (v, Int(Date().timeIntervalSince(start) * 1000))
    }

    func testLANWorksAndCarriesNoToken() async throws {
        let g = try await gateway(pairOn: .lan)
        try await post(host.control, ["reset": true])
        let r = PorterRelay(api: Api(g))
        let (p, ms) = try await time { try await r.pointer() }
        XCTAssertEqual(g.lastRoute, .lan)
        let t = try await r.ask("Over the home network", requestID: "watch-lan", pointer: p)
        let reply = try await r.follow(t, interval: .milliseconds(300), deadline: Time.nowMs() + 20_000)
        XCTAssertTrue(reply.text.contains("Over the home network"))
        let seen = try await routesLog()["seen"]
        XCTAssertEqual(seen["cf"].array.count, 0, "Cloudflare never used while LAN answers")
        XCTAssertFalse(seen["lan"].array.contains { $0["token"].bool == true }, "no Access token on the LAN route")
        XCTAssertTrue(seen["lan"].array.contains { $0["cookie"].bool == true && $0["path"].string?.hasSuffix("/input") == true })
        print("ROUTE lan first call (probe + pointer): \(ms) ms")
    }

    func testCancelledRequestDoesNotMarkLANDown() async throws {
        let g = try await gateway(pairOn: .lan)
        _ = try await g.get("/es/api/frontdesk/pointer")
        try await post(host.control, ["reset": true])
        for _ in 0..<5 {
            let t = Task { try await g.get("/es/api/notification-events") }
            try await Task.sleep(for: .milliseconds(20)); t.cancel(); _ = await t.result
        }
        _ = try await g.get("/es/api/frontdesk/pointer")
        XCTAssertEqual(g.lastRoute, .lan, "a cancelled request is not a LAN failure")
        let cf = try await routesLog()["seen"]["cf"].array
        XCTAssertTrue(cf.isEmpty, "Cloudflare untouched; saw \(cf.count)")
    }

    func testLANRefusedFallsBackQuickly() async throws {
        let g = try await gateway(pairOn: .cloudflare)
        try await post(host.control, ["lan": "down"])
        let (p, ms) = try await time { try await PorterRelay(api: Api(g)).pointer() }
        XCTAssertEqual(p.session, "ses_porter_fixture")
        XCTAssertEqual(g.lastRoute, .cloudflare)
        XCTAssertLessThan(ms, 1_000, "a refused connection fails over at once")
        let (_, again) = try await time { try await PorterRelay(api: Api(g)).pointer() }
        XCTAssertEqual(g.lastRoute, .cloudflare)
        print("ROUTE lan refused → cf: first \(ms) ms, next \(again) ms (LAN skipped for 30 s)")
    }

    func testLANSilentFallsBackAfterTimeout() async throws {
        let g = try await gateway(lan: host.blackhole, pairOn: .cloudflare)
        let (p, ms) = try await time { try await PorterRelay(api: Api(g)).pointer() }
        XCTAssertEqual(p.session, "ses_porter_fixture")
        XCTAssertEqual(g.lastRoute, .cloudflare)
        XCTAssertGreaterThanOrEqual(ms, 1_400); XCTAssertLessThan(ms, 3_000)
        let (_, again) = try await time { try await PorterRelay(api: Api(g)).pointer() }
        XCTAssertLessThan(again, 1_000)
        print("ROUTE lan silent → cf: first \(ms) ms (1.5 s probe), next \(again) ms")
    }

    func testLANLostAfterSendReceiptFoundOnCloudflare() async throws {
        let g = try await gateway(pairOn: .lan)
        let r = PorterRelay(api: Api(g))
        let p = try await r.pointer()
        try await post(host.control, ["reset": true, "lan": "drop-after-forward"])
        let t = try await r.ask("Lost on the way back", requestID: "watch-drop-after", pointer: p)
        XCTAssertNotNil(t.messageID, "the receipt on the Cloudflare route proved it arrived")
        let reply = try await r.follow(t, interval: .milliseconds(300), deadline: Time.nowMs() + 20_000)
        XCTAssertTrue(reply.text.contains("Lost on the way back"))
        let posts = inputs(try await fixtureLog())
        XCTAssertEqual(posts.count, 1, "never resent")
        let seen = try await routesLog()["seen"]
        XCTAssertTrue(seen["cf"].array.contains { $0["method"].string == "GET" && $0["path"].string?.hasSuffix("/input") == true }, "looked for the receipt")
        XCTAssertFalse(seen["cf"].array.contains { $0["method"].string == "POST" && $0["path"].string?.hasSuffix("/input") == true })
    }

    func testLANLostBeforeHostSawItResendsOnceSameID() async throws {
        let g = try await gateway(pairOn: .lan)
        let r = PorterRelay(api: Api(g))
        let p = try await r.pointer()
        try await post(host.control, ["reset": true, "lan": "drop-before-forward"])
        let t = try await r.ask("Lost on the way there", requestID: "watch-drop-before", pointer: p)
        XCTAssertNotNil(t.messageID)
        let posts = inputs(try await fixtureLog())
        XCTAssertEqual(posts.count, 1, "the host saw it exactly once")
        XCTAssertEqual(posts.first?["body"]["requestID"].string, "watch-drop-before")
        let seen = try await routesLog()["seen"]
        XCTAssertEqual(seen["cf"].array.filter { $0["method"].string == "POST" && $0["path"].string?.hasSuffix("/input") == true }.count, 1, "receipt absent, so one resend on Cloudflare")
    }

    func testLANLostAndCloudflareDownIsUnknownNotResent() async throws {
        let g = try await gateway(pairOn: .lan)
        let r = PorterRelay(api: Api(g))
        let p = try await r.pointer()
        try await post(host.control, ["reset": true, "lan": "drop-after-forward", "after": "cf-down"])
        do {
            _ = try await r.ask("Nobody can say", requestID: "watch-unknown", pointer: p)
            XCTFail("expected unknownDelivery")
        } catch let f as PorterFailure {
            guard case .unknownDelivery = f else { return XCTFail("got \(f)") }
            XCTAssertTrue(f.message.contains("may or may not"), f.message)
        }
        let landed = inputs(try await fixtureLog()).count
        XCTAssertEqual(landed, 1, "it did arrive once; nothing resent")
        let seen = try await routesLog()["seen"]
        XCTAssertFalse(seen["cf"].array.contains { $0["method"].string == "POST" })
    }

    func testWrongLANKeyRefusedBeforeAnyCookieOrToken() async throws {
        let g = try await gateway(lan: host.impostor, pairOn: .cloudflare)
        try await post(host.control, ["reset": true])
        let p = try await PorterRelay(api: Api(g)).pointer()
        XCTAssertEqual(p.session, "ses_porter_fixture")
        XCTAssertEqual(g.lastRoute, .cloudflare, "fell back to Cloudflare")
        let lanOnly = try await gateway(lan: host.impostor, withCF: false, pairOn: .cloudflare)
        do { _ = try await lanOnly.get("/es/api/frontdesk/pointer"); XCTFail("impostor accepted") }
        catch GatewayError.untrustedKey {}
        let seen = try await routesLog()["seen"]
        XCTAssertEqual(seen["impostor"].array.count, 0, "the TLS handshake failed: no HTTP request, so no cookie or token, ever reached it")
    }

    func testBadTokenIsRefusedByAccess() async throws {
        let g = try await gateway(token: Token(id: host.token.id, secret: "wrong"), pairOn: .lan)
        try await post(host.control, ["reset": true, "lan": "down"])
        do { _ = try await PorterRelay(api: Api(g)).pointer(); XCTFail("bad token accepted") }
        catch let f as PorterFailure { XCTAssertEqual(f, .noHost("Cloudflare Access refused the request.")) }
        let seen = try await routesLog()["seen"]
        XCTAssertEqual(seen["cf"].array.count, 1, "one refused request, no retry loop")
        let none = inputs(try await fixtureLog())
        XCTAssertTrue(none.isEmpty)
    }

    func testBothRoutesDown() async throws {
        let g = try await gateway(pairOn: .lan)
        let r = PorterRelay(api: Api(g))
        let p = try await r.pointer()
        try await post(host.control, ["reset": true, "lan": "down", "cf": "down"])
        do { _ = try await r.pointer(); XCTFail() } catch let f as PorterFailure { XCTAssertEqual(f.code, "no-host") }
        do { _ = try await r.ask("Into the void", requestID: "watch-void", pointer: p); XCTFail() }
        catch let f as PorterFailure { XCTAssertEqual(f.code, "no-host"); XCTAssertTrue(f.message.contains("Nothing was sent"), f.message) }
        let none = inputs(try await fixtureLog())
        XCTAssertTrue(none.isEmpty)
    }

    func testVoiceAndEventStreamOnEachRoute() async throws {
        let wav = try VoiceClip.wav(from: URL(fileURLWithPath: run.clips + "/ask.m4a"))
        for kind in [HostRoute.Kind.lan, .cloudflare] {
            let g = try await gateway(pairOn: .lan)
            if kind == .cloudflare { try await post(host.control, ["lan": "down"]) } else { try await post(host.control, ["lan": "up"]) }
            let r = PorterRelay(api: Api(g))
            let (heard, ms) = try await time { try await r.transcribe(wav: wav) }
            XCTAssertTrue(heard.lowercased().contains("nightly"), heard)
            XCTAssertEqual(g.lastRoute, kind)
            let arrivals = Arrivals()
            try await g.stream("/es/api/notification-events") { _ in arrivals.add() }
            XCTAssertEqual(g.lastRoute, kind)
            let at = arrivals.times
            XCTAssertEqual(at.count, 3)
            XCTAssertGreaterThan(at[2] - at[0], 0.6, "events arrive as sent, not buffered to the end")
            print("ROUTE \(kind): \(wav.count / 1024) KB voice upload + whisper \(ms) ms; 3 events over \(Int((at[2] - at[0]) * 1000)) ms")
        }
    }
}

final class Arrivals: @unchecked Sendable {
    private let lock = NSLock()
    private var t: [TimeInterval] = []
    func add() { lock.withLock { t.append(Date().timeIntervalSince1970) } }
    var times: [TimeInterval] { lock.withLock { t } }
}

/// Pairing over the LAN by sheep-pair's one-time code (QR or typed), against the real gateway behind
/// the test LAN front (test/porter-serve.mjs).
final class LocalPairingTests: XCTestCase {
    struct Host: Decodable { let control, lan, pin, impostor: String }
    struct Run: Decodable { let host: Host }
    var host: Host!
    override func setUp() async throws {
        guard let dir = ProcessInfo.processInfo.environment["ES_PORTER_RUN"] else { throw XCTSkip("set ES_PORTER_RUN (test/porter-serve.mjs)") }
        host = try JSONDecoder().decode(Run.self, from: Data(contentsOf: URL(fileURLWithPath: dir).appendingPathComponent("porter.json"))).host
        try await post(["reset": true, "lan": "up", "cf": "up", "closePairing": true])
    }
    @discardableResult
    func post(_ body: [String: Any]) async throws -> JSON {
        var r = URLRequest(url: URL(string: host.control)!); r.httpMethod = "POST"; r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.httpBody = try JSONSerialization.data(withJSONObject: body)
        return try JSON.parse(try await URLSession.shared.data(for: r).0)
    }
    func open() async throws -> String { try await post(["openPairing": true])["code"].string ?? "" }
    func pair(lan: String? = nil, pin: String?, code: String, creds: Credentials = MemoryCredentials()) async throws -> LocalPairingResult {
        try await LocalPairing.pair(lan: lan ?? host.lan, pin: pin, code: code, expectHost: "ygnium", device: "test-device-0001", name: "test", credentials: creds)
    }

    func testQRCodePairsWithoutTypingAndWorks() async throws {
        let code = try await open()
        let creds = MemoryCredentials()
        let r = try await pair(pin: host.pin, code: code, creds: creds)
        XCTAssertEqual(r.host, "ygnium")
        XCTAssertEqual(r.route.pin, host.pin)
        let g = Gateway(origin: r.route.origin, credentials: creds, routes: [r.route]); g.lanEligible = { true }
        let p = try await PorterRelay(api: Api(g)).pointer()
        XCTAssertEqual(p.session, "ses_porter_fixture", "paired: the gateway behind answers")
        do { _ = try await pair(pin: host.pin, code: code); XCTFail("code reused") } catch LocalPairingError.noWindow {}
    }
    func testTypedCodeLearnsTheKeyAndBindsIt() async throws {
        let code = try await open()
        let r = try await pair(pin: nil, code: code.lowercased().replacingOccurrences(of: "-", with: " "))
        XCTAssertEqual(r.route.pin, host.pin, "the key learnt on first contact is the Mac's")
    }
    func testWrongCodeThenUsedUp() async throws {
        let code = try await open()
        for _ in 0..<5 { do { _ = try await pair(pin: host.pin, code: "AAAAA-AAAAA"); XCTFail() } catch LocalPairingError.wrongCode {} }
        do { _ = try await pair(pin: host.pin, code: code); XCTFail("used-up code accepted") } catch LocalPairingError.noWindow {}
    }
    func testNoWindowOpen() async throws {
        do { _ = try await pair(pin: host.pin, code: "ABCDE-FGHJK"); XCTFail() } catch LocalPairingError.noWindow(let m) { XCTAssertTrue(m.contains("sheep-pair"), m) }
    }
    func testRelayWithAnotherKeyCannotUseTheCode() async throws {
        let code = try await open()
        let creds = MemoryCredentials()
        do { _ = try await pair(lan: host.impostor, pin: nil, code: code, creds: creds); XCTFail("relay paired") } catch LocalPairingError.wrongCode {}
        XCTAssertTrue(creds.cookies(Origin.normalize(host.impostor)).isEmpty, "no cookie came back through the relay")
        let r = try await pair(pin: host.pin, code: code)
        XCTAssertEqual(r.host, "ygnium", "the real phone still pairs with the same window")
    }
    func testQRKeyRefusesAnImpostorBeforeSending() async throws {
        let code = try await open()
        do { _ = try await pair(lan: host.impostor, pin: host.pin, code: code); XCTFail() } catch LocalPairingError.failed(let m) { XCTAssertTrue(m.contains("different key"), m) }
        let seen = try await post([:])["seen"]["impostor"].array
        XCTAssertEqual(seen.count, 0, "TLS refused: nothing reached it")
    }
    func testLongCodePairingIsNotReachableOnTheLAN() async throws {
        let route = HostRoute(kind: .lan, origin: host.lan, pin: host.pin)
        let g = Gateway(origin: host.lan, credentials: MemoryCredentials(), routes: [route]); g.lanEligible = { true }
        let (_, http) = try await g.send(try g.makeRequest("POST", "/__es/pair", body: Data("code=guess".utf8), contentType: "application/x-www-form-urlencoded"))
        XCTAssertEqual(http.statusCode, 403)
    }
    func testFindsTheMacOverBonjour() async throws {
        let label = "sheep-test-\(Int.random(in: 1000...9999))"
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/dns-sd")
        p.arguments = ["-R", "Electric Sheep on \(label)", NearbyBrowser.service, "local", "47199", "host=\(label)", "label=\(label)", "lan=\(host.lan)"]
        p.standardOutput = FileHandle.nullDevice
        try p.run()
        defer { p.terminate() }
        let found = expectation(description: "found")
        let browser = NearbyBrowser()
        let once = NSLock(); var done = false
        browser.start(onChange: { macs in
            if let m = macs.first(where: { $0.host == label }) { once.withLock { if !done { done = true; XCTAssertEqual(m.lan, Origin.normalize(self.host.lan)); found.fulfill() } } }
        })
        await fulfillment(of: [found], timeout: 10)
        browser.stop()
    }
}
