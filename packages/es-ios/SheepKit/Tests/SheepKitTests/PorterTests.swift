import XCTest
@testable import SheepKit

final class PorterRulesTests: XCTestCase {
    let ticket = PorterTicket(requestID: "watch-1", origin: "http://h", session: "ses_p", directory: "/d", text: "hi", sentAt: 0)
    func m(_ id: String, _ role: String, parent: String? = nil, finish: String? = nil, created: Int64, completed: Int64? = nil, text: String? = nil) -> Message {
        Message(info: MessageInfo(id: id, sessionID: "ses_p", role: role, created: created, completed: completed, parentID: parent, finish: finish),
                parts: text.map { [Part(type: "text", text: $0)] } ?? [])
    }

    func testOnlyThisRequestsReplyCounts() {
        let messages = [m("u1", "user", created: 1), m("other", "assistant", parent: "u0", finish: "stop", created: 2, completed: 3, text: "not yours")]
        XCTAssertNil(PorterRules.reply(ticket, messageID: "u1", messages: messages, idle: true))
        let done = messages + [m("a1", "assistant", parent: "u1", finish: "stop", created: 4, completed: 5, text: "yours")]
        XCTAssertEqual(PorterRules.reply(ticket, messageID: "u1", messages: done, idle: false), "yours")
    }
    func testToolStepIsNotTheEnd() {
        let step = [m("u1", "user", created: 1), m("a1", "assistant", parent: "u1", finish: "tool-calls", created: 2, completed: 3, text: "checking")]
        XCTAssertNil(PorterRules.reply(ticket, messageID: "u1", messages: step, idle: true))
        let running = step + [m("a2", "assistant", parent: "u1", created: 4, text: "partial")]
        XCTAssertNil(PorterRules.reply(ticket, messageID: "u1", messages: running, idle: false))
    }
    func testMissingFinishNeedsIdle() {
        let done = [m("a1", "assistant", parent: "u1", created: 2, completed: 3, text: "ok")]
        XCTAssertNil(PorterRules.reply(ticket, messageID: "u1", messages: done, idle: false))
        XCTAssertEqual(PorterRules.reply(ticket, messageID: "u1", messages: done, idle: true), "ok")
    }
    func testNoMessageIDNoReply() { XCTAssertNil(PorterRules.reply(ticket, messageID: nil, messages: [], idle: true)) }
    func testMessageIDFromReceipt() {
        XCTAssertEqual(PorterRules.messageID(ticket, receipts: [InputReceipt(requestID: "x", messageID: "m0"), InputReceipt(requestID: "watch-1", messageID: "m1")]), "m1")
    }
    func testDelivery() {
        XCTAssertEqual(PorterRules.delivery(watchReachable: true, iPhoneWasSuspended: false), .live)
        XCTAssertEqual(PorterRules.delivery(watchReachable: false, iPhoneWasSuspended: false), .queued)
        XCTAssertEqual(PorterRules.delivery(watchReachable: true, iPhoneWasSuspended: true), .queuedAndNotify)
        XCTAssertFalse(PorterRules.suspended(lastPoll: 0, now: 12_000, interval: 1_000))
        XCTAssertTrue(PorterRules.suspended(lastPoll: 0, now: 14_000, interval: 1_000))
    }
    func testPointer() {
        XCTAssertNil(PorterPointer(try! JSON.parse(Data(#"{"format":"front-desk-pointer/1","revision":0,"none":true}"#.utf8))))
        XCTAssertEqual(PorterPointer(try! JSON.parse(Data(#"{"revision":3,"session":"ses_p","directory":"/d","home":true}"#.utf8)))?.session, "ses_p")
    }
    func testWireCompatibility() throws {
        // A snapshot from the previous iPhone build (no porter field) still decodes.
        let old = #"{"decisions":[],"working":[],"blocked":0,"costToday":0,"link":"online","updatedAt":1}"#
        XCTAssertNil(try JSONDecoder().decode(WatchSnapshot.self, from: Data(old.utf8)).porter)
        let r = WatchReply(commandID: "c", text: "t", waitedMs: 1500)
        XCTAssertEqual(WatchWire.decode(WatchReply.self, WatchWire.encode(r)), r)
        XCTAssertEqual(r.waitedSeconds, 2)
    }
    func testWavHeader() {
        let h = VoiceClip.header(dataBytes: 32_000)
        XCTAssertEqual(h.count, 44)
        XCTAssertEqual(VoiceClip.durationMs(wav: h + Data(count: 32_000)), 1000)
    }
}

/// Runs the relay against the fixture Porter behind real gateways (test/porter-serve.mjs).
/// Skipped unless ES_PORTER_RUN names the folder holding porter.json.
final class PorterRelayTests: XCTestCase {
    struct Host: Decodable { let origin, code: String }
    struct Run: Decodable { let control: String; let voice, nowhisper, old: Host; let dead, clips: String }
    var run: Run!

    override func setUpWithError() throws {
        guard let dir = ProcessInfo.processInfo.environment["ES_PORTER_RUN"] else { throw XCTSkip("set ES_PORTER_RUN (test/porter-serve.mjs)") }
        run = try JSONDecoder().decode(Run.self, from: Data(contentsOf: URL(fileURLWithPath: dir).appendingPathComponent("porter.json")))
    }
    func scenario(_ s: [String: Any]) async throws {
        var r = URLRequest(url: URL(string: run.control)!); r.httpMethod = "POST"; r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.httpBody = try JSONSerialization.data(withJSONObject: s)
        _ = try await URLSession.shared.data(for: r)
    }
    func log() async throws -> JSON { try JSON.parse(try await URLSession.shared.data(from: URL(string: run.control)!).0) }
    func relay(_ host: Host) async throws -> PorterRelay {
        let g = Gateway(origin: host.origin, credentials: MemoryCredentials())
        let paired = try await g.pair(code: host.code)
        XCTAssertTrue(paired)
        return PorterRelay(api: Api(g))
    }
    func inputs(_ j: JSON) -> [JSON] { j["writes"].array.filter { ($0["path"].string ?? "").hasSuffix("/input") } }

    func testSpokenRequestGetsItsOwnReply() async throws {
        try await scenario([:])
        let r = try await relay(run.voice)
        let ok = await r.canTranscribe()
        XCTAssertTrue(ok)
        let wav = try VoiceClip.wav(from: URL(fileURLWithPath: run.clips + "/ask.m4a"))
        XCTAssertGreaterThan(VoiceClip.durationMs(wav: wav), 1000)
        let heard = try await r.transcribe(wav: wav)
        XCTAssertTrue(heard.lowercased().contains("nightly"), heard)
        let p = try await r.pointer()
        XCTAssertEqual(p.session, "ses_porter_fixture")
        let t = try await r.ask(heard, requestID: "watch-happy", pointer: p)
        let reply = try await r.follow(t, interval: .milliseconds(300), deadline: Time.nowMs() + 20_000)
        XCTAssertTrue(reply.text.contains(heard), reply.text)
        XCTAssertGreaterThanOrEqual(reply.waitedMs, 1_400)
        let j = try await log()
        XCTAssertEqual(inputs(j).count, 1)
        XCTAssertEqual(inputs(j).first?["body"]["delivery"].string, "queue")
        XCTAssertFalse(j["writes"].array.contains { $0["path"].string == "/session" }, "never creates a session")
    }
    func testLostResponseIsNotSentTwice() async throws {
        try await scenario(["lose": true])
        let r = try await relay(run.voice)
        let t = try await r.ask("Lost response check", requestID: "watch-lose", pointer: try await r.pointer())
        XCTAssertNotNil(t.messageID, "recovered from the receipts")
        _ = try await r.follow(t, interval: .milliseconds(300), deadline: Time.nowMs() + 20_000)
        let j = try await log()
        XCTAssertEqual(inputs(j).count, 1, "one POST: the receipt showed it had landed")
        XCTAssertEqual(j["receipts"].array.count, 1)
    }
    func testLateReplyArrives() async throws {
        try await scenario(["replyDelayMs": 12_000])
        let r = try await relay(run.voice)
        let t = try await r.ask("Late reply check", requestID: "watch-late", pointer: try await r.pointer())
        let reply = try await r.follow(t, interval: .seconds(1), deadline: Time.nowMs() + 40_000)
        XCTAssertGreaterThanOrEqual(reply.waitedMs, 11_500)
    }
    func testGivesUpAtTheDeadline() async throws {
        try await scenario(["replyDelayMs": 60_000])
        let r = try await relay(run.voice)
        let t = try await r.ask("Never answered in time", requestID: "watch-giveup", pointer: try await r.pointer())
        do { _ = try await r.follow(t, interval: .milliseconds(300), deadline: Time.nowMs() + 2_000); XCTFail("expected gaveUp") }
        catch let f as PorterFailure { XCTAssertEqual(f, .gaveUp) }
    }
    func testAnotherRequestsReplyIsIgnored() async throws {
        try await scenario(["interleave": true, "replyDelayMs": 3_000])
        let r = try await relay(run.voice)
        let t = try await r.ask("Interleave check", requestID: "watch-interleave", pointer: try await r.pointer())
        let reply = try await r.follow(t, interval: .milliseconds(200), deadline: Time.nowMs() + 20_000)
        XCTAssertFalse(reply.text.contains("OTHER"), reply.text)
        XCTAssertTrue(reply.text.contains("Interleave check"))
    }
    func testNoPointerMeansNoPorterAndNoSession() async throws {
        try await scenario(["pointer": false])
        let r = try await relay(run.voice)
        do { _ = try await r.pointer(); XCTFail("expected noPorter") } catch let f as PorterFailure { XCTAssertEqual(f.code, "no-porter") }
        let j = try await log()
        XCTAssertTrue(j["writes"].array.isEmpty, "nothing written, no session created")
    }
    func testNoHost() async throws {
        let r = PorterRelay(api: Api(Gateway(origin: run.dead, credentials: MemoryCredentials())))
        do { _ = try await r.pointer(); XCTFail("expected noHost") } catch let f as PorterFailure { XCTAssertEqual(f.code, "no-host") }
    }
    func testHostWithoutWhisperFallsBack() async throws {
        try await scenario([:])
        let r = try await relay(run.nowhisper)
        let wav = try VoiceClip.wav(from: URL(fileURLWithPath: run.clips + "/ask.m4a"))
        do { _ = try await r.transcribe(wav: wav); XCTFail("expected unavailable") } catch let f as PorterFailure { XCTAssertEqual(f, .transcribeUnavailable) }
    }
    func testOldGatewayHasNeitherRoute() async throws {
        let r = try await relay(run.old)
        let can = await r.canTranscribe()
        XCTAssertFalse(can)
        do { _ = try await r.transcribe(wav: VoiceClip.header(dataBytes: 0)); XCTFail() } catch let f as PorterFailure { XCTAssertEqual(f, .transcribeUnavailable) }
        do { _ = try await r.pointer(); XCTFail() } catch let f as PorterFailure { XCTAssertEqual(f.code, "no-porter") }
    }
}
