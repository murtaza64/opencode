import Foundation

/// Typed calls over one gateway. Paths are exactly the ones es-desktop policy.ts allows.
public struct Api: Sendable {
    public let gateway: Gateway
    public init(_ gateway: Gateway) { self.gateway = gateway }
    public var origin: String { gateway.origin }

    // ---- dashboard reads ----
    public func editspaces() async throws -> [(name: String, root: String)] {
        try await gateway.get("/es/api/editspaces")["editspaces"].array.compactMap { e in e["name"].string.map { ($0, e.str("root")) } }
    }
    public func host() async throws -> HostInfo { HostInfo(try await gateway.get("/__es/host")) }
    public func state(_ es: String) async throws -> StateResponse { StateResponse(try await gateway.get("/es/api/state", ["es": es])) }
    public func attention(_ view: String = "open", limit: Int = 200) async throws -> AttentionList { AttentionList(try await gateway.get("/es/api/attention", ["view": view, "limit": String(limit)])) }
    public func surfaces() async throws -> [Surface] { try await gateway.get("/es/api/surfaces").list("surfaces") { Surface($0) } }
    public func surfaceAddress(_ id: String) async throws -> String { try await gateway.get("/__es/surface/\(id)").str("src") }
    public func currentWork(_ session: String, directory: String) async throws -> CurrentWork? { CurrentWork(try await gateway.get("/es/api/current-work", ["session_id": session, "directory": directory])) }

    // ---- attention writes: operator cookie (8 h), CSRF, native Origin ----
    public func bootstrapOperator() async throws { _ = try await gateway.call("POST", "/es/api/attention/session", json: [String: Any]()) }

    /// One command with a fixed command_id (a retry after a lost response is the same command).
    public func command(_ record: AttentionRecord, action: String, extra: [String: Any] = [:], commandID: String = UUID().uuidString) async throws -> AttentionRecord {
        var body: [String: Any] = ["command_id": commandID, "expected_revision": record.revision, "action": action]
        extra.forEach { body[$0.key] = $0.value }
        let (data, _) = try await gateway.call("POST", "/es/api/attention/\(record.id)/commands", query: ["es": record.editspace], json: body)
        guard var updated = AttentionRecord(try JSON.parse(data)["record"]) else { throw GatewayError.http(502, "no record in reply") }
        updated.origin = record.origin
        return updated
    }
    public func answer(_ r: AttentionRecord, text: String, choice: String?, commandID: String = UUID().uuidString) async throws -> AttentionRecord {
        var extra: [String: Any] = ["text": text]
        if let choice { extra["choice_id"] = choice }
        return try await command(r, action: "answer", extra: extra, commandID: commandID)
    }
    public func choose(_ r: AttentionRecord, choice: String) async throws -> AttentionRecord { try await command(r, action: "choose", extra: ["choice_id": choice]) }
    public func snooze(_ r: AttentionRecord, until: Int64) async throws -> AttentionRecord { try await command(r, action: "snooze", extra: ["snoozed_until": until]) }
    public func wake(_ r: AttentionRecord) async throws -> AttentionRecord { try await command(r, action: "wake") }
    public func resolve(_ r: AttentionRecord, reason: String) async throws -> AttentionRecord { try await command(r, action: "resolve", extra: ["reason": reason]) }

    // ---- Core ----
    public func messages(_ id: String, directory: String, limit: Int = 30, before: String? = nil) async throws -> (items: [Message], cursor: String?) {
        let (data, http) = try await gateway.call("GET", "/oc/session/\(id)/message", query: ["directory": directory, "limit": String(limit), "before": before])
        return (try JSON.parse(data).array.compactMap { Message($0) }, http.value(forHTTPHeaderField: "X-Next-Cursor"))
    }
    public func todos(_ id: String, directory: String) async throws -> [Todo] { try await gateway.get("/oc/session/\(id)/todo", ["directory": directory]).array.map { Todo($0) } }
    public func receipts(_ id: String, directory: String) async throws -> [InputReceipt] { try await gateway.get("/oc/session/\(id)/input", ["directory": directory, "limit": "50"])["items"].array.compactMap { InputReceipt($0) } }
    public func status(directory: String?) async throws -> [String: String] {
        (try await gateway.get("/oc/session/status", ["directory": directory]).object ?? [:]).mapValues { $0.str("type", "idle") }
    }
    /// Durable, idempotent input: the same requestID never admits twice.
    public func input(_ id: String, directory: String, text: String, delivery: String, requestID: String = UUID().uuidString) async throws -> InputReceipt {
        let (data, _) = try await gateway.call("POST", "/oc/session/\(id)/input", query: ["directory": directory], json: ["requestID": requestID, "delivery": delivery, "text": text])
        return InputReceipt(try JSON.parse(data)) ?? InputReceipt(requestID: requestID, text: text)
    }
    public func cancelInput(_ id: String, directory: String, requestID: String) async throws { _ = try await gateway.call("DELETE", "/oc/session/\(id)/input/\(requestID)", query: ["directory": directory]) }
    public func abort(_ id: String, directory: String) async throws { _ = try await gateway.call("POST", "/oc/session/\(id)/abort", query: ["directory": directory], json: [String: Any]()) }
    /// Client-chosen id: re-POSTing adopts the existing session (no duplicate on retry).
    public func createSession(directory: String, id: String, title: String, agent: String?) async throws {
        var body: [String: Any] = ["id": id, "title": title]
        if let agent { body["agent"] = agent }
        _ = try await gateway.call("POST", "/oc/session", query: ["directory": directory], json: body)
    }
    public func questions() async throws -> [QuestionRequest] { try await gateway.get("/oc/question").array.compactMap { QuestionRequest($0) } }
    public func permissions() async throws -> [PermissionRequest] { try await gateway.get("/oc/permission").array.compactMap { PermissionRequest($0) } }
    public func replyQuestion(_ id: String, answers: [[String]]) async throws { _ = try await gateway.call("POST", "/oc/question/\(id)/reply", json: ["answers": answers]) }
    public func replyPermission(_ id: String, reply: String) async throws { _ = try await gateway.call("POST", "/oc/permission/\(id)/reply", json: ["reply": reply]) }

    // ---- shared pins (#268) ----
    public func pins(since: Int64? = nil) async throws -> PinSync.Listing { PinSync.Listing(try await gateway.get("/es/api/pins", ["since": since.map(String.init)])) }
    public func pinWrite(_ kind: PinSync.Kind, ref: String, op: String, at: Int64, migrate: Bool = false, order: Double? = nil) async throws {
        var body: [String: Any] = ["op": op, "at": at]
        if migrate { body["migrate"] = true }
        if let order { body["order"] = order }
        switch kind {
        case .pin: _ = try await gateway.call("PUT", "/es/api/pins/\(ref)", json: body)
        case .unpin: _ = try await gateway.call("DELETE", "/es/api/pins/\(ref)", json: body)
        case .order: _ = try await gateway.call("PATCH", "/es/api/pins/\(ref)/order", json: body)
        }
    }
}
