import Foundation

/// What the iPhone sends the Watch over WatchConnectivity. The Watch holds no gateway
/// credentials: it shows this snapshot and asks the iPhone to act. Every command carries a
/// fixed id so a duplicate delivery is the same attention command (command_id) or input (requestID).
public struct WatchSnapshot: Codable, Equatable, Sendable {
    public struct Option: Codable, Equatable, Sendable, Identifiable { public var id, label: String; public var recommended: Bool }
    public struct Decision: Codable, Equatable, Sendable, Identifiable {
        public var id: String          // host-qualified record key
        public var recordID, origin, title, context, kind, editspace, host: String
        public var options: [Option]
        public var updatedAt: Int64
    }
    public struct Working: Codable, Equatable, Sendable, Identifiable { public var id, title, activity, host: String }

    public var decisions: [Decision]
    public var working: [Working]
    public var blocked: Int
    public var costToday: Double
    public var link: String            // online · offline · unpaired
    public var updatedAt: Int64
    /// Press and talk: whether Porter is reachable through the home host, and whether that host transcribes.
    public var porter: PorterStatus?
    public init(decisions: [Decision] = [], working: [Working] = [], blocked: Int = 0, costToday: Double = 0, link: String = "unpaired", updatedAt: Int64 = 0) {
        self.decisions = decisions; self.working = working; self.blocked = blocked; self.costToday = costToday; self.link = link; self.updatedAt = updatedAt
    }

    /// Built from the iPhone's fleet view: decisions first (blockers, then newest), at most 20; context trimmed for the wrist.
    public static func make(open: [AttentionRecord], agents: [Agent], hostLabel: (String) -> String, costToday: Double, link: String, now: Int64) -> WatchSnapshot {
        let decisions = open.sorted { ($0.blocker ? 0 : 1, -$0.updatedAt) < ($1.blocker ? 0 : 1, -$1.updatedAt) }.prefix(20).map { r in
            Decision(id: r.key, recordID: r.id, origin: r.origin, title: r.title, context: String(r.context.prefix(400)), kind: r.kind, editspace: r.editspace, host: hostLabel(r.origin),
                     options: r.options.filter { $0.inputKind == nil || $0.inputRequired == false }.map { Option(id: $0.id, label: $0.label, recommended: $0.id == r.recommendation) }, updatedAt: r.updatedAt)
        }
        let working = agents.filter(\.busy).prefix(12).map { Working(id: $0.key, title: $0.title, activity: $0.activity, host: hostLabel($0.origin)) }
        return WatchSnapshot(decisions: Array(decisions), working: Array(working), blocked: open.filter(\.blocker).count, costToday: costToday, link: link, updatedAt: now)
    }
}

public struct PorterStatus: Codable, Equatable, Sendable {
    public var reachable: Bool
    public var canTranscribe: Bool
    public var host: String
    public var note: String
    public init(reachable: Bool, canTranscribe: Bool, host: String, note: String = "") { self.reachable = reachable; self.canTranscribe = canTranscribe; self.host = host; self.note = note }
}

/// Porter's finished reply to one request, iPhone → watch. `commandID` is the watch's ask id.
public struct WatchReply: Codable, Equatable, Sendable {
    public var commandID, text: String
    public var waitedMs: Int64
    public var failure: String?        // PorterFailure.code when the iPhone gave up
    public init(commandID: String, text: String, waitedMs: Int64, failure: String? = nil) { self.commandID = commandID; self.text = text; self.waitedMs = waitedMs; self.failure = failure }
    public var waitedSeconds: Int { Int((Double(waitedMs) / 1000).rounded()) }
}

public struct WatchCommand: Codable, Equatable, Sendable, Identifiable {
    /// askDesk queues `text` into Porter's session (the Front Desk pointer); transcribe carries a clip
    /// in the message's `audio` key (or as a transferred file) and answers with the transcript only.
    public enum Kind: String, Codable, Sendable { case answer, snooze, askDesk, transcribe }
    public var id: String              // command_id / requestID, fixed on the Watch
    public var kind: Kind
    public var recordKey: String?
    public var choice: String?
    public var text: String?
    public init(id: String = UUID().uuidString, kind: Kind, recordKey: String? = nil, choice: String? = nil, text: String? = nil) { self.id = id; self.kind = kind; self.recordKey = recordKey; self.choice = choice; self.text = text }
}

public struct WatchReceipt: Codable, Equatable, Sendable {
    public var commandID: String
    public var ok: Bool
    public var message: String
    public var code: String?           // PorterFailure.code
    public var text: String?           // transcript, for transcribe
    public init(commandID: String, ok: Bool, message: String, code: String? = nil, text: String? = nil) { self.commandID = commandID; self.ok = ok; self.message = message; self.code = code; self.text = text }
}

public enum WatchWire {
    public static let snapshotKey = "snapshot", commandKey = "command", receiptKey = "receipt", replyKey = "reply", audioKey = "audio"
    public static func encode<T: Encodable>(_ value: T) -> Data { (try? JSONEncoder().encode(value)) ?? Data() }
    public static func decode<T: Decodable>(_ type: T.Type, _ data: Any?) -> T? { (data as? Data).flatMap { try? JSONDecoder().decode(T.self, from: $0) } }
}
