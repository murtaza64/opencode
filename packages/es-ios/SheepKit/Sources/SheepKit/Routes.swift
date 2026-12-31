import CryptoKit
import Foundation
import Network

/// One host (one ES_HOST_ID, one pairing) reached by up to two routes:
///   lan:        https to the host's LAN front (packages/es-android/src/lan-front.ts) with a
///               self-signed certificate this app pins at pairing; no Access token ever rides it
///   cloudflare: https to the host's own Cloudflare hostname behind Access; the service token
///               (Keychain, this origin only) rides it
///   direct:     loopback or tailnet (the original single-origin pairing)
public struct HostRoute: Codable, Equatable, Sendable {
    public enum Kind: String, Codable, Sendable { case lan, cloudflare, direct }
    public var kind: Kind
    public var origin: String
    /// lan only: base64 SHA-256 of the front's certificate (DER).
    public var pin: String?
    public init(kind: Kind, origin: String, pin: String? = nil) { self.kind = kind; self.origin = Origin.normalize(origin); self.pin = pin }
}

/// What the host hands the phone to pair (a QR or a pasted link): its identity, both routes and the
/// LAN key's pin. The pairing code may ride along; the Access token never does (it is typed into the
/// iPhone, which keeps it in the Keychain).
public struct PairingLink: Equatable, Sendable {
    public var hostID: String
    public var routes: [HostRoute]
    public var code: String?
    public var canonical: String { (routes.first { $0.kind == .cloudflare } ?? routes[0]).origin }

    /// sheep://pair?host=ygnium&lan=https://ygnium.local:47143&pin=<b64>&cf=https://sheep-ygnium.example&code=…
    public init?(_ text: String) {
        guard let c = URLComponents(string: text.trimmingCharacters(in: .whitespacesAndNewlines)), c.scheme == "sheep", c.host == "pair" else { return nil }
        let q = Dictionary((c.queryItems ?? []).compactMap { i in i.value.map { (i.name, $0) } }, uniquingKeysWith: { a, _ in a })
        guard let host = q["host"], !host.isEmpty else { return nil }
        var routes: [HostRoute] = []
        if let lan = q["lan"], let pin = q["pin"], lan.lowercased().hasPrefix("https://"), Data(base64Encoded: pin)?.count == 32 { routes.append(HostRoute(kind: .lan, origin: lan, pin: pin)) }
        // Cloudflare is https; plain http only to loopback (the local test stand-in for the edge).
        if let cf = q["cf"], cf.lowercased().hasPrefix("https://") || cf.hasPrefix("http://127.0.0.1:") { routes.append(HostRoute(kind: .cloudflare, origin: cf)) }
        if let direct = q["direct"] { routes.append(HostRoute(kind: .direct, origin: direct)) }
        guard !routes.isEmpty else { return nil }
        self.hostID = host; self.routes = routes; self.code = q["code"]
    }
}

public enum KeyPin {
    /// Constant-time comparison of two pins.
    public static func same(_ a: String, _ b: String) -> Bool {
        let x = Array(a.utf8), y = Array(b.utf8)
        guard x.count == y.count else { return false }
        var diff: UInt8 = 0
        for i in 0..<x.count { diff |= x[i] ^ y[i] }
        return diff == 0
    }
    public static func of(certificate der: Data) -> String { Data(SHA256.hash(data: der)).base64EncodedString() }
    /// The leaf certificate's pin, from a server trust.
    public static func of(trust: SecTrust) -> String? {
        guard let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate], let leaf = chain.first else { return nil }
        return of(certificate: SecCertificateCopyData(leaf) as Data)
    }
}

/// Whether a LAN route is worth trying: on Wi-Fi or wired Ethernet (never on cellular alone).
public final class NetworkPath: @unchecked Sendable {
    public static let shared = NetworkPath()
    private let monitor = NWPathMonitor()
    private let lock = NSLock()
    private var path: NWPath?
    private var listeners: [@Sendable () -> Void] = []
    private init() {
        monitor.pathUpdateHandler = { [weak self] p in
            guard let self else { return }
            let changed = self.lock.withLock { () -> [@Sendable () -> Void] in let old = self.path; self.path = p; return old == nil || old?.availableInterfaces.map(\.name) != p.availableInterfaces.map(\.name) ? self.listeners : [] }
            changed.forEach { $0() }
        }
        monitor.start(queue: DispatchQueue(label: "sheep.path"))
    }
    public var local: Bool {
        lock.withLock { guard let p = path else { return true }; return p.status == .satisfied && (p.usesInterfaceType(.wifi) || p.usesInterfaceType(.wiredEthernet) || p.usesInterfaceType(.loopback) || p.usesInterfaceType(.other)) }
    }
    public func onChange(_ f: @escaping @Sendable () -> Void) { lock.withLock { listeners.append(f) } }
}

/// Server-trust handling for the LAN route: accept exactly the pinned certificate, refuse anything
/// else during the TLS handshake, before any HTTP request (cookie, token) is written.
final class PinDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    let pin: String
    private let lock = NSLock()
    private var refused: Set<Int> = []
    init(pin: String) { self.pin = pin }
    func wasRefused(_ id: Int) -> Bool { lock.withLock { refused.contains(id) } }
    func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge, completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust, let trust = challenge.protectionSpace.serverTrust else {
            return completionHandler(.cancelAuthenticationChallenge, nil)
        }
        if let got = KeyPin.of(trust: trust), KeyPin.same(got, pin) {
            completionHandler(.useCredential, URLCredential(trust: trust))
        } else {
            lock.withLock { _ = refused.insert(task.taskIdentifier) }
            completionHandler(.cancelAuthenticationChallenge, nil)
        }
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
}
