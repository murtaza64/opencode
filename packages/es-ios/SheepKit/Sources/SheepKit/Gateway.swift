import Foundation

public enum GatewayError: Error, Equatable, LocalizedError {
    case pairingRequired, accessRequired, badURL
    case http(Int, String)
    case network(String)
    /// A write went out on a route that was then lost: the host may or may not have it. Never resent blindly.
    case uncertain(String)
    /// The LAN front presented a different key: refused during the handshake, nothing was sent.
    case untrustedKey
    public var errorDescription: String? {
        switch self {
        case .pairingRequired: return "Pairing required"
        case .accessRequired: return "Behind Cloudflare Access"
        case .badURL: return "Bad gateway URL"
        case .http(let code, let body): return "HTTP \(code)" + (body.isEmpty ? "" : ": \(body.prefix(120))")
        case .network(let message): return message
        case .uncertain(let message): return "Sent, but the answer was lost (\(message))"
        case .untrustedKey: return "The LAN address answered with a different key; refused"
        }
    }
    public var code: Int? { if case .http(let c, _) = self { return c }; return nil }
}

public struct AccessToken: Codable, Equatable, Sendable {
    public var clientID, secret: String
    public init(clientID: String, secret: String) { self.clientID = clientID; self.secret = secret }
}

/// Everything secret about a pairing, scoped to one exact origin (scheme, host, port): the
/// gateway's cookies and an optional Cloudflare Access service token. The app backs it with the
/// Keychain; tests use `MemoryCredentials`.
public protocol Credentials: AnyObject, Sendable {
    func cookies(_ origin: String) -> [String: String]
    func setCookies(_ origin: String, _ cookies: [String: String])
    func token(_ origin: String) -> AccessToken?
    func setToken(_ origin: String, _ token: AccessToken?)
    func origins() -> [String]
    func forget(_ origin: String)
}

public final class MemoryCredentials: Credentials, @unchecked Sendable {
    private var jar: [String: [String: String]] = [:]
    private var tokens: [String: AccessToken] = [:]
    private let lock = NSLock()
    public init() {}
    public func cookies(_ origin: String) -> [String: String] { lock.withLock { jar[Origin.normalize(origin)] ?? [:] } }
    public func setCookies(_ origin: String, _ cookies: [String: String]) { lock.withLock { jar[Origin.normalize(origin)] = cookies } }
    public func token(_ origin: String) -> AccessToken? { lock.withLock { tokens[Origin.normalize(origin)] } }
    public func setToken(_ origin: String, _ token: AccessToken?) { lock.withLock { tokens[Origin.normalize(origin)] = token } }
    public func origins() -> [String] { lock.withLock { jar.filter { $0.value["es_remote"] != nil }.map(\.key).sorted() } }
    public func forget(_ origin: String) { lock.withLock { jar[Origin.normalize(origin)] = nil; tokens[Origin.normalize(origin)] = nil } }
}

/// The paired es gateway (packages/es-desktop/src/server.ts) is the only network boundary. Rules
/// it enforces that this client owns: Host equals the paired origin, every non-GET carries
/// Origin, attention and pin writes carry X-Attention-CSRF, the es_remote / operator cookies ride
/// along, redirects are never followed (a redirect to Access is reported, not chased).
///
/// One Gateway is one host: `origin` is its canonical key (cookie jar), `routes` how to reach it.
/// LAN is tried first when the phone is on Wi-Fi, after a short probe; then Cloudflare (or direct).
/// Reads, pairing and transcription move to the next route freely. A write moves only if no byte of
/// it was sent; otherwise it fails as `uncertain` and the caller looks for its receipt.
public final class Gateway: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    public let origin: String
    public let credentials: Credentials
    public let routes: [HostRoute]
    /// How long the LAN probe may take before Cloudflare is tried.
    public var lanTimeout: TimeInterval = 1.5
    /// Whether to try the LAN route at all (Wi-Fi or Ethernet); injectable for tests.
    public var lanEligible: @Sendable () -> Bool = { NetworkPath.shared.local }
    private let lock = NSLock()
    private var lanGoodUntil: Date = .distantPast
    private var lanDownUntil: Date = .distantPast
    public private(set) var lastRoute: HostRoute.Kind?
    /// Test and diagnostics hook: each attempt (route, outcome).
    public var onAttempt: (@Sendable (HostRoute.Kind, String) -> Void)?

    private static func makeSession(delegate: URLSessionDelegate) -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.urlCache = nil
        config.timeoutIntervalForRequest = 20
        config.waitsForConnectivity = false
        return URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
    }
    private lazy var session: URLSession = Gateway.makeSession(delegate: self)
    private lazy var pinDelegate: PinDelegate? = routes.first { $0.kind == .lan }?.pin.map { PinDelegate(pin: $0) }
    private lazy var lanSession: URLSession? = pinDelegate.map { Gateway.makeSession(delegate: $0) }

    public init(origin: String, credentials: Credentials, routes: [HostRoute] = []) {
        var o = origin.trimmingCharacters(in: .whitespaces)
        while o.hasSuffix("/") { o.removeLast() }
        self.origin = o
        self.credentials = credentials
        // A LAN route without a pin is never used.
        self.routes = routes.isEmpty ? [HostRoute(kind: .direct, origin: o)] : routes.filter { $0.kind != .lan || $0.pin != nil }
        super.init()
        NetworkPath.shared.onChange { [weak self] in self?.lock.withLock { self?.lanGoodUntil = .distantPast; self?.lanDownUntil = .distantPast } }
    }

    public var paired: Bool { credentials.cookies(origin)["es_remote"] != nil }

    // Never follow redirects: 303 is pairing success, anything else is Access or a misconfiguration.
    public func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    public func url(_ path: String, _ query: [String: String?] = [:], route: HostRoute? = nil) throws -> URL {
        guard var c = URLComponents(string: (route ?? routes[0]).origin) else { throw GatewayError.badURL }
        c.percentEncodedPath = path
        let items = query.compactMap { k, v in v.map { URLQueryItem(name: k, value: $0) } }.sorted { $0.name < $1.name }
        c.queryItems = items.isEmpty ? nil : items
        guard let url = c.url else { throw GatewayError.badURL }
        return url
    }

    public static func needsCSRF(_ path: String) -> Bool { path.hasPrefix("/es/api/attention") || path.hasPrefix("/es/api/pins") }

    public func makeRequest(_ method: String, _ path: String, query: [String: String?] = [:], body: Data? = nil, contentType: String = "application/json") throws -> URLRequest {
        var r = URLRequest(url: try url(path, query))
        r.httpMethod = method
        r.httpShouldHandleCookies = false
        if let body { r.httpBody = body; r.setValue(contentType, forHTTPHeaderField: "Content-Type") }
        return target(r, routes[0])
    }

    /// The same request on another route: its URL, Origin and Access headers belong to that route.
    /// The token is set only for a Cloudflare route; the cookie jar is the host's, shared by routes.
    func target(_ request: URLRequest, _ route: HostRoute) -> URLRequest {
        var r = request
        if let u = request.url, var c = URLComponents(string: route.origin) {
            c.percentEncodedPath = u.path.isEmpty ? "/" : URLComponents(url: u, resolvingAgainstBaseURL: false)?.percentEncodedPath ?? u.path
            c.percentEncodedQuery = URLComponents(url: u, resolvingAgainstBaseURL: false)?.percentEncodedQuery
            r.url = c.url
        }
        let jar = credentials.cookies(origin)
        r.setValue(jar.isEmpty ? nil : jar.sorted { $0.key < $1.key }.map { "\($0.key)=\($0.value)" }.joined(separator: "; "), forHTTPHeaderField: "Cookie")
        let token = route.kind == .lan ? nil : credentials.token(route.origin)
        r.setValue(token?.clientID, forHTTPHeaderField: "CF-Access-Client-Id")
        r.setValue(token?.secret, forHTTPHeaderField: "CF-Access-Client-Secret")
        let method = r.httpMethod ?? "GET"
        if method != "GET" && method != "HEAD" {
            r.setValue(route.origin, forHTTPHeaderField: "Origin")
            if Gateway.needsCSRF(r.url?.path ?? "") { r.setValue("1", forHTTPHeaderField: "X-Attention-CSRF") }
        }
        return r
    }

    /// Stores Set-Cookie in the host's jar (HTTPCookieStorage ignores ports; this does not).
    func absorb(_ response: HTTPURLResponse) {
        let fields = response.allHeaderFields.reduce(into: [String: String]()) { d, kv in if let k = kv.key as? String, let v = kv.value as? String { d[k] = v } }
        guard let url = response.url else { return }
        let parsed = HTTPCookie.cookies(withResponseHeaderFields: fields, for: url)
        guard !parsed.isEmpty else { return }
        var jar = credentials.cookies(origin)
        for c in parsed {
            if let exp = c.expiresDate, exp < Date() { jar[c.name] = nil } else { jar[c.name] = c.value }
        }
        credentials.setCookies(origin, jar)
    }

    public static func accessChallenge(_ response: HTTPURLResponse) -> Bool {
        if let auth = response.value(forHTTPHeaderField: "WWW-Authenticate"), auth.contains("Cloudflare-Access") { return true }
        if (300...399).contains(response.statusCode), let loc = response.value(forHTTPHeaderField: "Location"), loc.contains("cloudflareaccess.com") { return true }
        return false
    }

    // ---- routes ----

    /// The order to try: LAN first when eligible and not known down, then the rest as paired.
    func order() -> [HostRoute] {
        let lanOK = lanEligible() && lock.withLock { lanDownUntil < Date() }
        return routes.filter { $0.kind != .lan || lanOK }
    }
    private func lanDown(_ why: String) { lock.withLock { lanDownUntil = Date().addingTimeInterval(30); lanGoodUntil = .distantPast }; onAttempt?(.lan, "down: \(why)") }

    /// A short look at the LAN front before trusting it with a request: TLS (pin) and an HTTP answer.
    /// No cookie or token rides the probe.
    /// Returns nil when the front answered, or why it didn't (kept for the error the person sees).
    private func probeLAN(_ route: HostRoute) async -> String? {
        if lock.withLock({ lanGoodUntil > Date() }) { return nil }
        guard let lanSession, var r = try? URLRequest(url: url("/__es/health", route: route)) else { return "no LAN session" }
        r.timeoutInterval = lanTimeout
        r.httpShouldHandleCookies = false
        do {
            let (_, http) = try await perform(r, on: lanSession, pin: pinDelegate)
            guard http.statusCode == 200 else { lanDown("health \(http.statusCode)"); return "it answered \(http.statusCode)" }
            lock.withLock { lanGoodUntil = Date().addingTimeInterval(30) }
            return nil
        } catch let e as Transport {
            if Task.isCancelled || (e.code == NSURLErrorCancelled && !e.pinRefused) { return "cancelled" }
            lanDown(e.pinRefused ? "untrusted key" : e.message)
            if e.pinRefused { lock.withLock { lanDownUntil = Date().addingTimeInterval(300) } }
            return e.pinRefused ? "untrusted key" : e.message
        } catch { lanDown("\(error)"); return "\(error)" }
    }

    struct Transport: Error {
        var message: String; var sent: Int64; var pinRefused: Bool; var code: Int = 0
        var stale: Bool { code == NSURLErrorNetworkConnectionLost }
    }

    private func perform(_ r: URLRequest, on s: URLSession, pin: PinDelegate?) async throws -> (Data, HTTPURLResponse) {
        let box = TaskBox()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (c: CheckedContinuation<(Data, HTTPURLResponse), Error>) in
                let task = s.dataTask(with: r) { data, response, error in
                    let t = box.task
                    if let error {
                        c.resume(throwing: Transport(message: (error as NSError).localizedDescription, sent: t?.countOfBytesSent ?? 0, pinRefused: t.map { pin?.wasRefused($0.taskIdentifier) ?? false } ?? false, code: (error as NSError).code))
                    } else if let http = response as? HTTPURLResponse {
                        c.resume(returning: (data ?? Data(), http))
                    } else {
                        c.resume(throwing: Transport(message: "no HTTP response", sent: t?.countOfBytesSent ?? 0, pinRefused: false))
                    }
                }
                box.task = task
                task.resume()
            }
        } onCancel: { box.task?.cancel() }
    }
    private final class TaskBox: @unchecked Sendable { var task: URLSessionDataTask? }

    static func retryable(_ r: URLRequest) -> Bool {
        let m = r.httpMethod ?? "GET"
        let p = r.url?.path ?? ""
        return m == "GET" || m == "HEAD" || p == "/__es/pair" || p == "/__es/voice/transcribe"
    }

    static let noRoute = "No route to the host"
    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        var last: GatewayError = .network(Gateway.noRoute)
        var refusedKey = false
        for route in order() {
            if route.kind == .lan, let why = await probeLAN(route) {
                if lock.withLock({ lanDownUntil > Date().addingTimeInterval(60) }) { refusedKey = true }
                else if why != "cancelled" { last = .network("\(URL(string: route.origin)?.host ?? route.origin): \(why)") }
                continue
            }
            let r = target(request, route)
            let s = route.kind == .lan ? (lanSession ?? session) : session
            do {
                var result: (Data, HTTPURLResponse)
                do { result = try await perform(r, on: s, pin: route.kind == .lan ? pinDelegate : nil) }
                catch let e as Transport where e.stale && Gateway.retryable(request) {
                    // A kept-alive connection closed under us: one fresh try on the same route.
                    onAttempt?(route.kind, "stale connection, retrying")
                    result = try await perform(r, on: s, pin: route.kind == .lan ? pinDelegate : nil)
                }
                let (data, http) = result
                lock.withLock { lastRoute = route.kind }
                onAttempt?(route.kind, "\(http.statusCode)")
                absorb(http)
                if Gateway.accessChallenge(http) { throw GatewayError.accessRequired }
                let text = String(data: data, encoding: .utf8) ?? ""
                if http.statusCode == 401 && text.contains("Pairing required") { throw GatewayError.pairingRequired }
                return (data, http)
            } catch let e as Transport {
                // The caller gave up (task cancelled): not a route failure; nothing is marked down.
                if Task.isCancelled || (e.code == NSURLErrorCancelled && !e.pinRefused) { throw CancellationError() }
                if route.kind == .lan { lanDown(e.message) }
                if e.pinRefused { refusedKey = true; continue }
                if e.sent > 0 && !Gateway.retryable(request) { onAttempt?(route.kind, "uncertain"); throw GatewayError.uncertain(e.message) }
                onAttempt?(route.kind, "failed: \(e.message)")
                last = .network(e.message)
            }
        }
        throw refusedKey && last == .network(Gateway.noRoute) ? GatewayError.untrustedKey : last
    }

    public func call(_ method: String, _ path: String, query: [String: String?] = [:], json body: Any? = nil) async throws -> (Data, HTTPURLResponse) {
        let data = try body.map { try JSONSerialization.data(withJSONObject: $0) }
        let (out, http) = try await send(try makeRequest(method, path, query: query, body: data))
        guard (200...299).contains(http.statusCode) else { throw GatewayError.http(http.statusCode, String(data: out, encoding: .utf8) ?? "") }
        return (out, http)
    }

    public func get(_ path: String, _ query: [String: String?] = [:]) async throws -> JSON { try JSON.parse(try await call("GET", path, query: query).0) }

    /// Pairing: form POST of the code; 303 with the es_remote cookie is success. One pairing serves every route.
    public func pair(code: String) async throws -> Bool {
        let body = "code=" + (code.trimmingCharacters(in: .whitespaces).addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "")
        let (_, http) = try await send(try makeRequest("POST", "/__es/pair", body: Data(body.utf8), contentType: "application/x-www-form-urlencoded"))
        return http.statusCode == 303 && paired
    }

    /// Raw bytes of a same-host URL (report PDFs, transcript images). Callers guard scope.
    public func bytes(_ url: URL) async throws -> (Data, String?) {
        var r = try makeRequest("GET", "/")
        r.url = url
        let (data, http) = try await send(r)
        guard (200...299).contains(http.statusCode) else { throw GatewayError.http(http.statusCode, "") }
        return (data, http.value(forHTTPHeaderField: "Content-Type"))
    }

    /// One server-sent-events connection on the first route that answers; returns when it ends (the caller reconnects).
    public func stream(_ path: String, onEvent: @Sendable (String) -> Void) async throws {
        var route = order().first { $0.kind != .lan } ?? routes[0]
        if let lan = order().first(where: { $0.kind == .lan }), await probeLAN(lan) == nil { route = lan }
        var r = target(try makeRequest("GET", path), route)
        r.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        r.timeoutInterval = 3600
        let s = route.kind == .lan ? (lanSession ?? session) : session
        let (bytes, response) = try await s.bytes(for: r)
        guard let http = response as? HTTPURLResponse else { return }
        if Gateway.accessChallenge(http) { throw GatewayError.accessRequired }
        if http.statusCode == 401 { throw GatewayError.pairingRequired }
        guard http.statusCode == 200 else { throw GatewayError.http(http.statusCode, "SSE") }
        lock.withLock { lastRoute = route.kind }
        // AsyncLineSequence drops blank lines, so event boundaries are invisible here; the gateway's
        // streams send one-line payloads, so each data line is one event.
        for try await line in bytes.lines where line.hasPrefix("data:") {
            onEvent(line.dropFirst(5).trimmingCharacters(in: .whitespaces))
        }
    }
}
