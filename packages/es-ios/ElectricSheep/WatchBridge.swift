import Foundation
import UIKit
import UserNotifications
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
    private var porter: PorterStatus?
    private var porterCheckedAt: Int64 = 0
    private var transcribes: [String: Bool] = [:]   // origin → has the transcribe route

    func start(_ store: Store) {
        self.store = store
        PorterFollower.shared.store = store
        guard WCSession.isSupported() else { return }
        WCSession.default.delegate = self
        WCSession.default.activate()
        store.onChange = { [weak self] in self?.push() }
        PorterFollower.shared.resume()
    }

    func push() {
        guard let store, WCSession.isSupported(), WCSession.default.activationState == .activated, WCSession.default.isWatchAppInstalled else { return }
        var snap = WatchSnapshot.make(open: store.open, agents: store.filteredAgents, hostLabel: store.hostLabel, costToday: store.costToday.total, link: store.link.rawValue, now: Time.nowMs())
        snap.porter = porter
        try? WCSession.default.updateApplicationContext([WatchWire.snapshotKey: WatchWire.encode(snap)])
        if Time.nowMs() - porterCheckedAt > 60_000 { porterCheckedAt = Time.nowMs(); Task { await self.checkPorter() } }
    }

    /// Whether Porter is reachable through the home host, and whether that host transcribes.
    func checkPorter() async {
        guard let store, let home = store.home else { porter = PorterStatus(reachable: false, canTranscribe: false, host: "", note: "No host paired on the iPhone."); return }
        let relay = PorterRelay(api: store.api(home))
        let label = store.hostLabel(home)
        if transcribes[home] == nil { transcribes[home] = await relay.canTranscribe() }
        do { _ = try await relay.pointer(); porter = PorterStatus(reachable: true, canTranscribe: transcribes[home] ?? false, host: label) }
        catch let f as PorterFailure { porter = PorterStatus(reachable: false, canTranscribe: transcribes[home] ?? false, host: label, note: f.message) }
        catch { porter = PorterStatus(reachable: false, canTranscribe: false, host: label, note: error.localizedDescription) }
        push()
    }

    func run(_ command: WatchCommand, audio: Data? = nil, ext: String = "m4a") async -> WatchReceipt {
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
        case .transcribe:
            receipt = await porterStep(command.id) { relay in
                _ = try await relay.pointer()   // say "Porter isn't reachable" before spending time on the clip
                guard let audio else { throw PorterFailure.transcribeFailed("The clip didn't arrive. Nothing was sent.") }
                let wav = try VoiceClip.wav(from: audio, extension: ext)
                let text = try await relay.transcribe(wav: wav)
                return WatchReceipt(commandID: command.id, ok: true, message: "Heard", text: text)
            }
        case .askDesk:
            // Porter's own session, from the Front Desk pointer: never a new "Desk (phone)".
            receipt = await porterStep(command.id) { relay in
                let ticket = try await relay.ask(command.text ?? "", requestID: command.id, pointer: try await relay.pointer())
                PorterFollower.shared.start(ticket, commandID: command.id)
                return WatchReceipt(commandID: command.id, ok: true, message: "Porter has it")
            }
        }
        if receipt.ok { done[command.id] = receipt }
        push()
        return receipt
    }

    private func porterStep(_ id: String, _ body: (PorterRelay) async throws -> WatchReceipt) async -> WatchReceipt {
        guard let store, let home = store.home else { return WatchReceipt(commandID: id, ok: false, message: PorterFailure.noHost("No host is paired on the iPhone.").message, code: "no-host") }
        do { return try await body(PorterRelay(api: store.api(home))) }
        catch let f as PorterFailure { return WatchReceipt(commandID: id, ok: false, message: f.message, code: f.code) }
        catch { return WatchReceipt(commandID: id, ok: false, message: error.localizedDescription, code: "send-failed") }
    }

    /// Porter's reply to the watch: live when it is listening, else queued for its next wake.
    func deliver(_ reply: WatchReply, live: Bool) {
        let payload = [WatchWire.replyKey: WatchWire.encode(reply)]
        guard WCSession.isSupported(), WCSession.default.activationState == .activated else { return }
        if live && WCSession.default.isReachable {
            WCSession.default.sendMessage(payload, replyHandler: nil) { _ in WCSession.default.transferUserInfo(payload) }
        } else {
            WCSession.default.transferUserInfo(payload)
        }
    }
    var watchReachable: Bool { WCSession.isSupported() && WCSession.default.activationState == .activated && WCSession.default.isReachable }

    nonisolated func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?) { Task { @MainActor in self.push() } }
    nonisolated func sessionDidBecomeInactive(_ session: WCSession) {}
    nonisolated func sessionDidDeactivate(_ session: WCSession) { session.activate() }
    nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any], replyHandler: @escaping ([String: Any]) -> Void) {
        guard let cmd = WatchWire.decode(WatchCommand.self, message[WatchWire.commandKey]) else { return replyHandler([:]) }
        let audio = message[WatchWire.audioKey] as? Data
        // The watch woke this app in the background: keep it running until the step is done.
        Task { @MainActor in
            let task = UIApplication.shared.beginBackgroundTask(withName: "watch-command")
            let r = await self.run(cmd, audio: audio)
            replyHandler([WatchWire.receiptKey: WatchWire.encode(r)])
            UIApplication.shared.endBackgroundTask(task)
        }
    }
    nonisolated func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any] = [:]) {
        guard let cmd = WatchWire.decode(WatchCommand.self, userInfo[WatchWire.commandKey]) else { return }
        Task { @MainActor in
            let r = await self.run(cmd)
            WCSession.default.transferUserInfo([WatchWire.receiptKey: WatchWire.encode(r)])
        }
    }
    /// A clip too big for one message arrives as a file, with its command in the metadata.
    nonisolated func session(_ session: WCSession, didReceive file: WCSessionFile) {
        guard let cmd = WatchWire.decode(WatchCommand.self, file.metadata?[WatchWire.commandKey]), let data = try? Data(contentsOf: file.fileURL) else { return }
        let ext = file.fileURL.pathExtension.isEmpty ? "m4a" : file.fileURL.pathExtension
        Task { @MainActor in
            let r = await self.run(cmd, audio: data, ext: ext)
            WCSession.default.transferUserInfo([WatchWire.receiptKey: WatchWire.encode(r)])
        }
    }
}

/// Follows Porter's session until this request's reply is finished, then hands it to the watch.
/// Tickets are saved, so a reply that finishes while the iPhone app is suspended is found on the
/// next run (background refresh, a later watch command, or opening the app) and also posted as a
/// notification, which the watch mirrors when the iPhone is locked.
@MainActor
final class PorterFollower {
    static let shared = PorterFollower()
    weak var store: Store?
    private let defaults = UserDefaults.standard
    private var running: Set<String> = []
    struct Saved: Codable { var commandID: String; var ticket: PorterTicket }
    static let window: Int64 = 15 * 60_000
    static let interval: Int64 = 1_500

    private var saved: [String: Saved] {
        get { (defaults.data(forKey: "porter.tickets").flatMap { try? JSONDecoder().decode([String: Saved].self, from: $0) }) ?? [:] }
        set { defaults.set(try? JSONEncoder().encode(newValue), forKey: "porter.tickets") }
    }

    func start(_ ticket: PorterTicket, commandID: String) {
        saved[commandID] = Saved(commandID: commandID, ticket: ticket)
        // A reply found after a suspension is posted as a notification: ask once, at the first request.
        Task { _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) }
        follow(commandID, resumed: false)
    }

    /// Tickets left from an earlier run: the iPhone was suspended or relaunched meanwhile.
    func resume() { for id in saved.keys { follow(id, resumed: true) } }

    private func follow(_ commandID: String, resumed: Bool) {
        guard !running.contains(commandID), let entry = saved[commandID], let store else { return }
        running.insert(commandID)
        let api = store.api(entry.ticket.origin)
        Task { @MainActor in
            let task = UIApplication.shared.beginBackgroundTask(withName: "porter-follow")
            defer { UIApplication.shared.endBackgroundTask(task); self.running.remove(commandID) }
            var ticket = entry.ticket
            var suspended = resumed
            var lastPoll = Time.nowMs()
            let relay = PorterRelay(api: api)
            while Time.nowMs() < ticket.sentAt + Self.window {
                let now = Time.nowMs()
                if PorterRules.suspended(lastPoll: lastPoll, now: now, interval: Self.interval) { suspended = true }
                lastPoll = now
                if let text = try? await relay.check(&ticket) {
                    self.finish(commandID, WatchReply(commandID: commandID, text: text, waitedMs: Time.nowMs() - ticket.sentAt), suspended: suspended)
                    return
                }
                try? await Task.sleep(for: .milliseconds(Self.interval))
            }
            self.finish(commandID, WatchReply(commandID: commandID, text: PorterFailure.gaveUp.message, waitedMs: Time.nowMs() - ticket.sentAt, failure: PorterFailure.gaveUp.code), suspended: true)
        }
    }

    private func finish(_ commandID: String, _ reply: WatchReply, suspended: Bool) {
        saved[commandID] = nil
        switch PorterRules.delivery(watchReachable: WatchBridge.shared.watchReachable, iPhoneWasSuspended: suspended) {
        case .live: WatchBridge.shared.deliver(reply, live: true)
        case .queued: WatchBridge.shared.deliver(reply, live: false)
        case .queuedAndNotify:
            WatchBridge.shared.deliver(reply, live: false)
            let c = UNMutableNotificationContent()
            c.title = reply.failure == nil ? "Porter" : "Porter hasn't answered"
            c.body = String(reply.text.prefix(400))
            c.threadIdentifier = "porter"
            c.sound = .default
            c.userInfo = ["porterCommand": commandID]
            UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "porter-\(commandID)", content: c, trigger: nil))
        }
    }
}
