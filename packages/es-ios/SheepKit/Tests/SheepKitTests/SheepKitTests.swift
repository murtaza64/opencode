import XCTest
@testable import SheepKit

final class AgentsTests: XCTestCase {
    func testMiniStateResolvesEveryLaneToItsOwner() throws {
        let url = try XCTUnwrap(Bundle.module.url(forResource: "mini-state-full", withExtension: "json", subdirectory: "Resources"))
        let state = StateResponse(try JSON.parse(Data(contentsOf: url)))
        let agents = Agents.derive("opencode", state, origin: "http://100.64.0.3:47120")
        let relay = try XCTUnwrap(agents.first { $0.lane == "orchestrator" })
        XCTAssertEqual(relay.title, "Relay (Mini receiving orchestrator)")
        XCTAssertEqual(relay.session?.id, "ses_7efac8ae359f5cc8eed9a52ed73b2344")
        XCTAssertFalse(agents.contains { $0.status == "starting" }, "no lane with a recorded owner is starting")
        XCTAssertEqual(Set(agents.map(\.key)).count, agents.count, "keys are unique")
        XCTAssertEqual(Agents.search(agents, "ses_7efac").map(\.lane), ["orchestrator"])
        XCTAssertEqual(Agents.search(agents, "7efac").map(\.lane), ["orchestrator"])
    }

    func testAnchorsNormaliseSymlinkSpellingsAndPrefixedIDs() {
        XCTAssertEqual(Anchors.sessionID("opencode:ses_abc"), "ses_abc")
        XCTAssertNil(Anchors.sessionID("wingman:job-1"))
        let lane = LaneRecord(lane: "x", dir: "/Users/m/editspaces/opencode/lanes/x")
        XCTAssertTrue(Anchors.inLane(lane, DashSession(id: "ses_1", directory: "/Users/m/opencode/.editspace/lanes/x/repos/o/r")))
        XCTAssertEqual(Anchors.status(LaneRecord(lane: "p", status: "parked"), own: DashSession(id: "s"), anchored: []), "parked")
        XCTAssertEqual(Anchors.status(LaneRecord(lane: "n"), own: nil, anchored: []), "starting")
        XCTAssertEqual(Anchors.status(LaneRecord(lane: "n", owner: "ses_gone"), own: nil, anchored: []), "unknown")
    }

    func testOrderedPutsActiveFirstThenRecent() {
        func a(_ k: String, _ busy: Bool, _ at: Int64) -> Agent { Agent(key: k, editspace: "e", lane: k, title: k, description: "", status: busy ? "busy" : "idle", activity: "", issue: "", owner: "", origin: "", activityAt: at, session: nil, sessions: []) }
        XCTAssertEqual(Agents.ordered([a("old", false, 1), a("new", false, 9), a("live", true, 0)]).map(\.key), ["live", "new", "old"])
    }
}

final class JSONTests: XCTestCase {
    func testLenientDecodingNeverFailsARecord() throws {
        let j = try JSON.parse(Data(#"{"records":[{"id":"a","revision":"3","options":[{"id":"o"}],"answer":null,"extra":{"x":[1]}},{"no_id":true}],"projects":[{"editspace":"opencode"}]}"#.utf8))
        let list = AttentionList(j)
        XCTAssertEqual(list.records.count, 1)
        XCTAssertEqual(list.records[0].revision, 3)
        XCTAssertEqual(list.records[0].options[0].label, "o")
        XCTAssertEqual(list.projects.first?.editspace, "opencode")
    }
}

final class ReportsTests: XCTestCase {
    let mini = "https://mini.example:8443", laptop = "http://100.64.0.2:47120"

    func testSameIDOnTwoHostsIsTwoReportsAndUnseenLeads() {
        let merged = Reports.merge([mini: [Surface(id: "board", updatedAt: 1), Surface(id: "deck", purpose: "deliverable", updatedAt: 0, seen: false)], laptop: [Surface(id: "board", updatedAt: 2)]])
        XCTAssertEqual(merged.map(\.id), ["deck", "board", "board"])
        XCTAssertNotEqual(merged[1].key, merged[2].key)
    }

    func testKeysRoundTripLikeAndroid() {
        let key = Reports.key(origin: laptop, id: "diff-streams-explainer")
        XCTAssertEqual(key, "http://100.64.0.2:47120|diff-streams-explainer")
        XCTAssertEqual(Reports.parse(key, primary: mini).id, "diff-streams-explainer")
        XCTAssertEqual(Reports.parse("relay-board", primary: mini).origin, "https://mini.example:8443")
    }

    func testNavigationStaysInsideThePrefix() throws {
        let scope = try XCTUnwrap(Reports.scope(origin: mini, src: "/__surface/q4-deck/0123456789abcdef0123456789abcdef/"))
        XCTAssertNil(Reports.scope(origin: mini, src: "/oc/session"))
        let inside = try XCTUnwrap(URL(string: "https://mini.example:8443/__surface/q4-deck/0123456789abcdef0123456789abcdef/slides/2.html"))
        XCTAssertEqual(Reports.navigation(scope: scope, to: inside), .allow)
        XCTAssertEqual(Reports.navigation(scope: scope, to: URL(string: "https://mini.example:8443/oc/session")!), .block)
        XCTAssertEqual(Reports.navigation(scope: scope, to: URL(string: "http://mini.example/__surface/q4-deck/0123456789abcdef0123456789abcdef/")!), .block)
        XCTAssertEqual(Reports.navigation(scope: scope, to: URL(string: "https://github.com/o/r")!), .external(URL(string: "https://github.com/o/r")!))
        XCTAssertEqual(Reports.navigation(scope: scope, to: URL(string: "javascript:alert(1)")!), .block)
        XCTAssertTrue(Reports.isPDF(scope: scope, url: inside.deletingLastPathComponent().appendingPathComponent("r.pdf"), mime: nil))
        XCTAssertFalse(Reports.isPDF(scope: scope, url: URL(string: "https://evil.example/r.pdf")!, mime: "application/pdf"))
    }

    func testFailuresSayWhatHappened() {
        XCTAssertTrue(Reports.failure(GatewayError.http(404, ""), host: "Laptop").contains("withdrawn"))
        XCTAssertTrue(Reports.failure(GatewayError.http(403, ""), host: "Laptop").contains("not signed in"))
        XCTAssertTrue(Reports.failure(GatewayError.network("refused"), host: "Laptop").contains("not reachable"))
    }
}

final class PRTests: XCTestCase {
    func pr(_ n: Int, state: String = "open", ci: String = "passing", updated: String = "2026-12-30T10:00:00Z") -> PullRequest { PullRequest(number: n, title: "PR \(n)", url: "https://github.com/o/r/pull/\(n)", repo: "o/r", updatedAt: updated, state: state, ci: ci) }

    func testOneRowPerURLOpenAndFailingFirst() {
        let a = StateResponse(threads: [DashThread(title: "Relay", prs: [pr(1, updated: "2026-12-31T10:00:00Z")])], unattachedPRs: [pr(2, state: "merged")], prsAt: 1)
        let b = StateResponse(unattachedPRs: [pr(1), pr(3, ci: "failing", updated: "2026-12-01T10:00:00Z")], prsAt: 1)
        let rows = PullRequests.rows(["http://a:1": ["opencode": a], "http://b:1": ["opencode": b]])
        XCTAssertEqual(rows.map(\.pr.number), [3, 1, 2])
        XCTAssertEqual(rows[0].status, "checks failing")
        XCTAssertEqual(rows[2].status, "merged")
    }

    func testEmptySaysWhy() {
        XCTAssertEqual(PullRequests.unavailable([:]), "No host has answered yet.")
        XCTAssertEqual(PullRequests.unavailable(["o": ["e": StateResponse()]]), "The dashboard has not collected PRs yet.")
        XCTAssertNil(PullRequests.unavailable(["o": ["e": StateResponse(prsAt: 1)]]))
    }
}

final class PinSyncTests: XCTestCase {
    func testRefsMatchTheStoreContract() {
        XCTAssertEqual(PinSync.ref(Pin(editspace: "opencode", lane: "orchestrator")), "lane:opencode/orchestrator")
        XCTAssertEqual(PinSync.ref(Pin(editspace: "opencode", sessionID: "ses_1")), "session:ses_1")
        XCTAssertNil(PinSync.ref(Pin(editspace: "has space", lane: "x")))
        XCTAssertEqual(PinSync.pin("session:ses_1") { _ in "dotfiles" }, Pin(editspace: "dotfiles", sessionID: "ses_1"))
    }

    func testIncrementalTombstonesAndResets() {
        let first = PinSync.apply(PinSync.Host(), PinSync.Listing(rev: 2, pins: [.init(ref: "lane:a/b", pinnedAt: 1, order: nil), .init(ref: "session:s1", pinnedAt: 2, order: nil)]), since: nil)
        let delta = PinSync.apply(first, PinSync.Listing(rev: 3, pins: [.init(ref: "session:s2", pinnedAt: 3, order: nil)], tombstones: ["lane:a/b"]), since: 2)
        XCTAssertEqual(Set(delta.pins.keys), ["session:s1", "session:s2"])
        let reset = PinSync.apply(delta, PinSync.Listing(rev: 9, reset: true, pins: [.init(ref: "lane:c/d", pinnedAt: 4, order: nil)]), since: 3)
        XCTAssertEqual(Array(reset.pins.keys), ["lane:c/d"])
    }

    func testOrderAndImport() {
        XCTAssertEqual(PinSync.ordered([.init(ref: "c", pinnedAt: 1, order: nil), .init(ref: "b", pinnedAt: 5, order: 2), .init(ref: "a", pinnedAt: 9, order: 1)]).map(\.ref), ["a", "b", "c"])
        let host = PinSync.Host(supported: true, pins: ["lane:o/r": .init(ref: "lane:o/r", pinnedAt: 0, order: nil)])
        XCTAssertEqual(PinSync.importPlan(local: [Pin(editspace: "o", lane: "r"), Pin(editspace: "o", sessionID: "ses_1")], host: host), ["session:ses_1"])
        XCTAssertEqual(PinSync.importPlan(local: [Pin(editspace: "o", sessionID: "ses_1")], host: PinSync.Host()), [])
    }
}

final class GatewayTests: XCTestCase {
    func testWritesCarryOriginAndCSRFAndCookiesArePerOrigin() throws {
        let creds = MemoryCredentials()
        creds.setCookies("http://127.0.0.1:47120", ["es_remote": "a"])
        creds.setCookies("http://127.0.0.1:47121", ["es_remote": "b"])
        let gw = Gateway(origin: "http://127.0.0.1:47120/", credentials: creds)
        let write = try gw.makeRequest("POST", "/es/api/pins/lane:opencode/relay")
        XCTAssertEqual(write.value(forHTTPHeaderField: "Origin"), "http://127.0.0.1:47120")
        XCTAssertEqual(write.value(forHTTPHeaderField: "X-Attention-CSRF"), "1")
        XCTAssertEqual(write.value(forHTTPHeaderField: "Cookie"), "es_remote=a")
        XCTAssertEqual(write.url?.path, "/es/api/pins/lane:opencode/relay")
        let read = try gw.makeRequest("GET", "/es/api/state", query: ["es": "opencode"])
        XCTAssertNil(read.value(forHTTPHeaderField: "Origin"))
        XCTAssertEqual(read.url?.query, "es=opencode")
        XCTAssertNil(try gw.makeRequest("POST", "/oc/session").value(forHTTPHeaderField: "X-Attention-CSRF"))
        XCTAssertEqual(Gateway(origin: "http://127.0.0.1:47121", credentials: creds).paired, true)
        XCTAssertEqual(creds.origins(), ["http://127.0.0.1:47120", "http://127.0.0.1:47121"])
    }

    func testAccessTokenOnlyForItsOrigin() throws {
        let creds = MemoryCredentials()
        creds.setToken("https://mini.example:8443", AccessToken(clientID: "id", secret: "s"))
        XCTAssertEqual(try Gateway(origin: "https://mini.example:8443", credentials: creds).makeRequest("GET", "/").value(forHTTPHeaderField: "CF-Access-Client-Id"), "id")
        XCTAssertNil(try Gateway(origin: "https://mini.example", credentials: creds).makeRequest("GET", "/").value(forHTTPHeaderField: "CF-Access-Client-Id"))
    }

    func testOriginNormalisation() {
        XCTAssertEqual(Origin.normalize("HTTPS://Mini.Example/"), "https://mini.example:443")
        XCTAssertEqual(Origin.normalize("http://127.0.0.1:47120"), "http://127.0.0.1:47120")
    }

    func testNewSessionTitles() {
        XCTAssertTrue(NewSession.id().hasPrefix("ses_phone_"))
        XCTAssertEqual(NewSession.title("\n Fix the flaky pin test\nmore"), "Fix the flaky pin test")
        XCTAssertTrue(NewSession.title(String(repeating: "word ", count: 30)).hasSuffix("…"))
    }
}

final class WatchLinkTests: XCTestCase {
    func testSnapshotLeadsWithBlockersAndRoundTrips() throws {
        var blocker = AttentionRecord(id: "b", kind: "blocker", title: "Push refused", updatedAt: 1, origin: "http://m:1")
        blocker.options = [AttentionOption(id: "retry", label: "Retry"), AttentionOption(id: "why", label: "Explain", inputKind: "text", inputRequired: true)]
        blocker.recommendation = "retry"
        let decision = AttentionRecord(id: "d", title: "Keep the cap?", context: String(repeating: "x", count: 900), updatedAt: 5, origin: "http://l:1")
        let snap = WatchSnapshot.make(open: [decision, blocker], agents: [], hostLabel: { $0 == "http://m:1" ? "Mini" : "Laptop" }, costToday: 6.2, link: "online", now: 9)
        XCTAssertEqual(snap.decisions.map(\.recordID), ["b", "d"])
        XCTAssertEqual(snap.decisions[0].options.map(\.id), ["retry"], "options needing typed input stay on the phone")
        XCTAssertTrue(snap.decisions[0].options[0].recommended)
        XCTAssertEqual(snap.decisions[1].context.count, 400)
        XCTAssertEqual(snap.blocked, 1)
        XCTAssertEqual(WatchWire.decode(WatchSnapshot.self, WatchWire.encode(snap)), snap)
        let cmd = WatchCommand(kind: .answer, recordKey: snap.decisions[0].id, choice: "retry")
        XCTAssertEqual(WatchWire.decode(WatchCommand.self, WatchWire.encode(cmd)), cmd)
    }
}
