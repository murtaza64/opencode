import Foundation

// Wire models of the paired es gateway: the dashboard (/es/api/*) and OpenCode Core (/oc/*).
// Each is built from lenient JSON (see JSON.swift); only what the apps render is read.

public struct LaneRecord: Equatable, Sendable {
    public var lane, owner, activity, activityAt, activitySession, issue, status, dir: String
    public var repos: [String]
    public init(lane: String = "", owner: String = "", activity: String = "", activityAt: String = "", activitySession: String = "", issue: String = "", status: String = "", dir: String = "", repos: [String] = []) {
        self.lane = lane; self.owner = owner; self.activity = activity; self.activityAt = activityAt; self.activitySession = activitySession; self.issue = issue; self.status = status; self.dir = dir; self.repos = repos
    }
    public init(_ j: JSON) {
        self.init(lane: j.str("lane"), owner: j.str("owner"), activity: j.str("activity"), activityAt: j.str("activity_at"), activitySession: j.str("activity_session"), issue: j.str("issue"), status: j.str("status"), dir: j.str("dir"), repos: j.list("repos") { $0.string })
    }
}

public struct DashSession: Equatable, Hashable, Sendable {
    public var id, title, live, directory: String
    public var updated, cost: Double
    public init(id: String, title: String = "", live: String = "idle", updated: Double = 0, cost: Double = 0, directory: String = "") {
        self.id = id; self.title = title; self.live = live; self.updated = updated; self.cost = cost; self.directory = directory
    }
    public init?(_ j: JSON) {
        guard let id = j["id"].string else { return nil }
        self.init(id: id, title: j.str("title"), live: j.str("live", "idle"), updated: j["updated"].double ?? 0, cost: j["cost"].double ?? 0, directory: j.str("directory"))
    }
}

public struct PullRequest: Equatable, Sendable {
    public var number: Int
    public var title, url, repo, updatedAt, state, ci, reviewDecision, mergeStateStatus, headRefName: String
    public var isDraft: Bool
    public var additions, deletions: Int?
    public var reviewRequested: [String]
    public init(number: Int = 0, title: String = "", url: String = "", repo: String = "", updatedAt: String = "", state: String = "", ci: String = "", reviewDecision: String = "", mergeStateStatus: String = "", headRefName: String = "", isDraft: Bool = false, additions: Int? = nil, deletions: Int? = nil, reviewRequested: [String] = []) {
        self.number = number; self.title = title; self.url = url; self.repo = repo; self.updatedAt = updatedAt; self.state = state; self.ci = ci; self.reviewDecision = reviewDecision; self.mergeStateStatus = mergeStateStatus; self.headRefName = headRefName; self.isDraft = isDraft; self.additions = additions; self.deletions = deletions; self.reviewRequested = reviewRequested
    }
    public init(_ j: JSON) {
        self.init(number: j["number"].int ?? 0, title: j.str("title"), url: j.str("url"), repo: j.str("repo"), updatedAt: j.str("updatedAt"), state: j.str("state"), ci: j.str("ci"), reviewDecision: j.str("reviewDecision"), mergeStateStatus: j.str("mergeStateStatus"), headRefName: j.str("headRefName"), isDraft: j["isDraft"].bool ?? false, additions: j["additions"].int, deletions: j["deletions"].int, reviewRequested: j.list("review_requested") { $0.string })
    }
}

public struct DashThread: Equatable, Sendable {
    public var kind, key, title, description: String
    public var lanes: [LaneRecord]
    public var sessions: [DashSession]
    public var prs: [PullRequest]
    public init(kind: String = "", key: String = "", title: String = "", description: String = "", lanes: [LaneRecord] = [], sessions: [DashSession] = [], prs: [PullRequest] = []) {
        self.kind = kind; self.key = key; self.title = title; self.description = description; self.lanes = lanes; self.sessions = sessions; self.prs = prs
    }
    public init(_ j: JSON) {
        self.init(kind: j.str("kind"), key: j.str("key"), title: j.str("title"), description: j.str("description"), lanes: j.list("lanes") { LaneRecord($0) }, sessions: j.list("sessions") { DashSession($0) }, prs: j.list("prs") { PullRequest($0) })
    }
}

public struct StateResponse: Equatable, Sendable {
    public var editspace, root: String
    public var threads: [DashThread]
    public var sessions: [DashSession]
    public var unattachedPRs: [PullRequest]
    public var prsAt: Double?
    public var prsError: String?
    public init(editspace: String = "", root: String = "", threads: [DashThread] = [], sessions: [DashSession] = [], unattachedPRs: [PullRequest] = [], prsAt: Double? = nil, prsError: String? = nil) {
        self.editspace = editspace; self.root = root; self.threads = threads; self.sessions = sessions; self.unattachedPRs = unattachedPRs; self.prsAt = prsAt; self.prsError = prsError
    }
    public init(_ j: JSON) {
        self.init(editspace: j.str("editspace"), root: j.str("root"), threads: j.list("threads") { DashThread($0) }, sessions: j.list("sessions") { DashSession($0) }, unattachedPRs: j.list("unattached_prs") { PullRequest($0) }, prsAt: j["prs_at"].double, prsError: j["prs_error"].string)
    }
    /// Every session this state knows, once.
    public var allSessions: [DashSession] {
        var seen = Set<String>(); return (threads.flatMap(\.sessions) + sessions).filter { seen.insert($0.id).inserted }
    }
}

public struct AttentionOption: Equatable, Sendable, Identifiable {
    public var id, label: String
    public var inputKind: String?
    public var inputRequired: Bool
    public var inputHint: String?
    public init(id: String, label: String = "", inputKind: String? = nil, inputRequired: Bool = false, inputHint: String? = nil) { self.id = id; self.label = label; self.inputKind = inputKind; self.inputRequired = inputRequired; self.inputHint = inputHint }
    public init?(_ j: JSON) {
        guard let id = j["id"].string else { return nil }
        let input = j["input"]
        self.init(id: id, label: j.str("label", id), inputKind: input.isNull ? nil : input.str("kind"), inputRequired: input["required"].bool ?? false, inputHint: input["hint"].string ?? input["label"].string)
    }
}

public struct AttentionRecord: Equatable, Sendable, Identifiable {
    public var id, kind, status, title, context, editspace, deliveryState: String
    public var lane, recommendation, decision, answerText, answerChoice, resolution: String?
    public var options: [AttentionOption]
    public var revision: Int
    public var snoozedUntil: Int64?
    public var createdAt, updatedAt: Int64
    /// The saved origin this record came from; set by the client, never sent.
    public var origin: String = ""

    public init(id: String, kind: String = "decision", status: String = "open", title: String = "", context: String = "", editspace: String = "", deliveryState: String = "not-requested", lane: String? = nil, recommendation: String? = nil, decision: String? = nil, answerText: String? = nil, answerChoice: String? = nil, resolution: String? = nil, options: [AttentionOption] = [], revision: Int = 0, snoozedUntil: Int64? = nil, createdAt: Int64 = 0, updatedAt: Int64 = 0, origin: String = "") {
        self.id = id; self.kind = kind; self.status = status; self.title = title; self.context = context; self.editspace = editspace; self.deliveryState = deliveryState; self.lane = lane; self.recommendation = recommendation; self.decision = decision; self.answerText = answerText; self.answerChoice = answerChoice; self.resolution = resolution; self.options = options; self.revision = revision; self.snoozedUntil = snoozedUntil; self.createdAt = createdAt; self.updatedAt = updatedAt; self.origin = origin
    }
    public init?(_ j: JSON) {
        guard let id = j["id"].string else { return nil }
        self.init(id: id, kind: j.str("kind", "decision"), status: j.str("status", "open"), title: j.str("title"), context: j.str("context"), editspace: j.str("editspace"), deliveryState: j.str("delivery_state", "not-requested"), lane: j["lane"].string, recommendation: j["recommendation"].string, decision: j["decision"].string, answerText: j["answer"]["text"].string, answerChoice: j["answer"]["choice_id"].string, resolution: j["resolution"].string, options: j.list("options") { AttentionOption($0) }, revision: j["revision"].int ?? 0, snoozedUntil: j["snoozed_until"].int64, createdAt: j["created_at"].int64 ?? 0, updatedAt: j["updated_at"].int64 ?? 0)
    }
    public var blocker: Bool { kind == "blocker" }
    /// The label of what was chosen, for closed records.
    public var outcome: String? { options.first { $0.id == (answerChoice ?? decision) }?.label ?? answerText.flatMap { $0.isEmpty ? nil : String($0.prefix(60)) } }
    /// Host-qualified identity: the same id on two hosts is two records.
    public var key: String { "\(Origin.normalize(origin))|\(id)" }
}

public struct AttentionProject: Equatable, Sendable {
    public var editspace: String
    public var available: Bool
    public init(editspace: String, available: Bool = true) { self.editspace = editspace; self.available = available }
    public init?(_ j: JSON) { guard let es = j["editspace"].string ?? j["name"].string else { return nil }; self.init(editspace: es, available: j["available"].bool ?? true) }
}

public struct AttentionList: Sendable {
    public var records: [AttentionRecord]
    public var projects: [AttentionProject]
    public init(_ j: JSON) { records = j.list("records") { AttentionRecord($0) }; projects = j.list("projects") { AttentionProject($0) } }
}

public struct SurfaceHealth: Equatable, Sendable {
    public var state: String
    public var detail: String?
    public init(state: String = "unknown", detail: String? = nil) { self.state = state; self.detail = detail }
}

public struct Surface: Equatable, Sendable, Identifiable {
    public var id, title, owner, editspace, purpose: String
    public var summary: String?
    public var revision: Int
    public var updatedAt: Int64
    public var health: SurfaceHealth
    public var seen: Bool?
    public var origin: String = ""
    public init(id: String, title: String = "", owner: String = "", editspace: String = "", purpose: String = "board", summary: String? = nil, revision: Int = 0, updatedAt: Int64 = 0, health: SurfaceHealth = SurfaceHealth(), seen: Bool? = nil, origin: String = "") {
        self.id = id; self.title = title; self.owner = owner; self.editspace = editspace; self.purpose = purpose; self.summary = summary; self.revision = revision; self.updatedAt = updatedAt; self.health = health; self.seen = seen; self.origin = origin
    }
    public init?(_ j: JSON) {
        guard let id = j["id"].string else { return nil }
        self.init(id: id, title: j.str("title", id), owner: j.str("owner"), editspace: j.str("editspace"), purpose: j.str("purpose", "board"), summary: j["summary"].string, revision: j["revision"].int ?? 0, updatedAt: j["updated_at"].int64 ?? 0, health: SurfaceHealth(state: j["health"].str("state", "unknown"), detail: j["health"]["detail"].string), seen: j["seen"].bool)
    }
    public var deliverable: Bool { purpose == "deliverable" }
    public var unseen: Bool { deliverable && seen == false }
    public var key: String { Reports.key(origin: origin, id: id) }
}

public struct HostInfo: Equatable, Sendable {
    public var id, label: String
    public var selfID: String?
    public init(id: String = "local", label: String = "Local", selfID: String? = nil) { self.id = id; self.label = label; self.selfID = selfID }
    public init(_ j: JSON) { self.init(id: j.str("id", "local"), label: j.str("label", "Local"), selfID: j["self"].string) }
    /// Verified machine id: the registry's `self`, or a non-"local" id. Labels never decide.
    public var verified: String? { if let s = selfID, !s.isEmpty { return s }; return id == "local" ? nil : id }
}

// ---- OpenCode Core ----

public struct ToolState: Equatable, Sendable {
    public var status: String
    public var title, output, error: String?
    public var input: JSON
    public init(status: String = "pending", title: String? = nil, output: String? = nil, error: String? = nil, input: JSON = .null) { self.status = status; self.title = title; self.output = output; self.error = error; self.input = input }
    public init(_ j: JSON) { self.init(status: j.str("status", "pending"), title: j["title"].string, output: j["output"].string, error: j["error"].string, input: j["input"]) }
}

public struct Part: Equatable, Sendable, Identifiable {
    public var id, type: String
    public var text, tool: String?
    public var state: ToolState?
    public var mime, url, filename: String?
    public init(id: String = UUID().uuidString, type: String, text: String? = nil, tool: String? = nil, state: ToolState? = nil, mime: String? = nil, url: String? = nil, filename: String? = nil) { self.id = id; self.type = type; self.text = text; self.tool = tool; self.state = state; self.mime = mime; self.url = url; self.filename = filename }
    public init(_ j: JSON) { self.init(id: j.str("id", UUID().uuidString), type: j.str("type"), text: j["text"].string, tool: j["tool"].string, state: j["state"].isNull ? nil : ToolState(j["state"]), mime: j["mime"].string, url: j["url"].string, filename: j["filename"].string) }
}

public struct MessageInfo: Equatable, Sendable {
    public var id, sessionID, role: String
    public var agent: String?
    public var created: Int64
    public var completed: Int64?
    public var source: JSON
    /// Assistant messages: the user message this one answers, and why the step ended ("stop", "tool-calls", …).
    public var parentID: String?
    public var finish: String?
    public init(id: String, sessionID: String = "", role: String = "", agent: String? = nil, created: Int64 = 0, completed: Int64? = nil, source: JSON = .null, parentID: String? = nil, finish: String? = nil) { self.id = id; self.sessionID = sessionID; self.role = role; self.agent = agent; self.created = created; self.completed = completed; self.source = source; self.parentID = parentID; self.finish = finish }
}

public struct Message: Equatable, Sendable, Identifiable {
    public var info: MessageInfo
    public var parts: [Part]
    public var id: String { info.id }
    public init(info: MessageInfo, parts: [Part] = []) { self.info = info; self.parts = parts }
    public init?(_ j: JSON) {
        let i = j["info"]
        guard let id = i["id"].string else { return nil }
        self.init(info: MessageInfo(id: id, sessionID: i.str("sessionID"), role: i.str("role"), agent: i["agent"].string, created: i["time"]["created"].int64 ?? 0, completed: i["time"]["completed"].int64, source: i["source"], parentID: i["parentID"].string, finish: i["finish"].string), parts: j.list("parts") { Part($0) })
    }
    /// Prose of the message: text parts joined, synthetic/empty dropped.
    public var text: String { parts.filter { $0.type == "text" }.compactMap(\.text).filter { !$0.isEmpty }.joined(separator: "\n\n") }
    /// A user message the human did not type (mail, handoff, system): it carries a source.
    public var fromHuman: Bool { info.role == "user" && info.source.isNull }
}

public struct InputReceipt: Equatable, Sendable {
    public var requestID, state, delivery, text: String
    public var messageID: String?
    public var timeCreated: Int64
    public init(requestID: String, state: String = "pending", delivery: String = "steer", text: String = "", messageID: String? = nil, timeCreated: Int64 = 0) { self.requestID = requestID; self.state = state; self.delivery = delivery; self.text = text; self.messageID = messageID; self.timeCreated = timeCreated }
    public init?(_ j: JSON) { guard let r = j["requestID"].string else { return nil }; self.init(requestID: r, state: j.str("state", "pending"), delivery: j.str("delivery", "steer"), text: j.str("text"), messageID: j["messageID"].string, timeCreated: j["timeCreated"].int64 ?? 0) }
    public var pending: Bool { state == "pending" || state == "promoted" }
}

public struct Todo: Equatable, Sendable {
    public var content, status: String
    public init(content: String, status: String = "pending") { self.content = content; self.status = status }
    public init(_ j: JSON) { self.init(content: j.str("content"), status: j.str("status", "pending")) }
}

public struct CurrentWork: Equatable, Sendable {
    public var elapsedSeconds: Int
    public var toolCalls: Int
    public var activeTools: [String]
    public var summary: String?
    public init(elapsedSeconds: Int = 0, toolCalls: Int = 0, activeTools: [String] = [], summary: String? = nil) { self.elapsedSeconds = elapsedSeconds; self.toolCalls = toolCalls; self.activeTools = activeTools; self.summary = summary }
    public init?(_ j: JSON) {
        if j["turn"].isNull && j["summary"].isNull { return nil }
        self.init(elapsedSeconds: j["turn"]["elapsed_seconds"].int ?? 0, toolCalls: j["turn"]["tool_calls"].int ?? 0, activeTools: j["turn"].list("active_tools") { $0.string }, summary: j["summary"]["text"].string)
    }
}

public struct QuestionRequest: Equatable, Sendable, Identifiable {
    public struct Item: Equatable, Sendable { public var question: String; public var header: String?; public var options: [String]; public var multiple: Bool }
    public var id, sessionID: String
    public var questions: [Item]
    public init?(_ j: JSON) {
        guard let id = j["id"].string else { return nil }
        self.id = id; sessionID = j.str("sessionID")
        questions = j["questions"].array.map { q in Item(question: q.str("question"), header: q["header"].string, options: q.list("options") { $0["label"].string }, multiple: q["multiple"].bool ?? false) }
    }
}

public struct PermissionRequest: Equatable, Sendable, Identifiable {
    public var id, sessionID, action: String
    public var resources: [String]
    public init?(_ j: JSON) { guard let id = j["id"].string else { return nil }; self.id = id; sessionID = j.str("sessionID"); action = j.str("action", j.str("permission")); resources = j.list("resources") { $0.string } + j.list("patterns") { $0.string } }
}
