import SwiftUI
import WatchConnectivity
import SheepKit

@main
struct SheepWatchApp: App {
    @State private var store = WatchStore()
    var body: some Scene { WindowGroup { WatchHome(store: store) } }
}

/// The Watch shows the iPhone's latest snapshot and asks the iPhone to act. Commands go as a
/// live message when the iPhone is reachable, else queued (transferUserInfo) and confirmed later.
@MainActor @Observable
final class WatchStore: NSObject, WCSessionDelegate {
    var snapshot = WatchSnapshot()
    var receipts: [String: WatchReceipt] = [:]
    var queued: Set<String> = []
    var reachable = false

    override init() {
        super.init()
        if let data = UserDefaults.standard.data(forKey: "snapshot"), let s = try? JSONDecoder().decode(WatchSnapshot.self, from: data) { snapshot = s }
        guard WCSession.isSupported() else { return }
        WCSession.default.delegate = self
        WCSession.default.activate()
    }

    func send(_ command: WatchCommand) {
        let payload = [WatchWire.commandKey: WatchWire.encode(command)]
        if WCSession.default.isReachable {
            WCSession.default.sendMessage(payload, replyHandler: { reply in
                let r = WatchWire.decode(WatchReceipt.self, reply[WatchWire.receiptKey])
                Task { @MainActor in if let r { self.receipts[r.commandID] = r } }
            }, errorHandler: { _ in
                // Lost on the way: queue the same command (same id), so it can never run twice.
                WCSession.default.transferUserInfo(payload)
                Task { @MainActor in self.queued.insert(command.id) }
            })
        } else {
            WCSession.default.transferUserInfo(payload)
            queued.insert(command.id)
        }
    }

    private func apply(_ context: [String: Any]) {
        guard let s = WatchWire.decode(WatchSnapshot.self, context[WatchWire.snapshotKey]) else { return }
        snapshot = s
        UserDefaults.standard.set(WatchWire.encode(s), forKey: "snapshot")
    }

    nonisolated func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?) {
        let context = session.receivedApplicationContext
        let reachable = session.isReachable
        Task { @MainActor in self.apply(context); self.reachable = reachable }
    }
    nonisolated func sessionReachabilityDidChange(_ session: WCSession) { let r = session.isReachable; Task { @MainActor in self.reachable = r } }
    nonisolated func session(_ session: WCSession, didReceiveApplicationContext context: [String: Any]) { Task { @MainActor in self.apply(context) } }
    nonisolated func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any] = [:]) {
        guard let r = WatchWire.decode(WatchReceipt.self, userInfo[WatchWire.receiptKey]) else { return }
        Task { @MainActor in self.receipts[r.commandID] = r; self.queued.remove(r.commandID) }
    }
}

enum WInk {
    static let amber = Color(red: 1.0, green: 0.72, blue: 0.24), red = Color(red: 1.0, green: 0.36, blue: 0.36), green = Color(red: 0.36, green: 0.86, blue: 0.52), blue = Color(red: 0.45, green: 0.68, blue: 1.0)
}

struct WatchHome: View {
    @Bindable var store: WatchStore
    var body: some View {
        let s = store.snapshot
        NavigationStack {
            List {
                Section {
                    HStack(spacing: 12) {
                        VStack(alignment: .leading) { Text("\(s.decisions.count)").font(.title3.bold()).foregroundStyle(s.decisions.isEmpty ? .secondary : WInk.amber); Text("need you").font(.caption2) }
                        VStack(alignment: .leading) { Text("\(s.working.count)").font(.title3.bold()).foregroundStyle(WInk.green); Text("working").font(.caption2) }
                        if s.blocked > 0 { VStack(alignment: .leading) { Text("\(s.blocked)").font(.title3.bold()).foregroundStyle(WInk.red); Text("blocked").font(.caption2) } }
                    }
                    Text(status(s)).font(.caption2).foregroundStyle(s.link == "online" ? Color.secondary : WInk.amber)
                }
                Section("Needs you") {
                    if s.decisions.isEmpty { Text("Nothing waiting on you.").font(.footnote).foregroundStyle(.secondary) }
                    ForEach(s.decisions) { d in
                        NavigationLink(value: d.id) {
                            HStack(alignment: .top, spacing: 6) {
                                RoundedRectangle(cornerRadius: 1).fill(d.kind == "blocker" ? WInk.red : WInk.amber).frame(width: 3)
                                VStack(alignment: .leading, spacing: 2) { Text(d.title).font(.footnote).lineLimit(3); Text([d.host, d.editspace].joined(separator: " · ")).font(.caption2).foregroundStyle(.secondary) }
                            }
                        }
                    }
                }
                if !s.working.isEmpty {
                    Section("Working") {
                        ForEach(s.working) { w in VStack(alignment: .leading, spacing: 2) { Text(w.title).font(.footnote).lineLimit(2); Text(w.activity.isEmpty ? w.host : w.activity).font(.caption2).foregroundStyle(.secondary).lineLimit(2) } }
                    }
                }
                Section { NavigationLink("Ask the desk") { AskDesk(store: store) } }
            }
            .navigationTitle("Sheep")
            .navigationDestination(for: String.self) { id in
                if let d = store.snapshot.decisions.first(where: { $0.id == id }) { DecisionDetail(store: store, decision: d) }
                else { Text("Decided elsewhere.").foregroundStyle(.secondary) }
            }
        }
    }
    private func status(_ s: WatchSnapshot) -> String {
        if s.updatedAt == 0 { return "Open Electric Sheep on your iPhone to pair." }
        let mins = max(0, (Time.nowMs() - s.updatedAt) / 60_000)
        return (s.link == "online" ? "" : "\(s.link) · ") + (mins == 0 ? "updated now" : "updated \(mins)m ago") + String(format: " · $%.2f today", s.costToday)
    }
}

struct DecisionDetail: View {
    let store: WatchStore
    let decision: WatchSnapshot.Decision
    @State private var sent: String?
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 8) {
                Text(decision.kind == "blocker" ? "BLOCKER" : "DECISION").font(.caption2.monospaced()).foregroundStyle(decision.kind == "blocker" ? WInk.red : WInk.amber)
                Text(decision.title).font(.headline)
                if !decision.context.isEmpty { Text(decision.context).font(.caption).foregroundStyle(.secondary).lineLimit(8) }
                if let sent { CommandState(store: store, id: sent) }
                else {
                    ForEach(decision.options) { o in
                        Button { send(.init(kind: .answer, recordKey: decision.id, choice: o.id)) } label: {
                            VStack(alignment: .leading) { Text(o.label).font(.footnote); if o.recommended { Text("recommended").font(.caption2).foregroundStyle(WInk.blue) } }.frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                    if decision.options.isEmpty { Text("Answer this one on the iPhone: it needs typed input.").font(.caption2).foregroundStyle(.secondary) }
                    Button("Snooze 1h") { send(.init(kind: .snooze, recordKey: decision.id)) }.foregroundStyle(.secondary)
                }
            }
        }
        .navigationTitle(decision.host)
    }
    private func send(_ c: WatchCommand) { store.send(c); sent = c.id }
}

struct CommandState: View {
    let store: WatchStore
    let id: String
    var body: some View {
        if let r = store.receipts[id] { Label(r.message, systemImage: r.ok ? "checkmark.circle" : "exclamationmark.triangle").font(.footnote).foregroundStyle(r.ok ? WInk.green : WInk.red) }
        else if store.queued.contains(id) { Label("Queued for your iPhone", systemImage: "clock").font(.footnote).foregroundStyle(WInk.amber) }
        else { ProgressView("Sending…") }
    }
}

/// Dictate or scribble a line to the Front Desk; it goes through the iPhone as a queued input.
struct AskDesk: View {
    let store: WatchStore
    @State private var text = ""
    @State private var sent: String?
    var body: some View {
        VStack(spacing: 8) {
            if let sent { CommandState(store: store, id: sent); Button("Ask again") { self.sent = nil; text = "" } }
            else {
                TextField("Ask the desk", text: $text)
                Button("Send") { let c = WatchCommand(kind: .askDesk, text: text); store.send(c); sent = c.id }.disabled(text.trimmingCharacters(in: .whitespaces).isEmpty).tint(WInk.blue)
            }
        }
        .navigationTitle("Desk")
    }
}
