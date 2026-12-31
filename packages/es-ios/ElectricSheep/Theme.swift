import SwiftUI
import SheepKit

/// Desk's grammar on iOS: rows not cards, one colour per meaning (amber = needs you, red =
/// blocked, green = working, violet = parked, blue = the desk / your words), black behind it all.
enum Ink {
    static let amber = Color(red: 1.0, green: 0.72, blue: 0.24)
    static let red = Color(red: 1.0, green: 0.36, blue: 0.36)
    static let green = Color(red: 0.36, green: 0.86, blue: 0.52)
    static let violet = Color(red: 0.70, green: 0.56, blue: 1.0)
    static let blue = Color(red: 0.45, green: 0.68, blue: 1.0)
    static let muted = Color.secondary
    static let panel = Color(white: 0.09)

    static func status(_ s: String) -> Color {
        switch s {
        case "busy", "retry": return green
        case "parked": return violet
        case "starting", "needs": return amber
        case "error", "failed", "blocker": return red
        default: return Color(white: 0.4)
        }
    }
}

struct StatusDot: View {
    var status: String
    var size: CGFloat = 8
    var body: some View {
        Circle().fill(Ink.status(status)).frame(width: size, height: size)
            .overlay(Circle().stroke(Ink.status(status).opacity(0.35), lineWidth: status == "busy" ? 3 : 0).scaleEffect(1.6))
            .accessibilityHidden(true)
    }
}

/// Mono uppercase metadata, the Label style of Desk.
struct Meta: View {
    var text: String
    var color: Color = Ink.muted
    init(_ text: String, color: Color = Ink.muted) { self.text = text; self.color = color }
    var body: some View { Text(text.uppercased()).font(.caption2.monospaced()).foregroundStyle(color).lineLimit(1) }
}

struct HostBadge: View {
    let store: Store
    let origin: String
    var body: some View {
        if let symbol = store.hostSymbol(origin) { Image(systemName: symbol).font(.caption2).foregroundStyle(Ink.muted).accessibilityLabel("on \(store.hostLabel(origin))") }
    }
}

struct AttentionRow: View {
    let store: Store
    let record: AttentionRecord
    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            RoundedRectangle(cornerRadius: 1).fill(record.blocker ? Ink.red : Ink.amber).frame(width: 3)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) { HostBadge(store: store, origin: record.origin); Text(record.title).font(.body).lineLimit(2) }
                Meta([record.blocker ? "blocker" : record.kind, record.options.isEmpty ? nil : "\(record.options.count) options", store.multiHost ? store.hostLabel(record.origin) : nil, [record.editspace, record.lane].compactMap { $0 }.joined(separator: "/")].compactMap { $0 }.joined(separator: " · "))
            }
            Spacer(minLength: 4)
            Meta(Time.age(now: store.now, at: record.updatedAt))
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("attention-\(record.id)")
    }
}

struct AgentRow: View {
    let store: Store
    let agent: Agent
    var body: some View {
        HStack(spacing: 12) {
            StatusDot(status: agent.status)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) { HostBadge(store: store, origin: agent.origin); Text(agent.title).lineLimit(1) }
                Meta([agent.laneLabel, agent.editspace, store.multiHost ? store.hostLabel(agent.origin) : nil].compactMap { $0 }.joined(separator: " · "))
                if !agent.activity.isEmpty { Text(agent.activity).font(.footnote).foregroundStyle(.secondary).lineLimit(1) }
            }
            Spacer(minLength: 4)
            Meta(agent.busy ? "busy" : Time.age(now: store.now, at: agent.activityAt), color: agent.busy ? Ink.green : Ink.muted)
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(agent.title), \(agent.lane.isEmpty ? agent.editspace : agent.lane), \(agent.status)")
        .accessibilityIdentifier("agent-\(agent.key)")
    }
}

struct SurfaceRow: View {
    let store: Store
    let surface: Surface
    var body: some View {
        HStack(spacing: 12) {
            StatusDot(status: surface.health.state == "ok" ? "busy" : ["error", "unreachable"].contains(surface.health.state) ? "error" : "idle")
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    HostBadge(store: store, origin: surface.origin)
                    Text(surface.title).lineLimit(1)
                    if surface.unseen { Text("NEW").font(.caption2.bold()).padding(.horizontal, 5).background(Ink.amber, in: Capsule()).foregroundStyle(.black) }
                }
                Meta([store.multiHost ? store.hostLabel(surface.origin) : nil, surface.owner, surface.purpose, surface.health.state == "ok" ? nil : (surface.health.detail ?? surface.health.state)].compactMap { $0 }.joined(separator: " · "))
            }
            Spacer(minLength: 4)
            Meta(Time.age(now: store.now, at: surface.updatedAt))
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("surface-\(surface.id)")
    }
}

/// Front Desk is one tap from every tab.
struct FrontDeskButton: View {
    var body: some View {
        NavigationLink(value: Route.desk) { Label("Front Desk", systemImage: "bubble.left.and.text.bubble.right") }
            .accessibilityIdentifier("open-desk")
    }
}

enum Route: Hashable { case agent(String), desk, reports, report(String), hosts }

extension View {
    func sheepRoutes(_ store: Store) -> some View {
        navigationDestination(for: Route.self) { route in
            switch route {
            case .agent(let key): AgentView(store: store, key: key)
            case .desk: DeskView(store: store)
            case .reports: ReportsView(store: store)
            case .report(let key): ReportView(store: store, key: key)
            case .hosts: HostsView(store: store)
            }
        }
    }
}
