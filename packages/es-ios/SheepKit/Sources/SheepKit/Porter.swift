import Foundation

/// Press and talk: one spoken request to Porter, this host's Front Desk session.
/// The desk is whatever `GET /es/api/frontdesk/pointer` names; nothing here creates a session.
public struct PorterPointer: Codable, Equatable, Sendable {
    public var session, directory: String
    public var revision: Int
    public init(session: String, directory: String, revision: Int) { self.session = session; self.directory = directory; self.revision = revision }
    /// nil when the host has no desk (`none`), or the document is not a pointer.
    public init?(_ j: JSON) {
        guard j["none"].bool != true, let s = j["session"].string, let d = j["directory"].string, !s.isEmpty, !d.isEmpty else { return nil }
        self.init(session: s, directory: d, revision: j["revision"].int ?? 0)
    }
}

public enum PorterFailure: Error, Equatable, Sendable {
    case noHost(String)            // nothing paired, or the host does not answer
    case noPorter(String)          // the host answers but names no desk
    case transcribeUnavailable     // the host has no /__es/voice/transcribe (or no whisper)
    case transcribeFailed(String)  // the host has it, but this clip failed (empty, busy, too long)
    case sendFailed(String)
    case gaveUp                    // no reply within the follow window
    case unknownDelivery(String)   // sent, the answer was lost, and no route can say whether it arrived

    public var message: String {
        switch self {
        case .noHost(let why): return "Can't reach your host. \(why)"
        case .noPorter(let why): return "Porter isn't reachable. \(why)"
        case .transcribeUnavailable: return "This host can't transcribe, so the watch's own dictation is used."
        case .transcribeFailed(let why): return why
        case .sendFailed(let why): return "Couldn't send to Porter. \(why)"
        case .gaveUp: return "Porter hasn't answered yet. The reply will be in the Front Desk."
        case .unknownDelivery(let why): return "Porter may or may not have it. Not resending. \(why)"
        }
    }
    public var code: String {
        switch self {
        case .noHost: return "no-host"
        case .noPorter: return "no-porter"
        case .transcribeUnavailable: return "transcribe-unavailable"
        case .transcribeFailed: return "transcribe-failed"
        case .sendFailed: return "send-failed"
        case .gaveUp: return "gave-up"
        case .unknownDelivery: return "unknown-delivery"
        }
    }
    public init(code: String, message: String) {
        switch code {
        case "no-host": self = .noHost(message)
        case "no-porter": self = .noPorter(message)
        case "transcribe-unavailable": self = .transcribeUnavailable
        case "transcribe-failed": self = .transcribeFailed(message)
        case "gave-up": self = .gaveUp
        case "unknown-delivery": self = .unknownDelivery(message)
        default: self = .sendFailed(message)
        }
    }
}

/// One request in flight: enough to find its reply after a relaunch.
public struct PorterTicket: Codable, Equatable, Sendable {
    public var requestID, origin, session, directory, text: String
    public var messageID: String?
    public var sentAt: Int64
    public init(requestID: String, origin: String, session: String, directory: String, text: String, messageID: String? = nil, sentAt: Int64) {
        self.requestID = requestID; self.origin = origin; self.session = session; self.directory = directory; self.text = text; self.messageID = messageID; self.sentAt = sentAt
    }
}

public struct PorterReply: Codable, Equatable, Sendable {
    public var requestID, text: String
    public var waitedMs: Int64
    public init(requestID: String, text: String, waitedMs: Int64) { self.requestID = requestID; self.text = text; self.waitedMs = waitedMs }
    public var waitedSeconds: Int { Int((Double(waitedMs) / 1000).rounded()) }
}

public enum PorterRules {
    /// The user message this request became: the receipt's messageID once Core admits it.
    public static func messageID(_ ticket: PorterTicket, receipts: [InputReceipt]) -> String? {
        ticket.messageID ?? receipts.first { $0.requestID == ticket.requestID }?.messageID
    }

    /// This request's reply, once it is finished. Only assistant messages whose parentID is this
    /// request's user message count, so another request's reply is never taken for this one.
    /// A step that ended in tool calls is not the end; a missing `finish` counts only when Porter is idle.
    public static func reply(_ ticket: PorterTicket, messageID: String?, messages: [Message], idle: Bool) -> String? {
        guard let messageID else { return nil }
        let ours = messages.filter { $0.info.role == "assistant" && $0.info.parentID == messageID }.sorted { $0.info.created < $1.info.created }
        guard let last = ours.last, last.info.completed != nil else { return nil }
        if let finish = last.info.finish { guard finish != "tool-calls" && finish != "unknown" else { return nil } } else if !idle { return nil }
        let text = ours.map(\.text).filter { !$0.isEmpty }.joined(separator: "\n\n")
        return text.isEmpty ? nil : text
    }

    /// How a finished reply reaches the wrist. The iPhone relays it to the watch either way; a reply
    /// found after the iPhone was suspended (or relaunched) also becomes a notification.
    public enum Delivery: Equatable, Sendable { case live, queued, queuedAndNotify }
    public static func delivery(watchReachable: Bool, iPhoneWasSuspended: Bool) -> Delivery {
        if iPhoneWasSuspended { return .queuedAndNotify }
        return watchReachable ? .live : .queued
    }

    /// A gap between polls this long means the iPhone app was not running in between.
    public static func suspended(lastPoll: Int64, now: Int64, interval: Int64) -> Bool { now - lastPoll > interval * 3 + 10_000 }
}

/// The host side of press and talk, used by the iPhone (and by the watch's Debug direct mode).
public struct PorterRelay: Sendable {
    public let api: Api
    public init(api: Api) { self.api = api }
    var gateway: Gateway { api.gateway }

    public func pointer() async throws -> PorterPointer {
        let j: JSON
        do { j = try await gateway.get("/es/api/frontdesk/pointer") }
        catch GatewayError.network(let why) { throw PorterFailure.noHost(why) }
        catch GatewayError.pairingRequired { throw PorterFailure.noHost("This phone needs pairing again.") }
        catch GatewayError.untrustedKey { throw PorterFailure.noHost("The home address answered with a different key.") }
        catch GatewayError.accessRequired { throw PorterFailure.noHost("Cloudflare Access refused the request.") }
        catch GatewayError.http(let code, _) where code == 404 { throw PorterFailure.noPorter("This host has no Front Desk pointer.") }
        catch GatewayError.http(let code, _) { throw PorterFailure.noPorter("The Front Desk pointer answered \(code).") }
        catch { throw PorterFailure.noPorter("The Front Desk pointer is unreadable.") }
        guard let p = PorterPointer(j) else { throw PorterFailure.noPorter("This host has no Front Desk yet.") }
        return p
    }

    /// GET on the upload route: 405 means it exists (POST only), 404 means this gateway has none.
    public func canTranscribe() async -> Bool {
        guard let r = try? gateway.makeRequest("GET", "/__es/voice/transcribe"), let (_, http) = try? await gateway.send(r) else { return false }
        return http.statusCode == 405
    }

    public func transcribe(wav: Data) async throws -> String {
        let r = try gateway.makeRequest("POST", "/__es/voice/transcribe", body: wav, contentType: "audio/wav")
        let data: Data, http: HTTPURLResponse
        do { (data, http) = try await gateway.send(r) }
        catch GatewayError.network(let why) { throw PorterFailure.noHost(why) }
        catch GatewayError.pairingRequired { throw PorterFailure.noHost("This phone needs pairing again.") }
        catch GatewayError.untrustedKey { throw PorterFailure.noHost("The home address answered with a different key.") }
        if http.statusCode == 404 { throw PorterFailure.transcribeUnavailable }
        let j = (try? JSON.parse(data)) ?? .null
        if j["ok"].bool == true, let text = j["text"].string?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty { return text }
        if j["code"].string == "unavailable" { throw PorterFailure.transcribeUnavailable }
        if j["code"].string == "empty" { throw PorterFailure.transcribeFailed("Didn't catch that. Nothing was sent.") }
        throw PorterFailure.transcribeFailed(j["message"].string ?? "Couldn't transcribe (\(http.statusCode)). Nothing was sent.")
    }

    /// Sends once. If the answer is lost (route dropped after the bytes went out, or a 5xx), looks
    /// for this request id's receipt on whichever route answers now. Found: done. Known absent:
    /// one resend with the same id (Core dedups by requestID too). Unknowable: `unknownDelivery`,
    /// nothing resent.
    public func ask(_ text: String, requestID: String, pointer: PorterPointer, now: Int64 = Time.nowMs()) async throws -> PorterTicket {
        var ticket = PorterTicket(requestID: requestID, origin: gateway.origin, session: pointer.session, directory: pointer.directory, text: text, sentAt: now)
        for attempt in 0..<2 {
            let lost: String
            do {
                let receipt = try await api.input(pointer.session, directory: pointer.directory, text: text, delivery: "queue", requestID: requestID)
                ticket.messageID = receipt.messageID
                return ticket
            } catch GatewayError.uncertain(let why) { lost = why }
            catch GatewayError.http(let code, let body) where code >= 500 { lost = "HTTP \(code) \(body.prefix(80))" }
            catch GatewayError.network(let why) { throw PorterFailure.noHost("\(why) Nothing was sent.") }
            catch GatewayError.untrustedKey { throw PorterFailure.noHost("The home address answered with a different key. Nothing was sent.") }
            catch GatewayError.pairingRequired { throw PorterFailure.noHost("This phone needs pairing again. Nothing was sent.") }
            catch GatewayError.accessRequired { throw PorterFailure.noHost("Cloudflare Access refused the request. Nothing was sent.") }
            catch { throw PorterFailure.sendFailed((error as? GatewayError).map { "\($0)" } ?? error.localizedDescription) }
            let receipts: [InputReceipt]
            do { receipts = try await api.receipts(pointer.session, directory: pointer.directory) }
            catch { throw PorterFailure.unknownDelivery("The answer was lost (\(lost)) and the host can't be asked now.") }
            if let landed = receipts.first(where: { $0.requestID == requestID }) {
                ticket.messageID = landed.messageID
                return ticket
            }
            if attempt == 1 { throw PorterFailure.sendFailed("The host has no record of it after two tries (\(lost)).") }
        }
        throw PorterFailure.sendFailed("unreachable")
    }

    /// One look for this request's reply.
    public func check(_ ticket: inout PorterTicket) async throws -> String? {
        if ticket.messageID == nil { ticket.messageID = PorterRules.messageID(ticket, receipts: try await api.receipts(ticket.session, directory: ticket.directory)) }
        guard let id = ticket.messageID else { return nil }
        let messages = try await api.messages(ticket.session, directory: ticket.directory, limit: 40).items
        let idle = (try? await api.status(directory: ticket.directory)[ticket.session]).map { $0 == nil || $0 == "idle" } ?? false
        return PorterRules.reply(ticket, messageID: id, messages: messages, idle: idle)
    }

    /// Polls until this request's reply is finished, or `deadline`.
    public func follow(_ ticket: PorterTicket, interval: Duration = .seconds(1), deadline: Int64, onPoll: (@Sendable (Int64) -> Void)? = nil) async throws -> PorterReply {
        var t = ticket
        while Time.nowMs() < deadline {
            try Task.checkCancellation()
            onPoll?(Time.nowMs())
            if let text = try? await check(&t) { return PorterReply(requestID: t.requestID, text: text, waitedMs: Time.nowMs() - t.sentAt) }
            try await Task.sleep(for: interval)
        }
        throw PorterFailure.gaveUp
    }
}
