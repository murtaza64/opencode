#if DEBUG
import Foundation
import SheepKit

/// Debug only: the watch talks to a fixture gateway itself (launch arguments `-sheep.origin`,
/// `-sheep.code`), running the same PorterRelay the iPhone runs, so the simulator can show every
/// state without a paired iPhone. Release builds always go through the iPhone.
@MainActor
@Observable
final class DirectLink: PorterLink {
    @ObservationIgnored let relay: PorterRelay
    @ObservationIgnored let code: String
    @ObservationIgnored let label: String
    var status: PorterStatus?
    @ObservationIgnored var onReply: ((WatchReply) -> Void)?
    @ObservationIgnored private var asked: Set<String> = []

    init(origin: String, code: String, label: String) {
        relay = PorterRelay(api: Api(Gateway(origin: origin, credentials: MemoryCredentials())))
        self.code = code; self.label = label
    }

    static func fromLaunchArguments() -> DirectLink? {
        let d = UserDefaults.standard
        guard let origin = d.string(forKey: "sheep.origin"), let code = d.string(forKey: "sheep.code") else { return nil }
        return DirectLink(origin: origin, code: code, label: d.string(forKey: "sheep.label") ?? "Ygnium")
    }

    func refresh() async {
        if !relay.api.gateway.paired { _ = try? await relay.api.gateway.pair(code: code) }
        let can = await relay.canTranscribe()
        do { _ = try await relay.pointer(); status = PorterStatus(reachable: true, canTranscribe: can, host: label) }
        catch let f as PorterFailure { status = PorterStatus(reachable: false, canTranscribe: can, host: label, note: f.message) }
        catch { status = PorterStatus(reachable: false, canTranscribe: false, host: label, note: "\(error)") }
    }

    private func step(_ id: String, _ body: () async throws -> WatchReceipt) async -> WatchReceipt {
        do { return try await body() }
        catch let f as PorterFailure { return WatchReceipt(commandID: id, ok: false, message: f.message, code: f.code) }
        catch GatewayError.network(let why) { return WatchReceipt(commandID: id, ok: false, message: PorterFailure.noHost(why).message, code: "no-host") }
        catch { return WatchReceipt(commandID: id, ok: false, message: "\(error)", code: "send-failed") }
    }

    func transcribe(id: String, clip: URL) async -> WatchReceipt {
        await step(id) {
            _ = try await relay.pointer()
            let text = try await relay.transcribe(wav: try VoiceClip.wav(from: clip))
            return WatchReceipt(commandID: id, ok: true, message: "Heard", text: text)
        }
    }

    func ask(id: String, text: String) async -> WatchReceipt {
        guard !asked.contains(id) else { return WatchReceipt(commandID: id, ok: true, message: "Porter has it") }
        return await step(id) {
            let ticket = try await relay.ask(text, requestID: id, pointer: try await relay.pointer())
            asked.insert(id)
            let relay = self.relay
            Task { @MainActor in
                do {
                    let reply = try await relay.follow(ticket, interval: .milliseconds(700), deadline: ticket.sentAt + 15 * 60_000)
                    self.onReply?(WatchReply(commandID: id, text: reply.text, waitedMs: reply.waitedMs))
                } catch {
                    self.onReply?(WatchReply(commandID: id, text: PorterFailure.gaveUp.message, waitedMs: Time.nowMs() - ticket.sentAt, failure: PorterFailure.gaveUp.code))
                }
            }
            return WatchReceipt(commandID: id, ok: true, message: "Porter has it")
        }
    }
}
#endif
