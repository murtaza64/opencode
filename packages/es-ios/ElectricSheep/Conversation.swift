import SwiftUI
import SheepKit

/// One message: the human's words trail (blue), agent prose leads, tool calls fold into rows.
struct MessageView: View {
    let message: Message
    var mine: Bool { message.fromHuman }
    var body: some View {
        VStack(alignment: mine ? .trailing : .leading, spacing: 6) {
            if message.info.role == "user" && !message.fromHuman {
                Meta(source(message.info.source), color: Ink.violet)
            }
            let text = message.text
            if !text.isEmpty {
                Text(LocalizedStringKey(text)).textSelection(.enabled)
                    .padding(10)
                    .background(mine ? Ink.blue.opacity(0.22) : Ink.panel, in: RoundedRectangle(cornerRadius: 8))
                    .frame(maxWidth: .infinity, alignment: mine ? .trailing : .leading)
            }
            ToolGroup(parts: message.parts.filter { $0.type == "tool" })
        }
        .accessibilityElement(children: .combine)
    }
    private func source(_ s: JSON) -> String { [s.str("type"), s["from"].string ?? s["lane"].string].compactMap { $0?.isEmpty == false ? $0 : nil }.joined(separator: " · ").ifEmpty("not typed by you") }
}

/// Three or more consecutive calls of one tool fold into "bash ×7 · last command".
struct ToolGroup: View {
    let parts: [Part]
    @State private var open = false
    var body: some View {
        let runs = parts.reduce(into: [[Part]]()) { acc, p in if let last = acc.last?.last, last.tool == p.tool { acc[acc.count - 1].append(p) } else { acc.append([p]) } }
        ForEach(Array(runs.enumerated()), id: \.offset) { _, run in
            if run.count >= 3 && !open {
                Button { open = true } label: {
                    let failed = run.filter { $0.state?.status == "error" }.count
                    row("\(run[0].tool ?? "tool") ×\(run.count) · \(ToolRows.summary(run.last!).split(separator: "·").dropFirst().joined(separator: "·").trimmingCharacters(in: .whitespaces))" + (failed > 0 ? " · \(failed) failed" : ""), failed > 0 ? "error" : "idle")
                }.buttonStyle(.plain)
            } else {
                ForEach(run) { p in row(ToolRows.summary(p), p.state?.status == "running" ? "busy" : p.state?.status == "error" ? "error" : "idle") }
            }
        }
    }
    private func row(_ text: String, _ status: String) -> some View {
        HStack(spacing: 8) { StatusDot(status: status, size: 6); Text(text).font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(1) }
    }
}

extension String { func ifEmpty(_ fallback: String) -> String { isEmpty ? fallback : self } }

struct PendingRow: View {
    let store: Store
    let item: Pending
    var body: some View {
        HStack {
            Spacer()
            VStack(alignment: .trailing, spacing: 4) {
                Text(item.text).padding(10).background(Ink.blue.opacity(0.14), in: RoundedRectangle(cornerRadius: 8))
                HStack(spacing: 8) {
                    switch item.state {
                    case .sending: Meta("sending", color: Ink.amber)
                    case .accepted: Meta("\(item.delivery) · waiting for the agent", color: Ink.muted)
                    case .failed: Meta("not accepted: \(item.error ?? "")", color: Ink.red)
                    case .uncertain: Meta("not confirmed · \(item.error ?? "")", color: Ink.amber)
                    }
                    if item.retryable {
                        Button("Retry") { Task { await store.retry(item) } }.font(.caption).accessibilityIdentifier("retry")
                        Button("Dismiss") { store.dismiss(item) }.font(.caption)
                    }
                }
            }
        }
    }
}

struct AgentView: View {
    @Bindable var store: Store
    let key: String
    @State private var delivery = "steer"
    @State private var busy = false
    @State private var note: String?
    @State private var answers: [String: Set<String>] = [:]

    var body: some View {
        if let agent = store.agent(key) {
            let d = store.details[key] ?? AgentDetail()
            ScrollViewReader { proxy in
                List {
                    Section {
                        HStack { StatusDot(status: agent.status); Meta([agent.status, agent.laneLabel, agent.editspace, store.hostLabel(agent.origin)].compactMap { $0 }.joined(separator: " · ")) }
                        if let w = d.work, agent.busy {
                            Meta("turn \(w.elapsedSeconds / 60)m · \(w.toolCalls) tool calls\(w.activeTools.isEmpty ? "" : " · running \(w.activeTools.joined(separator: ", "))")", color: Ink.green)
                            if let s = w.summary { Text(s).font(.footnote).foregroundStyle(.secondary) }
                        }
                        if !d.todos.isEmpty {
                            ForEach(Array(d.todos.enumerated()), id: \.offset) { _, t in
                                Label(t.content, systemImage: t.status == "completed" ? "checkmark.circle.fill" : t.status == "in_progress" ? "circle.dotted" : "circle").font(.footnote).foregroundStyle(t.status == "completed" ? .secondary : .primary)
                            }
                        }
                    }
                    ForEach(d.permissions) { p in
                        Section("Permission") {
                            Text("\(p.action) \(p.resources.joined(separator: ", "))").font(.callout)
                            HStack { Button("Allow once") { reply(p, "once", agent) }; Spacer(); Button("Always") { reply(p, "always", agent) }; Spacer(); Button("Reject", role: .destructive) { reply(p, "reject", agent) } }.buttonStyle(.bordered)
                        }
                    }
                    ForEach(d.questions) { q in
                        Section("Question") {
                            ForEach(Array(q.questions.enumerated()), id: \.offset) { i, item in
                                Text(item.question).font(.callout)
                                ForEach(item.options, id: \.self) { o in
                                    let picked = answers["\(q.id)#\(i)", default: []].contains(o)
                                    Button { toggle(q.id, i, o, multiple: item.multiple) } label: { Label(o, systemImage: picked ? "checkmark.circle.fill" : "circle") }
                                }
                            }
                            Button("Answer") {
                                Task { note = await store.reply(question: q, answers: q.questions.indices.map { Array(answers["\(q.id)#\($0)", default: []]) }, agent: agent) }
                            }.buttonStyle(.borderedProminent)
                        }
                    }
                    Section {
                        if d.cursor != nil { Button("Load earlier") { Task { await store.loadOlder(agent) } }.font(.caption) }
                        ForEach(d.messages) { m in MessageView(message: m).listRowSeparator(.hidden) }
                        ForEach(store.outbox[agent.session?.id ?? ""] ?? []) { p in PendingRow(store: store, item: p).listRowSeparator(.hidden) }
                        Color.clear.frame(height: 1).id("end")
                        if let e = d.error { Meta(e, color: Ink.red) }
                    }
                }
                .listStyle(.plain)
                .accessibilityIdentifier("agent")
                .onChange(of: d.messages.count) { _, _ in withAnimation { proxy.scrollTo("end") } }
            }
            .navigationTitle(agent.title).navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button(store.pinned(agent) ? "Unpin" : "Pin", systemImage: "pin") { store.togglePin(agent.pin, origin: agent.origin) }
                        if agent.busy { Button("Stop", systemImage: "stop.circle", role: .destructive) { Task { note = await store.stop(agent) } } }
                    } label: { Image(systemName: "ellipsis.circle") }.accessibilityIdentifier("agent-menu")
                }
            }
            .safeAreaInset(edge: .bottom) {
                VStack(spacing: 6) {
                    if let note { Meta(note, color: Ink.amber) }
                    Meta("sends to \(store.hostLabel(agent.origin)) · \(agent.session?.id.prefix(14) ?? "no session")").accessibilityIdentifier("send-target")
                    HStack(spacing: 8) {
                        Picker("", selection: $delivery) { Text("Steer").tag("steer"); Text("Queue").tag("queue") }.pickerStyle(.segmented).frame(width: 130)
                        TextField(agent.busy ? "Steer the current turn" : "Message", text: Binding(get: { store.draft(key) }, set: { store.setDraft(key, $0) }), axis: .vertical)
                            .lineLimit(1...5).padding(8).background(Ink.panel, in: RoundedRectangle(cornerRadius: 6)).accessibilityIdentifier("steer-text")
                        Button {
                            let text = store.draft(key).trimmingCharacters(in: .whitespacesAndNewlines)
                            busy = true
                            Task { _ = await store.steer(agent, text: text, delivery: delivery); busy = false }
                        } label: { Image(systemName: "arrow.up.circle.fill").font(.title2) }
                            .disabled(busy || store.draft(key).trimmingCharacters(in: .whitespaces).isEmpty || agent.session == nil).accessibilityIdentifier("steer-send")
                    }
                }.padding(.horizontal, 12).padding(.vertical, 8).background(.bar)
            }
            .task(id: key) { while !Task.isCancelled { await store.load(agent); try? await Task.sleep(nanoseconds: (agent.busy ? 4 : 12) * 1_000_000_000) } }
        } else {
            ContentUnavailableView("Not on any host right now", systemImage: "questionmark.circle", description: Text("The lane may come back after the next refresh."))
        }
    }
    private func reply(_ p: PermissionRequest, _ r: String, _ a: Agent) { Task { note = await store.reply(permission: p, reply: r, agent: a) } }
    private func toggle(_ id: String, _ i: Int, _ o: String, multiple: Bool) {
        let k = "\(id)#\(i)"
        var set = answers[k, default: []]
        if set.contains(o) { set.remove(o) } else { if !multiple { set = [] }; set.insert(o) }
        answers[k] = set
    }
}

/// The Front Desk: one `front-desk` session on the home host. Inputs go in as queue.
struct DeskView: View {
    @Bindable var store: Store
    @State private var busy = false
    var body: some View {
        ScrollViewReader { proxy in
            List {
                if store.desk?.ready != true { Text("Say something to start the desk on \(store.home.map(store.hostLabel) ?? "your host").").foregroundStyle(.secondary) }
                ForEach(store.deskMessages) { m in MessageView(message: m).listRowSeparator(.hidden) }
                ForEach(store.outbox[store.desk?.id ?? ""] ?? []) { p in PendingRow(store: store, item: p).listRowSeparator(.hidden) }
                if store.deskBusy { Meta("desk is thinking", color: Ink.green) }
                Color.clear.frame(height: 1).id("end")
            }
            .listStyle(.plain)
            .onChange(of: store.deskMessages.count) { _, _ in withAnimation { proxy.scrollTo("end") } }
        }
        .accessibilityIdentifier("desk")
        .navigationTitle("Front Desk").navigationBarTitleDisplayMode(.inline)
        .safeAreaInset(edge: .bottom) {
            HStack(spacing: 8) {
                TextField("Ask the desk or start work", text: Binding(get: { store.draft("desk") }, set: { store.setDraft("desk", $0) }), axis: .vertical)
                    .lineLimit(1...5).padding(10).background(Ink.panel, in: RoundedRectangle(cornerRadius: 6)).accessibilityIdentifier("desk-text")
                Button {
                    let text = store.draft("desk").trimmingCharacters(in: .whitespacesAndNewlines)
                    busy = true
                    Task { _ = await store.askDesk(text); busy = false }
                } label: { Image(systemName: "arrow.up.circle.fill").font(.title2) }
                    .disabled(busy || store.draft("desk").trimmingCharacters(in: .whitespaces).isEmpty).accessibilityIdentifier("desk-send")
            }.padding(.horizontal, 12).padding(.vertical, 8).background(.bar)
        }
        .task { while !Task.isCancelled { await store.loadDesk(); try? await Task.sleep(nanoseconds: (store.deskBusy ? 3 : 10) * 1_000_000_000) } }
    }
}
