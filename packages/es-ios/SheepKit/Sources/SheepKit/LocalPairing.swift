import CryptoKit
import Foundation
import Network

/// A Mac with an open pairing window, found over Bonjour (`_esheep._tcp`, advertised by
/// lan-front while `sheep-pair` runs). The TXT record names the host and its LAN address.
public struct NearbyMac: Equatable, Identifiable, Sendable {
    public var id: String { host }
    public var host: String
    public var label: String
    public var lan: String
    public init(host: String, label: String, lan: String) { self.host = host; self.label = label; self.lan = Origin.normalize(lan) }
    init?(txt: [String: String]) {
        guard let host = txt["host"], !host.isEmpty, let lan = txt["lan"], lan.lowercased().hasPrefix("https://") else { return nil }
        self.init(host: host, label: txt["label"] ?? host, lan: lan)
    }
}

/// Looks for Macs with an open pairing window while the pairing screen is on.
public final class NearbyBrowser: @unchecked Sendable {
    public static let service = "_esheep._tcp"
    private var browser: NWBrowser?
    public init() {}

    /// `onChange` gets the current list; `onDenied` fires when Local Network access is refused.
    public func start(onChange: @escaping @Sendable ([NearbyMac]) -> Void, onDenied: @escaping @Sendable () -> Void = {}) {
        stop()
        let p = NWParameters()
        p.includePeerToPeer = false
        let b = NWBrowser(for: .bonjourWithTXTRecord(type: Self.service, domain: nil), using: p)
        b.stateUpdateHandler = { state in
            switch state {
            case .waiting(let e), .failed(let e): if case .dns(let code) = e, Int(code) == -65570 { onDenied() }
            default: break
            }
        }
        b.browseResultsChangedHandler = { results, _ in
            var macs: [String: NearbyMac] = [:]
            for r in results {
                guard case .bonjour(let record) = r.metadata else { continue }
                if let mac = NearbyMac(txt: record.dictionary) { macs[mac.host] = mac }
            }
            onChange(macs.values.sorted { $0.label < $1.label })
        }
        b.start(queue: DispatchQueue(label: "sheep.nearby"))
        browser = b
    }
    public func stop() { browser?.cancel(); browser = nil }
}

public enum LocalPairingError: Error, Equatable, LocalizedError {
    case unreachable(String)
    case noWindow(String)
    case wrongCode(String)
    case wrongHost(expected: String, got: String)
    case failed(String)
    public var errorDescription: String? {
        switch self {
        case .unreachable(let m): return "Can't reach the Mac on this network. \(m)"
        case .noWindow(let m), .wrongCode(let m), .failed(let m): return m
        case .wrongHost(let e, let g): return "That Mac answered as \"\(g)\", not \"\(e)\". Nothing was kept."
        }
    }
}

public struct LocalPairingResult: Equatable, Sendable {
    public var host: String
    public var label: String
    public var route: HostRoute
}

/// Pairing with a Mac's LAN front by its one-time code. The proof binds the code to the certificate
/// this phone saw and to this device's id, so a relay in the middle with another key can't use it.
/// From a QR code the pin is known in advance; from a typed code it is learnt from the first
/// connection and then enforced for the pairing request itself.
public enum LocalPairing {
    public static func proof(code: String, pin: String, device: String) -> String {
        let key = SymmetricKey(data: Data(normalize(code).utf8))
        let mac = HMAC<SHA256>.authenticationCode(for: Data("sheep-pair-1|\(pin)|\(device)".utf8), using: key)
        return Data(mac).base64EncodedString()
    }
    public static func normalize(_ code: String) -> String { code.uppercased().filter { $0.isLetter || $0.isNumber }.filter(\.isASCII) }

    /// The pin of whatever answers at `origin` (trust on first use, for a typed code only).
    public static func learnPin(_ origin: String, timeout: TimeInterval = 4) async throws -> String {
        let recorder = PinRecorder()
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = timeout
        config.httpShouldSetCookies = false
        let session = URLSession(configuration: config, delegate: recorder, delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        guard let url = URL(string: Origin.normalize(origin) + "/__es/health") else { throw LocalPairingError.unreachable("Bad address.") }
        do { _ = try await session.data(from: url) } catch { if recorder.pin == nil { throw LocalPairingError.unreachable(error.localizedDescription) } }
        guard let pin = recorder.pin else { throw LocalPairingError.unreachable("No certificate.") }
        return pin
    }

    /// Pairs; on success the gateway cookie is in `credentials` under the LAN origin (the host's key).
    /// How long pairing keeps trying to reach the front before it gives up.
    nonisolated(unsafe) public static var retryFor: TimeInterval = 20
    public static func pair(lan: String, pin knownPin: String?, code: String, expectHost: String?, device: String, name: String, credentials: Credentials) async throws -> LocalPairingResult {
        let origin = Origin.normalize(lan)
        let pin: String
        if let knownPin { pin = knownPin } else { pin = try await learnPin(origin) }
        let route = HostRoute(kind: .lan, origin: origin, pin: pin)
        let body = try JSONSerialization.data(withJSONObject: ["device": device, "name": name, "proof": proof(code: code, pin: pin, device: device)])
        var data = Data(), http: HTTPURLResponse?
        // A first launch from the Camera races iOS's Local Network question: connections fail until it's
        // answered. Only the health probe is retried (it carries no proof), so no try of the code is spent.
        let deadline = Date().addingTimeInterval(retryFor)
        while http == nil {
            let gateway = Gateway(origin: origin, credentials: credentials, routes: [route])
            gateway.lanEligible = { true }
            gateway.lanTimeout = 4
            gateway.onAttempt = { kind, outcome in print("[sheep-pair] \(origin) \(kind.rawValue) \(outcome)") }
            do { (data, http) = try await gateway.send(try gateway.makeRequest("POST", "/__es/device-pair", body: body)) }
            catch GatewayError.untrustedKey { throw LocalPairingError.failed("That address answered with a different key than the QR code's. Nothing was sent.") }
            catch GatewayError.network(let why) where Date() < deadline && !Task.isCancelled {
                print("[sheep-pair] retrying: \(why)")
                try await Task.sleep(nanoseconds: 1_500_000_000)
            }
            catch { throw LocalPairingError.unreachable((error as? GatewayError)?.errorDescription ?? error.localizedDescription) }
        }
        guard let http else { throw LocalPairingError.failed("No answer.") }
        let j = (try? JSON.parse(data)) ?? .null
        let message = j["error"].string ?? "The Mac answered \(http.statusCode)."
        switch http.statusCode {
        case 200: break
        case 409: throw LocalPairingError.noWindow(message)
        case 401: throw LocalPairingError.wrongCode(message)
        default: throw LocalPairingError.failed(message)
        }
        let host = j["host"].string ?? "local"
        if let expectHost, expectHost != host { credentials.forget(origin); throw LocalPairingError.wrongHost(expected: expectHost, got: host) }
        guard credentials.cookies(origin)["es_remote"] != nil else { throw LocalPairingError.failed("The Mac didn't hand over a pairing.") }
        return LocalPairingResult(host: host, label: j["label"].string ?? host, route: route)
    }
}

/// Accepts any certificate once and records its pin (only for `learnPin`: nothing secret is sent).
final class PinRecorder: NSObject, URLSessionDelegate, URLSessionTaskDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var seen: String?
    var pin: String? { lock.withLock { seen } }
    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge, completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust, let trust = challenge.protectionSpace.serverTrust else { return completionHandler(.performDefaultHandling, nil) }
        let p = KeyPin.of(trust: trust)
        lock.withLock { seen = p }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
}
