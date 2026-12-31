import Foundation
import WatchConnectivity
import SheepKit

/// The iPhone side of the Watch link. The Watch holds no credentials; it shows the latest
/// snapshot and sends commands that the iPhone runs with its own pairings. Commands carry fixed
/// ids, so a duplicate delivery is the same attention command or the same input.
@MainActor
final class WatchBridge: NSObject, WCSessionDelegate {
    static let shared = WatchBridge()
    private weak var store: Store?
    private var done: [String: WatchReceipt] = [:]

    func start(_ store: Store) {
        self.store = store
        guard WCSession.isSupported() else { return }
        WCSession.default.delegate = self
        WCSession.default.activate()
        store.onChange = { [weak self] in self?.push() }
    }

    func push() {
        guard let store, WCSession.isSupported(), WCSession.default.activationState == .activated, WCSession.default.isWatchAppInstalled else { return }
        let snap = WatchSnapshot.make(open: store.open, agents: store.filteredAgents, hostLabel: store.hostLabel, costToday: store.costToday.total, link: store.link.rawValue, now: Time.nowMs())
        try? WCSession.default.updateApplicationContext([WatchWire.snapshotKey: WatchWire.encode(snap)])
    }

    func run(_ command: WatchCommand) async -> WatchReceipt {
        if let seen = done[command.id] { return seen }
        guard let store else { return WatchReceipt(commandID: command.id, ok: false, message: "iPhone app not ready") }
        let receipt: WatchReceipt
        switch command.kind {
        case .answer, .snooze:
            guard let key = command.recordKey, let record = store.record(key) else { receipt = WatchReceipt(commandID: command.id, ok: false, message: "That decision is no longer open"); break }
            let error = command.kind == .answer
                ? await store.act(record) { try await $0.answer(record, text: command.text ?? "", choice: command.choice, commandID: command.id) }
                : await store.act(record) { try await $0.snooze(record, until: Time.nowMs() + 3_600_000) }
            receipt = WatchReceipt(commandID: command.id, ok: error == nil, message: error ?? (command.kind == .answer ? "Sent to the agent" : "Snoozed for an hour"))
        case .askDesk:
            let p = await store.askDesk(command.text ?? "", requestID: command.id)
            receipt = WatchReceipt(commandID: command.id, ok: p?.state == .accepted, message: p?.state == .accepted ? "The desk has it" : p?.error ?? "The desk is not ready")
        }
        if receipt.ok { done[command.id] = receipt }
        push()
        return receipt
    }

    nonisolated func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?) { Task { @MainActor in self.push() } }
    nonisolated func sessionDidBecomeInactive(_ session: WCSession) {}
    nonisolated func sessionDidDeactivate(_ session: WCSession) { session.activate() }
    nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any], replyHandler: @escaping ([String: Any]) -> Void) {
        guard let cmd = WatchWire.decode(WatchCommand.self, message[WatchWire.commandKey]) else { return replyHandler([:]) }
        Task { @MainActor in let r = await self.run(cmd); replyHandler([WatchWire.receiptKey: WatchWire.encode(r)]) }
    }
    nonisolated func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any] = [:]) {
        guard let cmd = WatchWire.decode(WatchCommand.self, userInfo[WatchWire.commandKey]) else { return }
        Task { @MainActor in
            let r = await self.run(cmd)
            WCSession.default.transferUserInfo([WatchWire.receiptKey: WatchWire.encode(r)])
        }
    }
}
