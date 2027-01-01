import XCTest

/// Drives the iPhone app against the Android Desk fixture behind real es gateways (test/serve.mjs)
/// and checks every write the app makes. Run via test/journey.sh; ES_IOS_RUN names the folder
/// holding endpoints.json and writes.json.
final class JourneyTests: XCTestCase {
    struct Endpoints: Decodable { let origin, code, miniOrigin, miniCode: String }
    var run: URL { URL(fileURLWithPath: ProcessInfo.processInfo.environment["ES_IOS_RUN"] ?? "/tmp/sheep-run") }
    var endpoints: Endpoints { try! JSONDecoder().decode(Endpoints.self, from: Data(contentsOf: run.appendingPathComponent("endpoints.json"))) }
    func writes() -> [[String: Any]] { ((try? JSONSerialization.jsonObject(with: Data(contentsOf: run.appendingPathComponent("writes.json")))) as? [[String: Any]]) ?? [] }
    func waitWrite(_ label: String, timeout: TimeInterval = 20, _ match: ([String: Any]) -> Bool) -> [String: Any] {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline { if let w = writes().first(where: match) { return w }; usleep(300_000) }
        XCTFail("no write: \(label); saw \(writes().map { "\($0["method"] ?? "") \($0["path"] ?? "")" })"); return [:]
    }
    func shot(_ app: XCUIApplication, _ name: String) {
        let a = XCTAttachment(screenshot: app.screenshot()); a.name = name; a.lifetime = .keepAlways; add(a)
        try? app.screenshot().pngRepresentation.write(to: run.appendingPathComponent("\(name).png"))
    }
    func path(_ w: [String: Any]) -> String { w["path"] as? String ?? "" }
    func body(_ w: [String: Any]) -> [String: Any] { w["body"] as? [String: Any] ?? [:] }

    func testJourney() throws {
        continueAfterFailure = false
        let e = endpoints
        let app = XCUIApplication()
        app.launchArguments = ["-sheep.reset", "YES", "-sheep.origin", e.origin, "-sheep.code", e.code]
        app.launch()

        // 1. Work: paired from launch arguments; pulse, working agents and reports render.
        XCTAssert(app.descendants(matching: .any)["work"].waitForExistence(timeout: 30), "work tab")
        XCTAssert(app.staticTexts["Composer float and steer timing"].waitForExistence(timeout: 30), "working agent on Work")
        shot(app, "01-work")

        // 2. Decisions: the blocker leads; answer the composer decision with its recommended option.
        app.tabBars.buttons["Decisions"].tap()
        let record = app.descendants(matching: .any)["attention-aaaaaaaa-0000-4000-8000-000000000001"]
        XCTAssert(record.waitForExistence(timeout: 15), "decision row")
        XCTAssert(app.staticTexts["Delivery retry needs the lane owner stamp; owner is unverified"].exists, "blocker row")
        XCTAssertFalse(app.staticTexts["Keep the 18dvh sidebar cap on phones?"].exists, "snoozed stays out of Open")
        shot(app, "02-decisions")
        record.tap()
        let option = app.descendants(matching: .any)["option-boundary"]
        XCTAssert(option.waitForExistence(timeout: 10), "decision sheet options")
        shot(app, "03-decision")
        option.tap()
        app.descendants(matching: .any)["answer"].tap()
        let answer = waitWrite("answer command") { path($0).contains("aaaaaaaa-0000-4000-8000-000000000001") && (self.body($0)["choice_id"] as? String) == "boundary" }
        XCTAssertNotNil(body(answer)["command_id"], "answer carries a command id")
        XCTAssertEqual((answer["headers"] as? [String: Any])?["csrf"] as? String, "1", "attention write carries CSRF")

        // 3. PRs tab lists the fixture's pull requests, failing checks first.
        app.tabBars.buttons["PRs"].tap()
        XCTAssert(app.descendants(matching: .any)["pr-4101"].waitForExistence(timeout: 10), "PR #4101")
        shot(app, "04-prs")

        // 4. Agents → composer-float: transcript renders; a steer is admitted as durable input.
        app.tabBars.buttons["Agents"].tap()
        let agent = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Composer float and steer timing'")).firstMatch
        XCTAssert(agent.waitForExistence(timeout: 10), "agent row")
        agent.tap()
        XCTAssert(app.staticTexts.containing(NSPredicate(format: "label CONTAINS 'Composer is pinned'")).firstMatch.waitForExistence(timeout: 15), "transcript")
        shot(app, "05-agent")
        let steer = app.descendants(matching: .any)["steer-text"]
        steer.tap(); steer.typeText("Promote at tool boundaries please")
        app.descendants(matching: .any)["steer-send"].tap()
        let input = waitWrite("steer input") { self.path($0).contains("/input") && "\(self.body($0))".contains("Promote at tool boundaries please") }
        XCTAssertNotNil(body(input)["requestID"], "input carries a request id")
        shot(app, "06-steer")
        app.navigationBars.buttons.firstMatch.tap()

        // 5. Add the Mini as a second host through the connect screen; Work aggregates both.
        app.tabBars.buttons["Work"].tap()
        app.descendants(matching: .any)["link"].firstMatch.tap()
        app.descendants(matching: .any)["add-host"].tap()
        let other = app.buttons["Other address"]
        XCTAssert(other.waitForExistence(timeout: 10), "connect screen")
        other.tap()
        let origin = app.textFields["origin"]
        XCTAssert(origin.waitForExistence(timeout: 10), "manual address")
        origin.tap(); origin.typeText(e.miniOrigin)
        XCTAssertEqual(origin.value as? String, e.miniOrigin, "origin typed as given")
        let code = app.descendants(matching: .any)["code"].firstMatch
        code.tap(); code.typeText(e.miniCode)
        app.descendants(matching: .any)["pair"].tap()
        let miniAgent = app.staticTexts.containing(NSPredicate(format: "label CONTAINS '(Mini)'")).firstMatch
        if app.navigationBars.buttons.firstMatch.waitForExistence(timeout: 5), !app.tabBars.buttons["Work"].isHittable { app.navigationBars.buttons.firstMatch.tap() }
        app.tabBars.buttons["Agents"].tap()
        XCTAssert(miniAgent.waitForExistence(timeout: 30), "Mini agents aggregate after pairing")
        shot(app, "07-two-hosts")
        XCTAssertFalse(writes().contains { ($0["host"] as? String) == "mini" && path($0).contains("/attention/") }, "no attention writes on the Mini")
    }
}
