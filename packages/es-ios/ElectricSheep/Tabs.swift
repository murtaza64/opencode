import SwiftUI
import SheepKit

// ---- Agents ----

struct AgentsView: View {
    @Bindable var store: Store
    @State private var query = ""
    @State private var starting = false
    var body: some View {
        let rows = Agents.search(store.filteredAgents, query)
        let groups = Dictionary(grouping: rows, by: \.editspace)
        List {
            Section { Meta("\(store.filteredAgents.filter(\.busy).count) working · \(store.filteredAgents.count) lanes") }
            ForEach(groups.keys.sorted(), id: \.self) { es in
                Section("\(es) · \(groups[es]!.filter(\.busy).count) live") {
                    ForEach(groups[es]!) { a in
                        NavigationLink(value: Route.agent(a.key)) { AgentRow(store: store, agent: a) }
                            .swipeActions { Button(store.pinned(a) ? "Unpin" : "Pin") { store.togglePin(a.pin, origin: a.origin) }.tint(Ink.blue) }
                            .contextMenu { Button(store.pinned(a) ? "Unpin" : "Pin", systemImage: store.pinned(a) ? "pin.slash" : "pin") { store.togglePin(a.pin, origin: a.origin) } }
                    }
                }
            }
            if rows.isEmpty {
                Text(!query.isEmpty && !store.filteredAgents.isEmpty ? "No agents match “\(query)”." : store.link == .online ? "No lanes yet." : "Offline: the list refreshes once a host answers.")
                    .foregroundStyle(.secondary).accessibilityIdentifier("agents-empty")
            }
        }
        .accessibilityIdentifier("agents")
        .searchable(text: $query, prompt: "Title, lane, project, session id")
        .refreshable { await store.refresh() }
        .navigationTitle("Agents")
        .toolbar {
            ToolbarItem(placement: .topBarLeading) { Button("New session", systemImage: "plus") { starting = true }.accessibilityIdentifier("new-session") }
            ToolbarItem(placement: .topBarTrailing) { FrontDeskButton() }
        }
        .sheet(isPresented: $starting) { NewSessionSheet(store: store) }
    }
}

struct NewSessionSheet: View {
    @Bindable var store: Store
    @Environment(\.dismiss) private var dismiss
    @State private var origin = ""
    @State private var project = ""
    @State private var text = ""
    @State private var id = NewSession.id()   // fixed at open: a retry adopts the same session
    @State private var busy = false
    @State private var error: String?
    @State private var done = false
    var body: some View {
        NavigationStack {
            Form {
                Picker("Host", selection: $origin) { ForEach(store.fleet.filter { $0.reach == .ok }) { h in Text(h.label).tag(h.origin) } }.accessibilityIdentifier("ns-host")
                Picker("Project", selection: $project) { ForEach(store.projects(on: origin), id: \.name) { p in Text(p.name).tag(p.name) } }.accessibilityIdentifier("ns-project")
                Section("First message") { TextField("What should it do?", text: $text, axis: .vertical).lineLimit(3...8).accessibilityIdentifier("ns-text") }
                if let error { Text(error).foregroundStyle(Ink.red) }
                if done { Text("Started on \(store.hostLabel(origin)) · \(project). It appears under Agents once the host lists it.").foregroundStyle(Ink.green).accessibilityIdentifier("ns-done") }
            }
            .navigationTitle("New session").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(done ? "Done" : "Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(busy ? "Starting…" : "Start") {
                        busy = true; error = nil
                        Task { error = await store.newSession(origin: origin, editspace: project, text: text, id: id); done = error == nil; busy = false }
                    }.disabled(busy || done || project.isEmpty || text.trimmingCharacters(in: .whitespaces).isEmpty).accessibilityIdentifier("ns-start")
                }
            }
            .onAppear {
                if origin.isEmpty { origin = store.fleet.first { $0.reach == .ok }?.origin ?? store.home ?? "" }
                if project.isEmpty { let ps = store.projects(on: origin); project = ps.first { $0.name == "opencode" }?.name ?? ps.first?.name ?? "" }
            }
            .onChange(of: origin) { _, o in let ps = store.projects(on: o); if !ps.contains(where: { $0.name == project }) { project = ps.first?.name ?? "" } }
        }
        .presentationDetents([.large])
    }
}

// ---- Decisions ----

struct DecisionsView: View {
    @Bindable var store: Store
    @SceneStorage("decisions.view") private var view = 0
    @State private var selected: AttentionRecord?
    var body: some View {
        let lists = [store.open, store.snoozed, store.history]
        List {
            Section {
                Picker("View", selection: $view) {
                    Text("Open \(lists[0].count)").tag(0); Text("Snoozed \(lists[1].count)").tag(1); Text("History \(lists[2].count)").tag(2)
                }.pickerStyle(.segmented).accessibilityIdentifier("decisions-view")
                let stale = store.origins.flatMap { store.hosts[$0]?.projects ?? [] }.filter { !$0.available }
                if !stale.isEmpty { Meta("not reachable: \(stale.map(\.editspace).joined(separator: ", "))", color: Ink.red) }
            }
            let list = lists[view]
            if list.isEmpty { Text(["Nothing waiting on you.", "Nothing snoozed.", "No history yet."][view]).foregroundStyle(.secondary) }
            ForEach(list, id: \.key) { r in
                Button { selected = r } label: {
                    if view == 2 { HStack { StatusDot(status: r.deliveryState == "handled" ? "busy" : "idle"); VStack(alignment: .leading) { Text(r.title).lineLimit(1); Meta([r.outcome, r.status, r.deliveryState].compactMap { $0 }.joined(separator: " · ")) }; Spacer(); Meta(Time.age(now: store.now, at: r.updatedAt)) } }
                    else { AttentionRow(store: store, record: r) }
                }.buttonStyle(.plain)
            }
        }
        .accessibilityIdentifier("decisions")
        .refreshable { await store.refresh() }
        .navigationTitle("Decisions")
        .toolbar { ToolbarItem(placement: .topBarTrailing) { FrontDeskButton() } }
        .sheet(item: $selected) { r in DecisionSheet(store: store, record: r) }
        .onChange(of: store.openRecordKey) { _, key in openLinked(key) }
        .onAppear { openLinked(store.openRecordKey) }
    }
    private func openLinked(_ key: String?) {
        guard let key, let r = store.record(key) else { return }
        selected = r; store.openRecordKey = nil
    }
}

struct DecisionSheet: View {
    @Bindable var store: Store
    let record: AttentionRecord
    @Environment(\.dismiss) private var dismiss
    @State private var choice: String?
    @State private var note = ""
    @State private var busy = false
    @State private var error: String?
    @State private var commandID = UUID().uuidString   // fixed per draft: a retry is the same command
    @State private var expanded = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    HStack { Meta(record.blocker ? "blocker" : record.kind, color: record.blocker ? Ink.red : Ink.amber); Meta([store.hostLabel(record.origin), record.editspace, record.lane].compactMap { $0 }.joined(separator: " · ")) }
                    Text(record.title).font(.title3.bold())
                    if !record.context.isEmpty {
                        Text(record.context).font(.callout).foregroundStyle(.secondary).lineLimit(expanded ? nil : 6)
                        if record.context.split(separator: "\n").count > 5 || record.context.count > 400 { Button(expanded ? "Less" : "More") { expanded.toggle() }.font(.caption) }
                    }
                    if record.status == "open" || record.status == "snoozed" {
                        ForEach(record.options) { o in
                            Button { choice = o.id } label: {
                                HStack {
                                    Image(systemName: choice == o.id ? "largecircle.fill.circle" : "circle")
                                    VStack(alignment: .leading) { Text(o.label).multilineTextAlignment(.leading); if o.id == record.recommendation { Meta("recommended", color: Ink.blue) } }
                                    Spacer()
                                }.padding(12).background(Ink.panel, in: RoundedRectangle(cornerRadius: 6))
                            }.buttonStyle(.plain).accessibilityIdentifier("option-\(o.id)")
                        }
                        TextField(record.options.first { $0.id == choice }?.inputHint ?? "Note to the agent (optional)", text: $note, axis: .vertical).lineLimit(1...5).padding(10).background(Ink.panel, in: RoundedRectangle(cornerRadius: 6)).accessibilityIdentifier("note")
                        if let error { Text(error).foregroundStyle(Ink.red).font(.footnote) }
                        Button { run { try await $0.answer(record, text: note, choice: choice, commandID: commandID) } } label: { Text(busy ? "Sending…" : "Send to agent").frame(maxWidth: .infinity) }
                            .buttonStyle(.borderedProminent).disabled(busy || (choice == nil && note.trimmingCharacters(in: .whitespaces).isEmpty) || needsInput).accessibilityIdentifier("answer")
                        HStack {
                            if let choice { Button("Record only") { run { try await $0.choose(record, choice: choice) } } }
                            Spacer()
                            if record.status == "snoozed" { Button("Wake") { run { try await $0.wake(record) } } }
                            else { Button("Snooze 1h") { run { try await $0.snooze(record, until: Time.nowMs() + 3_600_000) } }.accessibilityIdentifier("snooze") }
                            Button("Resolve", role: .destructive) { run { try await $0.resolve(record, reason: note.isEmpty ? "resolved from phone" : note) } }
                        }.font(.callout).disabled(busy)
                    } else {
                        Meta("\(record.status) · \(record.deliveryState)")
                        if let o = record.outcome { Text(o).font(.body) }
                    }
                }.padding()
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } } }
        }
        .presentationDetents([.medium, .large])
        .accessibilityIdentifier("decision-sheet")
    }
    private var needsInput: Bool { record.options.first { $0.id == choice }.map { $0.inputRequired && note.trimmingCharacters(in: .whitespaces).isEmpty } ?? false }
    private func run(_ action: @escaping (Api) async throws -> AttentionRecord) {
        busy = true; error = nil
        Task { error = await store.act(record, action); busy = false; if error == nil { dismiss() } }
    }
}

// ---- PRs ----

struct PRsView: View {
    @Bindable var store: Store
    @Environment(\.openURL) private var openURL
    var body: some View {
        let rows = store.pullRequests
        List {
            let openRows = rows.filter(\.open), closed = rows.filter { !$0.open }
            Section { Meta("\(openRows.count) open · \(closed.count) recently closed") }
            if !openRows.isEmpty { Section("Open") { ForEach(openRows) { row in PRRowView(store: store, row: row) { open(row) } } } }
            if !closed.isEmpty { Section("Recently closed") { ForEach(closed) { row in PRRowView(store: store, row: row) { open(row) } } } }
            if rows.isEmpty { Text(store.pullRequestsUnavailable ?? "No pull requests in these projects.").foregroundStyle(.secondary).accessibilityIdentifier("prs-empty") }
        }
        .accessibilityIdentifier("prs")
        .refreshable { await store.refresh() }
        .navigationTitle("PRs")
        .toolbar { ToolbarItem(placement: .topBarTrailing) { FrontDeskButton() } }
    }
    private func open(_ row: PRRow) { if row.pr.url.hasPrefix("https://"), let u = URL(string: row.pr.url) { openURL(u) } }
}

struct PRRowView: View {
    let store: Store
    let row: PRRow
    let action: () -> Void
    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                StatusDot(status: row.tone == "done" ? "unknown" : row.tone)
                VStack(alignment: .leading, spacing: 3) {
                    Text(row.pr.title).lineLimit(2)
                    Meta(["\(row.pr.repo.split(separator: "/").last.map(String.init) ?? row.pr.repo)#\(row.pr.number)", row.status, row.pr.additions.map { "+\($0) −\(row.pr.deletions ?? 0)" }, store.multiHost ? store.hostLabel(row.origin) : nil, row.thread].compactMap { $0 }.joined(separator: " · "),
                         color: row.tone == "blocker" ? Ink.red : row.tone == "needs" ? Ink.amber : Ink.muted)
                }
                Spacer(minLength: 4)
                if let t = Time.parseISO(row.pr.updatedAt) { Meta(Time.age(now: store.now, at: t)) }
            }
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(row.pr.repo) pull request \(row.pr.number), \(row.pr.title), \(row.status)")
        .accessibilityIdentifier("pr-\(row.pr.number)")
    }
}
