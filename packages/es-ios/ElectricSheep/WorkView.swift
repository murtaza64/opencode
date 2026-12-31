import SwiftUI
import SheepKit

/// The glance: pulse, what needs you, pinned, who is working, reports, what was decided.
struct WorkView: View {
    @Bindable var store: Store
    var showDecisions: () -> Void
    @State private var selected: AttentionRecord?

    var body: some View {
        List {
            Section { Pulse(store: store) }.listRowBackground(Color.clear)
            if store.editspaces.count > 1 { Section { ProjectChips(store: store) }.listRowBackground(Color.clear).listRowInsets(EdgeInsets()) }
            Section {
                if store.open.isEmpty { Text("Nothing waiting on you.").foregroundStyle(.secondary) }
                ForEach(store.open.prefix(3)) { r in Button { selected = r } label: { AttentionRow(store: store, record: r) }.buttonStyle(.plain) }
            } header: {
                HStack { Text("Needs you"); Spacer(); if store.open.count > 3 { Button("All \(store.open.count)", action: showDecisions).font(.caption) } }
            }
            let pinned = store.pinnedAgents
            if !pinned.isEmpty {
                Section("Pinned") {
                    ForEach(Array(pinned.enumerated()), id: \.offset) { _, item in
                        if let a = item.agent { NavigationLink(value: Route.agent(a.key)) { AgentRow(store: store, agent: a) } }
                        else { HStack { StatusDot(status: "unknown"); Text(item.pin.lane ?? item.pin.sessionID ?? "").foregroundStyle(.secondary); Spacer(); Meta("not on \(store.hostLabel(item.origin)) right now") } }
                    }
                }
            }
            let working = store.filteredAgents.filter(\.busy)
            if !working.isEmpty {
                Section("Working now · \(working.count)") { ForEach(working) { a in NavigationLink(value: Route.agent(a.key)) { AgentRow(store: store, agent: a) } } }
            }
            let reports = store.surfaces
            if !reports.isEmpty {
                Section {
                    ForEach(reports.prefix(4)) { s in NavigationLink(value: Route.report(s.key)) { SurfaceRow(store: store, surface: s) } }
                } header: { HStack { Text("Reports"); Spacer(); NavigationLink("All \(reports.count)", value: Route.reports).font(.caption).accessibilityIdentifier("all-reports") } }
            }
            let decided = store.history.prefix(3)
            if !decided.isEmpty {
                Section("Decided") {
                    ForEach(Array(decided)) { r in
                        Button { selected = r } label: {
                            HStack { StatusDot(status: r.deliveryState == "handled" ? "busy" : "idle"); Text(r.title).lineLimit(1); Spacer(); Meta(r.outcome ?? r.status) }
                        }.buttonStyle(.plain)
                    }
                }
            }
        }
        .accessibilityIdentifier("work")
        .refreshable { await store.refresh() }
        .navigationTitle("Work")
        .toolbar {
            ToolbarItem(placement: .topBarLeading) { LinkStatus(store: store) }
            ToolbarItem(placement: .topBarTrailing) { FrontDeskButton() }
        }
        .safeAreaInset(edge: .bottom) { DeskComposer(store: store) }
        .sheet(item: $selected) { r in DecisionSheet(store: store, record: r) }
    }
}

struct Pulse: View {
    let store: Store
    var body: some View {
        let open = store.open
        let blocked = open.filter(\.blocker).count
        let cost = store.costToday
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline, spacing: 18) {
                Stat(value: "\(store.filteredAgents.filter(\.busy).count)", label: "working", color: Ink.green)
                Stat(value: "\(open.count)", label: "need you", color: open.isEmpty ? .secondary : Ink.amber)
                if blocked > 0 { Stat(value: "\(blocked)", label: "blocked", color: Ink.red) }
                Stat(value: String(format: "$%.2f", cost.total) + (cost.partial ? "+" : ""), label: store.multiHost ? "today · \(store.origins.count) hosts" : "today", color: .secondary)
            }
            if store.multiHost {
                ForEach(store.fleet) { h in
                    HStack(spacing: 8) {
                        StatusDot(status: h.reach == .ok ? "idle" : h.reach == .unknown ? "unknown" : "error", size: 6)
                        if let s = Hosts.symbol(h.verifiedID) { Image(systemName: s).font(.caption2) }
                        Meta(h.label, color: h.reach == .ok ? .primary : .secondary)
                        Spacer()
                        Meta(h.reach == .ok ? "seen \(Time.age(now: store.now, at: h.lastSeen))" : h.reach.rawValue, color: h.reach == .ok ? .secondary : Ink.amber)
                    }
                    .accessibilityElement(children: .combine).accessibilityLabel("host \(h.label), \(h.reach.rawValue)")
                }
                if cost.partial { Meta("cost is a floor: a host did not answer", color: Ink.amber) }
            }
        }
    }
}

struct Stat: View {
    let value: String, label: String, color: Color
    var body: some View { VStack(alignment: .leading, spacing: 2) { Text(value).font(.title2.bold().monospacedDigit()).foregroundStyle(color); Meta(label) }.accessibilityElement(children: .combine) }
}

struct ProjectChips: View {
    let store: Store
    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                Chip(text: "All", selected: store.filter.isEmpty) { store.setFilter([]) }
                ForEach(store.editspaces, id: \.self) { es in
                    let n = store.origins.flatMap { store.hosts[$0]?.open ?? [] }.filter { $0.editspace == es }.count
                    Chip(text: n > 0 ? "\(es) · \(n)" : es, selected: store.filter.contains(es)) {
                        store.setFilter(store.filter.contains(es) ? store.filter.subtracting([es]) : store.filter.union([es]))
                    }
                }
            }.padding(.horizontal, 16).padding(.vertical, 6)
        }
    }
}

struct Chip: View {
    let text: String, selected: Bool, action: () -> Void
    var body: some View {
        Button(action: action) { Text(text).font(.subheadline).padding(.horizontal, 12).padding(.vertical, 6).background(selected ? Color.primary : Ink.panel, in: RoundedRectangle(cornerRadius: 3)).foregroundStyle(selected ? Color.black : Color.primary) }
            .buttonStyle(.plain).accessibilityAddTraits(selected ? .isSelected : [])
    }
}

/// Ask the desk or start work, from Work.
struct DeskComposer: View {
    @Bindable var store: Store
    @State private var sending = false
    @State private var go = false
    var body: some View {
        HStack(spacing: 8) {
            TextField(store.deskBusy ? "Desk is thinking… add to it" : "Ask the desk or start work", text: Binding(get: { store.draft("desk") }, set: { store.setDraft("desk", $0) }), axis: .vertical)
                .lineLimit(1...4).padding(10).background(Ink.panel, in: RoundedRectangle(cornerRadius: 6)).accessibilityIdentifier("composer")
            Button {
                let text = store.draft("desk").trimmingCharacters(in: .whitespacesAndNewlines)
                sending = true
                Task { if await store.askDesk(text) != nil { go = true }; sending = false }
            } label: { Image(systemName: "arrow.up.circle.fill").font(.title2) }
                .disabled(store.draft("desk").trimmingCharacters(in: .whitespaces).isEmpty || sending).accessibilityIdentifier("send").accessibilityLabel("Send to the desk")
        }
        .padding(.horizontal, 12).padding(.vertical, 8).background(.bar)
        .navigationDestination(isPresented: $go) { DeskView(store: store) }
    }
}
