import Foundation

public enum Origin {
    /// scheme://host:port, lowercased, explicit default port: two spellings of one host compare equal.
    public static func normalize(_ origin: String) -> String {
        let trimmed = origin.trimmingCharacters(in: .whitespaces).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: trimmed), let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased() else { return trimmed.lowercased() }
        let port = url.port ?? (scheme == "https" ? 443 : 80)
        return "\(scheme)://\(host.contains(":") ? "[\(host)]" : host):\(port)"
    }
    /// Short human form: host without scheme or port.
    public static func tag(_ origin: String) -> String { URL(string: origin)?.host ?? origin }
}

/// Glyphs keyed by verified host id only (never labels). Unknown ids draw nothing.
public enum Hosts {
    public static func symbol(_ id: String?) -> String? {
        switch id?.lowercased() {
        case "laptop": return "laptopcomputer"
        case "mini": return "macmini"
        case "ygnium": return "desktopcomputer"
        case "excalibur": return "server.rack"
        case "wingman": return "cloud"
        default: return nil
        }
    }
    public static func label(_ id: String?) -> String? { symbol(id) == nil ? nil : id!.prefix(1).uppercased() + id!.dropFirst().lowercased() }
}

// ---- Agents: lanes joined to their owner session (Android Anchors/Agents, same rules) ----

public struct Agent: Equatable, Sendable, Identifiable {
    public var key, editspace, lane, title, description, status, activity, issue, owner, origin: String
    public var activityAt: Int64
    public var session: DashSession?
    public var sessions: [DashSession]
    public var id: String { key }
    public var busy: Bool { status == "busy" }
    public var laneLabel: String? { lane.isEmpty || lane.lowercased() == title.lowercased() ? nil : lane }
    public var pin: Pin { lane.isEmpty ? Pin(editspace: editspace, sessionID: session?.id) : Pin(editspace: editspace, lane: lane) }
}

public enum Anchors {
    public static func sessionID(_ value: String) -> String? {
        let v = value.trimmingCharacters(in: .whitespaces)
        if v.isEmpty || v.hasPrefix("wingman:") { return nil }
        let last = v.split(separator: ":").last.map(String.init) ?? v
        return last.hasPrefix("ses_") ? last : nil
    }
    public static func normalize(_ path: String) -> String {
        var p = path.trimmingCharacters(in: .whitespaces)
        while p.hasSuffix("/") { p.removeLast() }
        if let r = p.range(of: "/lanes/") { return String(p[r.lowerBound...]) }
        return p
    }
    public static func inLane(_ lane: LaneRecord, _ s: DashSession) -> Bool {
        let dir = normalize(lane.dir)
        guard !dir.isEmpty else { return false }
        let sd = normalize(s.directory)
        return sd == dir || sd.hasPrefix(dir + "/")
    }
    public static func pick(_ lane: LaneRecord, _ sessions: [DashSession]) -> DashSession? {
        for id in [sessionID(lane.activitySession), sessionID(lane.owner)].compactMap({ $0 }) {
            if let s = sessions.first(where: { $0.id == id }) { return s }
        }
        return sessions.filter { inLane(lane, $0) }.max { $0.updated < $1.updated }
    }
    public static func status(_ lane: LaneRecord, own: DashSession?, anchored: [DashSession]) -> String {
        if anchored.contains(where: { $0.live == "busy" }) || own?.live == "busy" { return "busy" }
        if lane.status == "parked" || lane.activity.hasPrefix("parked") { return "parked" }
        if own == nil && sessionID(lane.owner) == nil && sessionID(lane.activitySession) == nil && !lane.owner.hasPrefix("wingman:") { return "starting" }
        if own == nil { return "unknown" }
        return "idle"
    }
}

public enum Agents {
    public static func derive(_ es: String, _ state: StateResponse, origin: String = "", keyPrefix: String = "") -> [Agent] {
        let all = state.threads.flatMap(\.sessions) + state.sessions
        var claimed = Set<String>()
        var rows: [Agent] = []
        for thread in state.threads {
            for lane in thread.lanes {
                let head = Anchors.pick(lane, all)
                var seen = Set<String>()
                let anchored = ([head].compactMap { $0 } + all.filter { Anchors.inLane(lane, $0) }).filter { seen.insert($0.id).inserted }.sorted { $0.updated > $1.updated }
                anchored.forEach { claimed.insert($0.id) }
                let title: String = {
                    if thread.title.isEmpty { return head?.title.isEmpty == false ? head!.title : lane.lane }
                    let ht = head?.title ?? ""
                    let stale = !ht.isEmpty && ht != thread.title && anchored.contains { $0.id != head?.id && $0.title == thread.title }
                    return stale ? ht : thread.title
                }()
                let activity = !lane.activity.isEmpty ? lane.activity : (head.map { $0.title != thread.title ? $0.title : nil } ?? nil) ?? lane.lane
                rows.append(Agent(key: keyPrefix + "\(es)/\(lane.lane)", editspace: es, lane: lane.lane, title: title, description: thread.description, status: Anchors.status(lane, own: head, anchored: anchored), activity: activity, issue: lane.issue, owner: lane.owner, origin: origin, activityAt: Time.parseISO(lane.activityAt) ?? Int64(head?.updated ?? 0), session: head, sessions: anchored))
            }
        }
        for thread in state.threads where thread.lanes.isEmpty {
            for s in thread.sessions where !claimed.contains(s.id) {
                rows.append(Agent(key: keyPrefix + "\(es)#\(s.id)", editspace: es, lane: "", title: s.title.isEmpty ? (thread.title.isEmpty ? s.id : thread.title) : s.title, description: thread.description, status: s.live == "busy" ? "busy" : "idle", activity: thread.title != s.title ? thread.title : "", issue: "", owner: s.id, origin: origin, activityAt: Int64(s.updated), session: s, sessions: [s]))
            }
        }
        return rows
    }

    /// Active above idle, then most recent activity.
    public static func ordered(_ agents: [Agent]) -> [Agent] { agents.sorted { ($0.busy ? 0 : 1, -$0.activityAt, $0.key) < ($1.busy ? 0 : 1, -$1.activityAt, $1.key) } }

    public static func search(_ agents: [Agent], _ query: String) -> [Agent] {
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        guard !q.isEmpty else { return agents }
        let bare = q.hasPrefix("ses_") ? String(q.dropFirst(4)) : q
        return agents.filter { a in
            [a.title, a.lane, a.editspace, a.owner, a.activity].contains { $0.lowercased().contains(q) } ||
                a.sessions.contains { $0.id.lowercased().hasPrefix(q) || $0.id.lowercased().dropFirst(4).hasPrefix(bare) }
        }
    }
}

// ---- Fleet: per-host reach and today's cost ----

public enum Reach: String, Sendable { case ok = "reachable", network, auth, server, profile, unknown = "checking" }

public struct FleetHost: Equatable, Sendable, Identifiable {
    public var origin: String
    public var reach: Reach = .unknown
    public var verifiedID: String?
    public var lastSeen: Int64 = 0
    public var error: String?
    public var id: String { Origin.normalize(origin) }
    public var label: String { Hosts.label(verifiedID) ?? Origin.tag(origin) }
    public init(origin: String, reach: Reach = .unknown, verifiedID: String? = nil, lastSeen: Int64 = 0, error: String? = nil) { self.origin = origin; self.reach = reach; self.verifiedID = verifiedID; self.lastSeen = lastSeen; self.error = error }
}

public enum Fleet {
    public static func classify(_ error: Error) -> Reach {
        switch error as? GatewayError {
        case .accessRequired?: return .auth
        case .pairingRequired?: return .profile
        case .http(let code, _)? where (500...599).contains(code): return .server
        case .http(let code, _)? where code == 401 || code == 403: return .auth
        default: return .network
        }
    }
    /// Cost of sessions updated today (local day) across hosts; `partial` when a host did not answer.
    public static func costToday(_ sessions: [String: [DashSession]], hosts: [FleetHost], now: Date = Date(), calendar: Calendar = .current) -> (total: Double, partial: Bool) {
        let start = calendar.startOfDay(for: now).timeIntervalSince1970 * 1000
        let total = sessions.values.flatMap { $0 }.filter { $0.updated >= start }.reduce(0) { $0 + $1.cost }
        return (total, hosts.contains { $0.reach != .ok })
    }
}

// ---- Reports (#259 rules, shared with Android) ----

public enum Reports {
    public static func key(origin: String, id: String) -> String { "\(Origin.normalize(origin))|\(id)" }
    public static func parse(_ key: String, primary: String) -> (origin: String, id: String) {
        guard let cut = key.lastIndex(of: "|"), cut != key.startIndex else { return (Origin.normalize(primary), key) }
        return (String(key[..<cut]), String(key[key.index(after: cut)...]))
    }
    public static func merge(_ byOrigin: [String: [Surface]]) -> [Surface] {
        var seen = Set<String>()
        return byOrigin.flatMap { origin, list in list.map { var s = $0; s.origin = origin; return s } }
            .filter { seen.insert($0.key).inserted }
            .sorted { ($0.unseen ? 0 : 1, -$0.updatedAt, $0.key) < ($1.unseen ? 0 : 1, -$1.updatedAt, $1.key) }
    }
    public static func failure(_ error: Error, host: String) -> String {
        switch error as? GatewayError {
        case .accessRequired?, .pairingRequired?: return "This phone is not signed in to \(host). Pair it again from Hosts."
        case .http(let code, _)? where code == 401 || code == 403: return "This phone is not signed in to \(host). Pair it again from Hosts."
        case .http(let code, _)? where code == 404 || code == 410: return "This report was withdrawn: its host no longer publishes it."
        case .http(let code, _)?: return "\(host) could not open the report (HTTP \(code))."
        default: return "\(host) is not reachable right now. The report opens once it answers."
        }
    }
    private static let prefix = try! NSRegularExpression(pattern: "^/__surface/([a-z0-9][a-z0-9-]{0,39})/([0-9a-f]{32})/$")
    /// The surface's own capability prefix, or nil when the gateway returned anything else.
    public static func scope(origin: String, src: String) -> URL? {
        guard prefix.firstMatch(in: src, range: NSRange(src.startIndex..., in: src)) != nil, let base = URL(string: origin) else { return nil }
        return URL(string: src, relativeTo: base)?.absoluteURL
    }
    public enum Navigation: Equatable { case allow, external(URL), block }
    /// In-place navigation only inside the report's prefix on its own origin; other http(s) may open
    /// outside after confirmation; the gateway host on another scheme/port and every other scheme is blocked.
    public static func navigation(scope: URL, to url: URL) -> Navigation {
        guard let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased() else { return .block }
        let same = scheme == scope.scheme?.lowercased() && host == scope.host?.lowercased() && (url.port ?? defaultPort(scheme)) == (scope.port ?? defaultPort(scope.scheme ?? ""))
        if same { return url.path.hasPrefix(scope.path) || url.path + "/" == scope.path ? .allow : .block }
        if host == scope.host?.lowercased() { return .block }
        return scheme == "https" || scheme == "http" ? .external(url) : .block
    }
    public static func isPDF(scope: URL, url: URL, mime: String?) -> Bool {
        guard navigation(scope: scope, to: url) == .allow else { return false }
        let type = mime?.split(separator: ";").first?.trimmingCharacters(in: .whitespaces).lowercased()
        return type == "application/pdf" || ((type == nil || type == "" || type == "application/octet-stream") && url.path.lowercased().hasSuffix(".pdf"))
    }
    private static func defaultPort(_ scheme: String) -> Int { scheme == "https" ? 443 : 80 }
}

// ---- PRs (#260 rules, shared with Android) ----

public struct PRRow: Equatable, Sendable, Identifiable {
    public var pr: PullRequest
    public var origin, editspace: String
    public var thread: String?
    public var id: String { pr.url.isEmpty ? "\(origin)|\(pr.repo)#\(pr.number)" : pr.url }
    public var open: Bool { pr.state.isEmpty || pr.state == "open" }
    public var status: String {
        if pr.state == "merged" { return "merged" }
        if pr.state == "closed" { return "closed" }
        if pr.isDraft { return "draft" }
        if pr.ci == "failing" { return "checks failing" }
        if pr.reviewDecision == "CHANGES_REQUESTED" { return "changes requested" }
        if pr.reviewDecision == "APPROVED" && pr.mergeStateStatus == "CLEAN" { return "ready to merge" }
        if pr.reviewDecision == "APPROVED" { return "approved" }
        if pr.ci == "pending" { return "checks running" }
        if !pr.reviewRequested.isEmpty { return "review requested" }
        return "open"
    }
    public var tone: String {
        switch status { case "checks failing", "changes requested": return "blocker"; case "ready to merge", "approved": return "needs"; case "merged", "closed": return "done"; default: return "busy" }
    }
}

public enum PullRequests {
    public static func rows(_ byOrigin: [String: [String: StateResponse]]) -> [PRRow] {
        var seen = Set<String>()
        let all = byOrigin.flatMap { origin, states in states.flatMap { es, st in
            st.threads.flatMap { t in t.prs.map { PRRow(pr: $0, origin: origin, editspace: es, thread: t.title.isEmpty ? nil : t.title) } } + st.unattachedPRs.map { PRRow(pr: $0, origin: origin, editspace: es, thread: nil) }
        } }
        return all.filter { seen.insert($0.id).inserted }.sorted {
            let a = ($0.open ? 0 : 1, $0.tone == "blocker" ? 0 : 1, -(Time.parseISO($0.pr.updatedAt) ?? 0), $0.id)
            let b = ($1.open ? 0 : 1, $1.tone == "blocker" ? 0 : 1, -(Time.parseISO($1.pr.updatedAt) ?? 0), $1.id)
            return a < b
        }
    }
    public static func unavailable(_ byOrigin: [String: [String: StateResponse]]) -> String? {
        let states = byOrigin.values.flatMap(\.values)
        if states.isEmpty { return "No host has answered yet." }
        if states.allSatisfy({ $0.prsError != nil }) { return "The dashboard could not read GitHub: \(states[0].prsError!.prefix(120))" }
        if states.allSatisfy({ $0.prsAt == nil }) { return "The dashboard has not collected PRs yet." }
        return nil
    }
}

// ---- New session ----

public enum NewSession {
    public static func id() -> String { "ses_phone_" + UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased().prefix(20) }
    public static func deskID() -> String { "ses_desk_" + UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased().prefix(20) }
    public static func title(_ text: String) -> String {
        let line = text.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }.first { !$0.isEmpty } ?? ""
        if line.isEmpty { return "New session (phone)" }
        if line.count <= 60 { return line }
        let head = String(line.prefix(60))
        let cut = head.range(of: " ", options: .backwards).map { String(head[..<$0.lowerBound]) } ?? head
        return (cut.isEmpty ? head : cut) + "…"
    }
}

// ---- Tool rows: one line per tool call ----

public enum ToolRows {
    /// "bash · git status · exit 0", "edit · Store.swift", "read · Models.kt"; running/failed is the caller's colour.
    public static func summary(_ part: Part) -> String {
        let tool = part.tool ?? "tool"
        let input = part.state?.input ?? .null
        let file = input["filePath"].string.map { ($0 as NSString).lastPathComponent }
        let detail: String? = {
            switch tool {
            case "bash": return input["command"].string.map { String($0.prefix(80)) }
            case "read", "edit", "write": return file
            case "grep", "glob": return input["pattern"].string
            case "task": return input["description"].string
            case "webfetch": return input["url"].string.flatMap { URL(string: $0) }.map { ($0.host ?? "") + $0.path }
            default: return part.state?.title
            }
        }()
        return [tool, detail].compactMap { $0 }.joined(separator: " · ")
    }
}
