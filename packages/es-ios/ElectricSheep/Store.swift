import UIKit
import Foundation
import Observation
import SheepKit
import UserNotifications

enum Link: String { case unpaired, connecting, online, offline, access }

/// One paired host as the phone last read it. An unreachable host keeps its last snapshot.
struct HostData {
    var origin: String
    var fleet: FleetHost
    var info: HostInfo?
    var editspaces: [(name: String, root: String)] = []
    var states: [String: StateResponse] = [:]
    var open: [AttentionRecord] = []
    var snoozed: [AttentionRecord] = []
    var history: [AttentionRecord] = []
    var projects: [AttentionProject] = []
    var surfaces: [Surface] = []
    var surfacesError: String?
}

struct AgentDetail {
    var messages: [Message] = []
    var cursor: String?
    var todos: [Todo] = []
    var receipts: [InputReceipt] = []
    var work: CurrentWork?
    var questions: [QuestionRequest] = []
    var permissions: [PermissionRequest] = []
    var error: String?
    var loadedAt: Int64 = 0
}

/// One send from this phone, from tap to admitted. The requestID is fixed at tap time, so a
/// retry after a timeout can never admit twice (Core returns the first receipt).
struct Pending: Codable, Identifiable, Equatable {
    enum State: String, Codable { case sending, accepted, failed, uncertain }
    var requestID, sessionID, origin, directory, text, delivery: String
    var state: State
    var error: String?
    var id: String { requestID }
    var retryable: Bool { state == .failed || state == .uncertain }
}

struct DeskPointer: Codable, Equatable { var id, directory, space: String; var ready: Bool }

@MainActor @Observable
final class Store {
    let credentials: Credentials
    private let defaults: UserDefaults
    private var apis: [String: Api] = [:]

    var hosts: [String: HostData] = [:]
    var origins: [String] = []
    /// A sheep://pair link opened from a QR code or a tap: pre-fills the pairing screen (the code is still typed).
    var pendingLink: String?
    var link: Link = .unpaired
    var lastError: String?
    var now: Int64 = Time.nowMs()
    var updatedAt: Int64 = 0
    var filter: Set<String> = []
    var details: [String: AgentDetail] = [:]
    var outbox: [String: [Pending]] = [:]
    var drafts: [String: String] = [:]
    var desk: DeskPointer?
    var deskMessages: [Message] = []
    var deskBusy = false
    var pinHosts: [String: PinSync.Host] = [:]
    var localPins: [String: [Pin]] = [:]
    var notificationsOn: Bool
    /// Set by a notification tap: the Decisions tab opens this record.
    var openRecordKey: String?
    var onChange: (() -> Void)?

    private var loop: Task<Void, Never>?
    private var streams: [String: Task<Void, Never>] = [:]
    private var nudge = AsyncStream<Void>.makeStream()
    private var operators = Set<String>()
    private var baselined = false

    init(credentials: Credentials = KeychainCredentials(), defaults: UserDefaults = .standard) {
        self.credentials = credentials
        self.defaults = defaults
        notificationsOn = defaults.bool(forKey: "notify.on")
        filter = Set(defaults.stringArray(forKey: "filter") ?? [])
        drafts = (defaults.dictionary(forKey: "drafts") as? [String: String]) ?? [:]
        outbox = (defaults.data(forKey: "outbox").flatMap { try? JSONDecoder().decode([String: [Pending]].self, from: $0) } ?? [:]).mapValues { $0.map { var p = $0; if p.state == .sending { p.state = .uncertain; p.error = "app restarted" }; return p } }
        pinHosts = defaults.data(forKey: "pinsync").flatMap { try? JSONDecoder().decode([String: PinSync.Host].self, from: $0) } ?? [:]
        localPins = defaults.data(forKey: "pins").flatMap { try? JSONDecoder().decode([String: [Pin]].self, from: $0) } ?? [:]
        origins = credentials.origins()
        if let home = defaults.string(forKey: "home"), origins.contains(home) { origins = [home] + origins.filter { $0 != home } }
        desk = home.flatMap { o in defaults.data(forKey: "desk:\(o)").flatMap { try? JSONDecoder().decode(DeskPointer.self, from: $0) } }
        origins.forEach { hosts[$0] = HostData(origin: $0, fleet: FleetHost(origin: $0)) }
        if !origins.isEmpty { connect() }
    }

    // ---- hosts ----
    var home: String? { origins.first }
    func api(_ origin: String) -> Api {
        let key = Origin.normalize(origin)
        if let a = apis[key] { return a }
        let g = Gateway(origin: key, credentials: credentials, routes: routes(key))
        #if DEBUG
        if let path = UserDefaults.standard.string(forKey: "sheep.routeLog") {
            g.onAttempt = { kind, outcome in
                let line = "\(Date().timeIntervalSince1970) \(kind.rawValue) \(outcome) local=\(NetworkPath.shared.local)\n"
                if let h = FileHandle(forWritingAtPath: path) { h.seekToEndOfFile(); h.write(Data(line.utf8)); try? h.close() } else { try? Data(line.utf8).write(to: URL(fileURLWithPath: path)) }
            }
        }
        #endif
        let a = Api(g); apis[key] = a; return a
    }
    /// A host paired from a link has its routes saved (pins aren't secret); others have one origin.
    func routes(_ origin: String) -> [HostRoute] {
        defaults.data(forKey: "routes:\(Origin.normalize(origin))").flatMap { try? JSONDecoder().decode([HostRoute].self, from: $0) } ?? []
    }
    func hostLabel(_ origin: String) -> String { hosts[Origin.normalize(origin)]?.fleet.label ?? Origin.tag(origin) }
    func hostSymbol(_ origin: String) -> String? { Hosts.symbol(hosts[Origin.normalize(origin)]?.info?.verified) }
    var fleet: [FleetHost] { origins.compactMap { hosts[$0]?.fleet } }
    var multiHost: Bool { origins.count > 1 }

    /// Plain HTTP only to loopback and the tailnet (the gateway refuses other binds anyway).
    static func allowedOrigin(_ value: String) -> String? {
        guard let url = URL(string: value.trimmingCharacters(in: .whitespaces)), let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased() else { return "Enter a URL like http://100.64.0.2:47120" }
        if scheme == "https" { return nil }
        guard scheme == "http" else { return "Use http:// or https://" }
        if host == "127.0.0.1" || host == "localhost" || host == "::1" || host.hasPrefix("fd7a:115c:a1e0:") { return nil }
        let parts = host.split(separator: ".").compactMap { Int($0) }
        if parts.count == 4, parts[0] == 100, (64...127).contains(parts[1]) { return nil }
        return "Plain http is only for loopback or tailnet addresses; use https for anything else"
    }

    /// Pairs one host from its link (sheep://pair?host=…&lan=…&pin=…&cf=…): one pairing for both routes,
    /// keyed by the Cloudflare origin; the Access token is stored for that origin only (never sent on LAN).
    /// The host must say it is the host the link names (ES_HOST_ID), or nothing is kept.
    /// This phone's id for pairing (stable; not secret).
    var deviceID: String {
        if let id = defaults.string(forKey: "device.id") { return id }
        let id = UUID().uuidString; defaults.set(id, forKey: "device.id"); return id
    }

    /// Pairs with a Mac's LAN front by its one-time code (from sheep-pair on the Mac). From a QR code the
    /// pin is known; from the Nearby list it is learnt on first contact and bound into the proof.
    /// The pairing is the Mac's key plus its .local name, so it holds on any network the two share.
    func pairLocal(lan: String, pin: String?, code: String, expectHost: String?, extra: [HostRoute] = []) async -> String? {
        guard !LocalPairing.normalize(code).isEmpty else { return "Enter the code shown on the Mac." }
        do {
            let r = try await LocalPairing.pair(lan: lan, pin: pin, code: code, expectHost: expectHost, device: deviceID, name: UIDevice.current.name, credentials: credentials)
            var routes = [r.route] + extra
            let origin = (extra.first { $0.kind == .cloudflare } ?? r.route).origin
            if origin != r.route.origin { credentials.setCookies(origin, credentials.cookies(r.route.origin)); credentials.forget(r.route.origin) }
            routes = routes.filter { $0.kind != .direct }
            defaults.set(try? JSONEncoder().encode(routes), forKey: "routes:\(origin)")
            apis[origin] = nil
            if !origins.contains(origin) { origins.append(origin); hosts[origin] = HostData(origin: origin, fleet: FleetHost(origin: origin)) }
            if origins.count == 1 { defaults.set(origin, forKey: "home") }
            pendingLink = nil
            connect()
            return nil
        } catch { return (error as? LocalizedError)?.errorDescription ?? error.localizedDescription }
    }

    /// A sheep://pair link: host id, LAN address, key pin and (from sheep-pair) the one-time code.
    func pair(link text: String, code: String, token: AccessToken?) async -> String? {
        guard let link = PairingLink(text) else { return "That pairing link isn't valid." }
        if let token, let cf = link.routes.first(where: { $0.kind == .cloudflare }) { credentials.setToken(cf.origin, token) }
        guard let lan = link.routes.first(where: { $0.kind == .lan }) else { return "That link has no local address." }
        return await pairLocal(lan: lan.origin, pin: lan.pin, code: code.isEmpty ? (link.code ?? "") : code, expectHost: link.hostID, extra: link.routes.filter { $0.kind == .cloudflare })
    }

    func pair(origin raw: String, code: String, token: AccessToken?) async -> String? {
        if raw.trimmingCharacters(in: .whitespaces).hasPrefix("sheep://") { return await pair(link: raw, code: code, token: token) }
        if let problem = Store.allowedOrigin(raw) { return problem }
        let origin = Origin.normalize(raw)
        let gateway = Gateway(origin: origin, credentials: credentials)
        if let token { credentials.setToken(origin, token) }
        do {
            guard try await gateway.pair(code: code) else { return "That code was not accepted." }
        } catch GatewayError.accessRequired {
            return "This host is behind Cloudflare Access. Add the service token (client ID and secret) and pair again."
        } catch { return (error as? GatewayError)?.errorDescription ?? error.localizedDescription }
        if !origins.contains(origin) { origins.append(origin); hosts[origin] = HostData(origin: origin, fleet: FleetHost(origin: origin)) }
        if origins.count == 1 { defaults.set(origin, forKey: "home") }
        connect()
        return nil
    }

    func makeHome(_ origin: String) {
        origins = [origin] + origins.filter { $0 != origin }
        defaults.set(origin, forKey: "home")
        desk = defaults.data(forKey: "desk:\(origin)").flatMap { try? JSONDecoder().decode(DeskPointer.self, from: $0) }
        deskMessages = []
        nudgeNow()
    }

    func forget(_ origin: String) {
        credentials.forget(origin)
        for r in routes(origin) { credentials.forget(r.origin) }
        defaults.removeObject(forKey: "routes:\(origin)")
        origins.removeAll { $0 == origin }
        hosts[origin] = nil; apis[origin] = nil; streams[origin]?.cancel(); streams[origin] = nil
        if origins.isEmpty { loop?.cancel(); link = .unpaired } else { makeHome(origins[0]) }
    }

    // ---- refresh loop ----
    func connect() {
        link = link == .online ? .online : .connecting
        loop?.cancel()
        nudge = AsyncStream<Void>.makeStream()
        let stream = nudge.stream
        loop = Task { [weak self] in
            var it = stream.makeAsyncIterator()
            while !Task.isCancelled {
                await self?.refresh()
                guard let self else { return }
                let wait: UInt64 = self.link == .online ? 20 : 5
                await withTaskGroup(of: Void.self) { g in
                    g.addTask { try? await Task.sleep(nanoseconds: wait * 1_000_000_000) }
                    g.addTask { _ = await it.next() }
                    await g.next(); g.cancelAll()
                }
            }
        }
        for origin in origins where streams[origin] == nil {
            let gateway = api(origin).gateway
            streams[origin] = Task { [weak self] in
                var backoff: UInt64 = 1
                while !Task.isCancelled {
                    try? await gateway.stream("/es/api/notification-events") { _ in Task { @MainActor in self?.nudgeNow() } }
                    try? await Task.sleep(nanoseconds: backoff * 1_000_000_000)
                    backoff = min(backoff * 2, 30)
                }
            }
        }
    }
    func nudgeNow() { nudge.continuation.yield() }

    func refresh() async {
        now = Time.nowMs()
        let list = origins
        let results = await withTaskGroup(of: (String, Result<HostData, Error>).self) { group in
            for origin in list {
                let api = self.api(origin)
                let previous = hosts[origin] ?? HostData(origin: origin, fleet: FleetHost(origin: origin))
                group.addTask { (origin, await Store.read(api, previous)) }
            }
            var out: [(String, Result<HostData, Error>)] = []
            for await r in group { out.append(r) }
            return out
        }
        var anyOK = false
        for (origin, result) in results {
            switch result {
            case .success(let data): hosts[origin] = data; anyOK = true
            case .failure(let error):
                hosts[origin]?.fleet.reach = Fleet.classify(error)
                hosts[origin]?.fleet.error = (error as? GatewayError)?.errorDescription ?? error.localizedDescription
                if origin == home { lastError = hosts[origin]?.fleet.error }
            }
        }
        for origin in list where hosts[origin]?.fleet.reach == .ok { await syncPins(origin) }
        let homeReach = home.flatMap { hosts[$0]?.fleet.reach }
        link = list.isEmpty ? .unpaired : homeReach == .profile ? .unpaired : homeReach == .auth ? .access : anyOK ? .online : .offline
        if anyOK { updatedAt = Time.nowMs(); lastError = nil }
        notifyNew()
        if desk?.ready == true { await loadDesk() }
        onChange?()
    }

    nonisolated private static func read(_ api: Api, _ previous: HostData) async -> Result<HostData, Error> {
        do {
            async let info = try? api.host()
            async let spaces = api.editspaces()
            async let open = api.attention("open")
            async let snoozed = try? api.attention("snoozed")
            async let history = try? api.attention("history", limit: 60)
            async let boards: Result<[Surface], Error> = { do { return .success(try await api.surfaces()) } catch { return .failure(error) } }()
            var data = previous
            let names = try await spaces
            data.editspaces = names
            var states: [String: StateResponse] = [:]
            await withTaskGroup(of: (String, StateResponse?).self) { g in
                for (name, _) in names { g.addTask { (name, try? await api.state(name)) } }
                for await (name, st) in g { if let st { states[name] = st } }
            }
            data.states = states.isEmpty ? previous.states : states
            let openList = try await open
            data.open = openList.records.map { var r = $0; r.origin = api.origin; return r }
            data.projects = openList.projects
            data.snoozed = (await snoozed)?.records.map { var r = $0; r.origin = api.origin; return r } ?? previous.snoozed
            data.history = (await history)?.records.map { var r = $0; r.origin = api.origin; return r }.sorted { $0.updatedAt > $1.updatedAt } ?? previous.history
            switch await boards { case .success(let s): data.surfaces = s; data.surfacesError = nil; case .failure(let e): data.surfacesError = (e as? GatewayError)?.errorDescription }
            if let i = await info { data.info = i }
            let t = Time.nowMs()
            data.fleet = FleetHost(origin: api.origin, reach: .ok, verifiedID: data.info?.verified, lastSeen: t, error: nil)
            return .success(data)
        } catch { return .failure(error) }
    }

    // ---- derived views ----
    func inFilter(_ es: String) -> Bool { filter.isEmpty || filter.contains(es) }
    func setFilter(_ value: Set<String>) { filter = value; defaults.set(Array(value), forKey: "filter") }
    var editspaces: [String] { Array(Set(hosts.values.flatMap { $0.editspaces.map(\.name) })).sorted() }
    var agents: [Agent] {
        Agents.ordered(origins.flatMap { o in (hosts[o]?.states ?? [:]).flatMap { es, st in Agents.derive(es, st, origin: o, keyPrefix: Origin.normalize(o) + "|") } })
    }
    var filteredAgents: [Agent] { agents.filter { inFilter($0.editspace) } }
    func agent(_ key: String) -> Agent? { agents.first { $0.key == key } }
    var open: [AttentionRecord] { origins.flatMap { hosts[$0]?.open ?? [] }.filter { inFilter($0.editspace) }.sorted { ($0.blocker ? 0 : 1, -$0.updatedAt) < ($1.blocker ? 0 : 1, -$1.updatedAt) } }
    var snoozed: [AttentionRecord] { origins.flatMap { hosts[$0]?.snoozed ?? [] }.filter { inFilter($0.editspace) } }
    var history: [AttentionRecord] { origins.flatMap { hosts[$0]?.history ?? [] }.filter { inFilter($0.editspace) }.sorted { $0.updatedAt > $1.updatedAt } }
    func record(_ key: String) -> AttentionRecord? { (open + snoozed + history).first { $0.key == key } }
    var surfaces: [Surface] { Reports.merge(Dictionary(uniqueKeysWithValues: origins.map { ($0, hosts[$0]?.surfaces ?? []) })).filter { inFilter($0.editspace) } }
    private var statesByOrigin: [String: [String: StateResponse]] { Dictionary(uniqueKeysWithValues: origins.map { ($0, hosts[$0]?.states ?? [:]) }) }
    var pullRequests: [PRRow] { PullRequests.rows(statesByOrigin).filter { inFilter($0.editspace) } }
    var pullRequestsUnavailable: String? { PullRequests.unavailable(statesByOrigin) }
    var costToday: (total: Double, partial: Bool) {
        Fleet.costToday(Dictionary(uniqueKeysWithValues: origins.map { o in (o, (hosts[o]?.states.values.flatMap(\.allSessions)) ?? []) }), hosts: fleet)
    }
    func projects(on origin: String) -> [(name: String, root: String)] {
        (hosts[origin]?.states ?? [:]).compactMap { es, st in st.root.isEmpty ? nil : (es, st.root) }.sorted { $0.name < $1.name }
    }

    // ---- attention actions: operator session per host, re-bootstrapped once on 401 ----
    private func asOperator<T>(_ origin: String, _ block: () async throws -> T) async throws -> T {
        let key = Origin.normalize(origin)
        if !operators.contains(key) { try await api(origin).bootstrapOperator(); operators.insert(key) }
        do { return try await block() } catch GatewayError.http(401, _) {
            try await api(origin).bootstrapOperator(); return try await block()
        }
    }

    func act(_ record: AttentionRecord, _ action: @escaping (Api) async throws -> AttentionRecord) async -> String? {
        do {
            let updated = try await asOperator(record.origin) { try await action(api(record.origin)) }
            hosts[record.origin]?.open.removeAll { $0.id == updated.id && updated.status != "open" }
            nudgeNow()
            return nil
        } catch {
            nudgeNow()
            if case GatewayError.http(409, _) = error { return "This decision changed on another device. Showing the current version." }
            return (error as? GatewayError)?.errorDescription ?? error.localizedDescription
        }
    }

    // ---- agent detail and sends ----
    func load(_ agent: Agent) async {
        guard let s = agent.session else { return }
        let api = self.api(agent.origin)
        var d = details[agent.key] ?? AgentDetail()
        do {
            async let page = api.messages(s.id, directory: s.directory, limit: 30)
            async let todos = try? api.todos(s.id, directory: s.directory)
            async let receipts = try? api.receipts(s.id, directory: s.directory)
            async let work = try? api.currentWork(s.id, directory: s.directory)
            async let questions = try? api.questions()
            async let permissions = try? api.permissions()
            let newest = try await page
            let ids = Set(newest.items.map(\.id))
            let oldest = newest.items.first?.info.created ?? .max
            d.messages = d.messages.filter { !ids.contains($0.id) && $0.info.created < oldest } + newest.items
            if d.cursor == nil || d.messages.count <= newest.items.count { d.cursor = newest.cursor }
            d.todos = await todos ?? d.todos
            let fresh = await receipts
            d.receipts = fresh ?? d.receipts
            d.work = await work ?? nil
            d.questions = (await questions ?? []).filter { $0.sessionID == s.id }
            d.permissions = (await permissions ?? []).filter { $0.sessionID == s.id }
            d.error = nil
            if let fresh { reconcile(s.id, fresh, messageIDs: Set(d.messages.map(\.id))) }
        } catch { d.error = (error as? GatewayError)?.errorDescription ?? error.localizedDescription }
        d.loadedAt = Time.nowMs()
        details[agent.key] = d
    }

    func loadOlder(_ agent: Agent) async {
        guard let s = agent.session, let cursor = details[agent.key]?.cursor else { return }
        guard let page = try? await api(agent.origin).messages(s.id, directory: s.directory, limit: 40, before: cursor) else { return }
        let ids = Set(page.items.map(\.id))
        details[agent.key]?.messages = page.items + (details[agent.key]?.messages ?? []).filter { !ids.contains($0.id) }
        details[agent.key]?.cursor = page.cursor
    }

    /// Settled once the receipt (or the message it became) is seen; durable entries are kept until then.
    private func reconcile(_ sessionID: String, _ receipts: [InputReceipt], messageIDs: Set<String>) {
        guard var list = outbox[sessionID] else { return }
        list = list.compactMap { p in
            if let r = receipts.first(where: { $0.requestID == p.requestID }) {
                if r.pending { var q = p; q.state = .accepted; q.error = nil; return q }
                return nil
            }
            return p.state == .accepted ? nil : p
        }
        outbox[sessionID] = list
        saveOutbox()
    }

    func draft(_ key: String) -> String { drafts[key] ?? "" }
    func setDraft(_ key: String, _ text: String) { drafts[key] = text.isEmpty ? nil : text; defaults.set(drafts, forKey: "drafts") }

    @discardableResult
    func send(sessionID: String, origin: String, directory: String, text: String, delivery: String, requestID: String = UUID().uuidString, draftKey: String? = nil) async -> Pending {
        var p = outbox[sessionID]?.first { $0.requestID == requestID } ?? Pending(requestID: requestID, sessionID: sessionID, origin: origin, directory: directory, text: text, delivery: delivery, state: .sending)
        p.state = .sending; p.error = nil
        upsert(p)
        do {
            _ = try await api(origin).input(sessionID, directory: directory, text: p.text, delivery: p.delivery, requestID: requestID)
            p.state = .accepted
            if let draftKey { setDraft(draftKey, "") }
        } catch GatewayError.http(let code, let body) where (400...499).contains(code) {
            p.state = .failed; p.error = body.isEmpty ? "rejected (\(code))" : String(body.prefix(140))
        } catch {
            // Timeouts, resets and 5xx: it may or may not have landed. The same requestID retries safely.
            p.state = .uncertain; p.error = (error as? GatewayError)?.errorDescription ?? error.localizedDescription
        }
        upsert(p)
        return p
    }
    private func upsert(_ p: Pending) {
        var list = outbox[p.sessionID] ?? []
        if let i = list.firstIndex(where: { $0.requestID == p.requestID }) { list[i] = p } else { list.append(p) }
        outbox[p.sessionID] = list
        saveOutbox()
    }
    func dismiss(_ p: Pending) { outbox[p.sessionID]?.removeAll { $0.requestID == p.requestID }; saveOutbox() }
    func retry(_ p: Pending) async { await send(sessionID: p.sessionID, origin: p.origin, directory: p.directory, text: p.text, delivery: p.delivery, requestID: p.requestID) }
    private func saveOutbox() { defaults.set(try? JSONEncoder().encode(outbox), forKey: "outbox") }

    func steer(_ agent: Agent, text: String, delivery: String) async -> Pending? {
        guard let s = agent.session else { return nil }
        let p = await send(sessionID: s.id, origin: agent.origin, directory: s.directory, text: text, delivery: delivery, draftKey: agent.key)
        await load(agent)
        return p
    }
    func stop(_ agent: Agent) async -> String? {
        guard let s = agent.session else { return "No session" }
        do { try await api(agent.origin).abort(s.id, directory: s.directory); nudgeNow(); return nil } catch { return error.localizedDescription }
    }
    func cancel(_ agent: Agent, requestID: String) async {
        guard let s = agent.session else { return }
        try? await api(agent.origin).cancelInput(s.id, directory: s.directory, requestID: requestID)
        await load(agent)
    }
    func reply(question: QuestionRequest, answers: [[String]], agent: Agent) async -> String? {
        do { try await api(agent.origin).replyQuestion(question.id, answers: answers); await load(agent); return nil } catch { return error.localizedDescription }
    }
    func reply(permission: PermissionRequest, reply: String, agent: Agent) async -> String? {
        do { try await api(agent.origin).replyPermission(permission.id, reply: reply); await load(agent); return nil } catch { return error.localizedDescription }
    }

    // ---- New session: explicit host and project ----
    func newSession(origin: String, editspace: String, text: String, id: String) async -> String? {
        guard let root = projects(on: origin).first(where: { $0.name == editspace })?.root else { return "\(editspace) is not on \(hostLabel(origin))" }
        do {
            try await api(origin).createSession(directory: root, id: id, title: NewSession.title(text), agent: nil)
        } catch { return (error as? GatewayError)?.errorDescription ?? error.localizedDescription }
        let p = await send(sessionID: id, origin: origin, directory: root, text: text.trimmingCharacters(in: .whitespacesAndNewlines), delivery: "queue", requestID: id + "-first")
        nudgeNow()
        return p.state == .failed ? p.error : nil
    }

    // ---- Front Desk: one `front-desk` Core session on the home host, client-chosen id ----
    func ensureDesk() async -> DeskPointer? {
        guard let home else { return nil }
        if let d = desk, d.ready { return d }
        let pointer: DeskPointer = desk ?? {
            let names = projects(on: home)
            let pick = names.first { $0.name == "opencode" } ?? names.first
            return DeskPointer(id: NewSession.deskID(), directory: pick?.root ?? "", space: pick?.name ?? "", ready: false)
        }()
        guard !pointer.directory.isEmpty else { return nil }
        desk = pointer; saveDesk()
        do {
            try await api(home).createSession(directory: pointer.directory, id: pointer.id, title: "Desk (phone)", agent: "front-desk")
            desk?.ready = true; saveDesk()
            return desk
        } catch { lastError = error.localizedDescription; return nil }
    }
    private func saveDesk() { if let home { defaults.set(try? JSONEncoder().encode(desk), forKey: "desk:\(home)") } }
    func loadDesk() async {
        guard let home, let d = desk, d.ready else { return }
        if let page = try? await api(home).messages(d.id, directory: d.directory, limit: 40) { deskMessages = page.items }
        if let receipts = try? await api(home).receipts(d.id, directory: d.directory) { reconcile(d.id, receipts, messageIDs: Set(deskMessages.map(\.id))) }
        deskBusy = (try? await api(home).status(directory: d.directory))?[d.id] == "busy"
    }
    func askDesk(_ text: String, requestID: String = UUID().uuidString) async -> Pending? {
        guard let home, let d = await ensureDesk() else { return nil }
        let p = await send(sessionID: d.id, origin: home, directory: d.directory, text: text, delivery: "queue", requestID: requestID, draftKey: "desk")
        await loadDesk()
        return p
    }

    // ---- pins: shared per host when the host has a store, else on this phone ----
    private func editspaceOf(_ origin: String, _ sessionID: String) -> String? {
        hosts[origin]?.states.first { $0.value.allSessions.contains { $0.id == sessionID } }?.key
    }
    func pins(_ origin: String) -> [Pin] {
        let key = Origin.normalize(origin)
        if let host = pinHosts[key], host.supported == true { return PinSync.ordered(host.pins.values).compactMap { PinSync.pin($0.ref) { self.editspaceOf(origin, $0) } } }
        return localPins[key] ?? []
    }
    func pinned(_ agent: Agent) -> Bool {
        let ref = PinSync.ref(agent.pin)
        return pins(agent.origin).contains { $0.key == agent.pin.key || (ref != nil && PinSync.ref($0) == ref) }
    }
    var pinnedAgents: [(pin: Pin, origin: String, agent: Agent?)] {
        origins.flatMap { o in pins(o).map { pin -> (Pin, String, Agent?) in
            let ref = PinSync.ref(pin)
            return (pin, o, agents.first { Origin.normalize($0.origin) == Origin.normalize(o) && ($0.pin.key == pin.key || (ref != nil && PinSync.ref($0.pin) == ref)) })
        } }.filter { inFilter($0.0.editspace.isEmpty ? ($0.2?.editspace ?? "") : $0.0.editspace) }
    }
    func togglePin(_ pin: Pin, origin: String) {
        let key = Origin.normalize(origin)
        guard let ref = PinSync.ref(pin), var host = pinHosts[key], host.supported == true else {
            var list = localPins[key] ?? []
            if list.contains(where: { $0.key == pin.key }) { list.removeAll { $0.key == pin.key } } else { list.append(pin) }
            localPins[key] = list; defaults.set(try? JSONEncoder().encode(localPins), forKey: "pins")
            return
        }
        let at = Time.nowMs()
        let pinning = host.pins[ref] == nil
        host.pins[ref] = pinning ? PinSync.Entry(ref: ref, pinnedAt: at, order: nil) : nil
        pinHosts[key] = host; savePins()
        let op = UUID().uuidString
        Task {
            _ = try? await asOperator(origin) { try await api(origin).pinWrite(pinning ? .pin : .unpin, ref: ref, op: op, at: at) }
            await syncPins(origin)
        }
    }
    func syncPins(_ origin: String) async {
        let key = Origin.normalize(origin)
        let before = pinHosts[key] ?? PinSync.Host()
        let since = before.supported == true ? before.rev : nil
        var host: PinSync.Host
        do { host = PinSync.apply(before, try await api(origin).pins(since: since), since: since) }
        catch GatewayError.http(let code, _) where PinSync.unsupported(code) { pinHosts[key] = PinSync.Host(supported: false); savePins(); return }
        catch { return }
        if !host.imported {
            let plan = PinSync.importPlan(local: localPins[key] ?? [], host: host)
            var ok = true
            do {
                try await asOperator(origin) { () async throws -> Void in
                    for ref in plan { try await self.api(origin).pinWrite(.pin, ref: ref, op: UUID().uuidString, at: Time.nowMs(), migrate: true) }
                }
            } catch { ok = false }
            if ok { host = (try? PinSync.apply(host, await api(origin).pins(since: host.rev), since: host.rev)) ?? host; host.imported = true }
        }
        pinHosts[key] = host; savePins()
    }
    private func savePins() { defaults.set(try? JSONEncoder().encode(pinHosts), forKey: "pinsync") }

    // ---- notifications: new decisions while away; the first read after launch is the baseline ----
    func setNotifications(_ on: Bool) async {
        if on { _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) }
        notificationsOn = on; defaults.set(on, forKey: "notify.on")
    }
    private func notifyNew() {
        var seen = Set(defaults.stringArray(forKey: "notify.seen") ?? [])
        let current = origins.flatMap { hosts[$0]?.open ?? [] }
        let fresh = current.filter { !seen.contains("\($0.key)@\($0.revision)") }
        current.forEach { seen.insert("\($0.key)@\($0.revision)") }
        defaults.set(Array(seen.suffix(500)), forKey: "notify.seen")
        defer { baselined = true }
        guard baselined, notificationsOn else { return }
        for r in fresh.prefix(5) {
            let c = UNMutableNotificationContent()
            c.title = r.blocker ? "Blocked: \(r.title)" : r.title
            c.body = [hostLabel(r.origin), r.editspace, r.context.split(separator: "\n").first.map(String.init)].compactMap { $0 }.joined(separator: " · ")
            c.userInfo = ["record": r.key]
            c.threadIdentifier = r.editspace
            UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: r.key, content: c, trigger: nil))
        }
    }
}
