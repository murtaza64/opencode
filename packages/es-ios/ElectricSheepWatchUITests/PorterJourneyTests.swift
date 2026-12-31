import XCTest

/// Press and talk on the watch simulator, against the fixture Porter behind real es gateways
/// (test/porter-serve.mjs; ES_IOS_RUN names the folder with porter.json). The Debug build talks to
/// the gateway directly (DirectLink) and "records" a spoken fixture clip; transcription is real
/// whisper.cpp on this Mac through dev's gateway. Every write is checked on the fixture.
final class PorterJourneyTests: XCTestCase {
    struct Host: Decodable { let origin, code: String }
    struct Run: Decodable { let control: String; let voice, nowhisper: Host; let dead, clips: String }
    var dir: URL { URL(fileURLWithPath: ProcessInfo.processInfo.environment["ES_IOS_RUN"] ?? "/tmp/sheep-run") }
    var run: Run { try! JSONDecoder().decode(Run.self, from: Data(contentsOf: dir.appendingPathComponent("porter.json"))) }

    func scenario(_ s: [String: Any]) {
        var r = URLRequest(url: URL(string: run.control)!); r.httpMethod = "POST"; r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.httpBody = try! JSONSerialization.data(withJSONObject: s)
        let done = expectation(description: "scenario"); URLSession.shared.dataTask(with: r) { _, _, _ in done.fulfill() }.resume(); wait(for: [done], timeout: 10)
    }
    func log() -> [String: Any] {
        var out: [String: Any] = [:]
        let done = expectation(description: "log")
        URLSession.shared.dataTask(with: URL(string: run.control)!) { d, _, _ in out = (d.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]) ?? [:]; done.fulfill() }.resume()
        wait(for: [done], timeout: 10); return out
    }
    func writes() -> [[String: Any]] { log()["writes"] as? [[String: Any]] ?? [] }
    func inputs() -> [[String: Any]] { writes().filter { ($0["path"] as? String ?? "").hasSuffix("/input") } }
    func shot(_ app: XCUIApplication, _ name: String) {
        let s = app.screenshot()
        let a = XCTAttachment(screenshot: s); a.name = name; a.lifetime = .keepAlways; add(a)
        try? s.pngRepresentation.write(to: dir.appendingPathComponent("watch-\(name).png"))
    }
    func launch(_ host: Host? = nil, origin: String? = nil, clip: String = "ask", extra: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-sheep.origin", origin ?? host!.origin, "-sheep.code", host?.code ?? "NONE", "-sheep.clip", "\(run.clips)/\(clip).m4a", "-sheep.clipSeconds", "3", "-sheep.mute", "YES"] + extra
        app.launch()
        return app
    }
    func el(_ app: XCUIApplication, _ id: String) -> XCUIElement { app.descendants(matching: .any)[id].firstMatch }
    @discardableResult func wait(_ app: XCUIApplication, _ id: String, _ timeout: TimeInterval = 20) -> XCUIElement {
        let e = el(app, id); XCTAssert(e.waitForExistence(timeout: timeout), "waited for \(id)"); return e
    }

    func testPressAndTalk() {
        scenario(["replyDelayMs": 5_000])
        let app = launch(run.voice, extra: ["-sheep.cancelMs", "3000"])
        wait(app, "state-idle")
        XCTAssert(app.staticTexts["Porter · Ygnium"].waitForExistence(timeout: 10), "Porter reachable on the host")
        shot(app, "01-idle")
        el(app, "ask-button").tap()
        wait(app, "state-listening", 5); shot(app, "02-listening")
        wait(app, "state-transcribing", 10); shot(app, "03-transcribing")
        let heard = wait(app, "ask-heard", 30)
        XCTAssertTrue(heard.label.lowercased().contains("nightly"), heard.label)
        shot(app, "04-heard")
        wait(app, "state-waiting", 10); shot(app, "05-waiting")
        let reply = wait(app, "ask-reply", 30)
        XCTAssertTrue(reply.label.contains("Porter here"), reply.label)
        XCTAssertTrue(el(app, "ask-waited").label.hasPrefix("Waited "), el(app, "ask-waited").label)
        shot(app, "06-answered")
        let sent = inputs()
        XCTAssertEqual(sent.count, 1, "one request")
        XCTAssertEqual((sent.first?["path"] as? String), "/session/ses_porter_fixture/input", "Porter's own session")
        XCTAssertEqual((sent.first?["body"] as? [String: Any])?["delivery"] as? String, "queue")
        XCTAssertFalse(writes().contains { ($0["path"] as? String) == "/session" }, "no new session")
    }

    func testCancelSendsNothing() {
        scenario([:])
        let app = launch(run.voice, extra: ["-sheep.cancelMs", "6000"])
        wait(app, "state-idle"); el(app, "ask-button").tap()
        wait(app, "state-heard", 40)
        el(app, "ask-button").tap()   // Cancel is the main button while the transcript shows
        wait(app, "state-idle", 5)
        sleep(7)
        XCTAssertTrue(inputs().isEmpty, "cancelled: nothing sent")
    }

    func testLateReply() {
        scenario(["replyDelayMs": 16_000])
        let app = launch(run.voice)
        wait(app, "state-idle"); el(app, "ask-button").tap()
        wait(app, "state-waiting", 40)
        let elapsed = el(app, "ask-elapsed")
        let deadline = Date().addingTimeInterval(20)
        while Date() < deadline, (Int(elapsed.label.dropLast()) ?? 0) < 10 { usleep(500_000) }
        shot(app, "07-waiting-late")
        wait(app, "ask-reply", 30)
        let waited = Int(el(app, "ask-waited").label.components(separatedBy: " ")[1]) ?? 0
        XCTAssertGreaterThanOrEqual(waited, 15, "waited shows the real wait")
        shot(app, "08-late-answered")
        XCTAssertEqual(inputs().count, 1)
    }

    func testAnotherRequestsReplyIsIgnored() {
        scenario(["interleave": true, "replyDelayMs": 4_000])
        let app = launch(run.voice)
        wait(app, "state-idle"); el(app, "ask-button").tap()
        let reply = wait(app, "ask-reply", 60)
        XCTAssertFalse(reply.label.contains("OTHER"), reply.label)
        XCTAssertTrue(reply.label.contains("Porter here"), reply.label)
        shot(app, "09-own-reply-only")
    }

    func testLostResponseNotSentTwice() {
        scenario(["lose": true, "replyDelayMs": 2_000])
        let app = launch(run.voice)
        wait(app, "state-idle"); el(app, "ask-button").tap()
        wait(app, "ask-reply", 60)
        XCTAssertEqual(inputs().count, 1, "the receipt showed it landed: no second POST")
        XCTAssertEqual((log()["receipts"] as? [Any])?.count, 1)
    }

    func testNoPorter() {
        scenario(["pointer": false])
        let app = launch(run.voice)
        XCTAssert(app.staticTexts["Porter isn't reachable"].waitForExistence(timeout: 15))
        shot(app, "10-no-porter-idle")
        el(app, "ask-button").tap()
        let error = wait(app, "ask-error", 30)
        XCTAssertTrue(error.label.hasPrefix("Porter isn't reachable"), error.label)
        shot(app, "11-no-porter")
        XCTAssertTrue(writes().isEmpty, "nothing written, no session created")
    }

    func testNoHost() {
        let app = launch(origin: run.dead)
        wait(app, "state-idle"); el(app, "ask-button").tap()
        let error = wait(app, "ask-error", 30)
        XCTAssertTrue(error.label.hasPrefix("Can't reach your host"), error.label)
        shot(app, "12-no-host")
    }

    func testHostWithoutWhisperUsesDictation() {
        scenario(["replyDelayMs": 2_000])
        let app = launch(run.nowhisper)
        wait(app, "state-idle"); el(app, "ask-button").tap()
        let note = wait(app, "ask-note", 40)
        wait(app, "state-dictation", 5)
        XCTAssertTrue(note.label.contains("can't transcribe"), note.label)
        shot(app, "13-dictation-fallback")
        XCTAssertTrue(inputs().isEmpty)
    }
}
