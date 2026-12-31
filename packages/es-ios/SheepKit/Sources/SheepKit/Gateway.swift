import Foundation

public enum GatewayError: Error, Equatable, LocalizedError {
    case pairingRequired, accessRequired, badURL
    case http(Int, String)
    case network(String)
    public var errorDescription: String? {
        switch self {
        case .pairingRequired: return "Pairing required"
        case .accessRequired: return "Behind Cloudflare Access"
        case .badURL: return "Bad gateway URL"
        case .http(let code, let body): return "HTTP \(code)" + (body.isEmpty ? "" : ": \(body.prefix(120))")
        case .network(let message): return message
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
public final class Gateway: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    public let origin: String
    public let credentials: Credentials
    private lazy var session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.timeoutIntervalForRequest = 20
        config.waitsForConnectivity = false
        return URLSession(configuration: config, delegate: self, delegateQueue: nil)
    }()

    public init(origin: String, credentials: Credentials) {
        var o = origin.trimmingCharacters(in: .whitespaces)
        while o.hasSuffix("/") { o.removeLast() }
        self.origin = o
        self.credentials = credentials
    }

    public var paired: Bool { credentials.cookies(origin)["es_remote"] != nil }

    // Never follow redirects: 303 is pairing success, anything else is Access or a misconfiguration.
    public func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    public func url(_ path: String, _ query: [String: String?] = [:]) throws -> URL {
        guard var c = URLComponents(string: origin) else { throw GatewayError.badURL }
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
        let jar = credentials.cookies(origin)
        if !jar.isEmpty { r.setValue(jar.sorted { $0.key < $1.key }.map { "\($0.key)=\($0.value)" }.joined(separator: "; "), forHTTPHeaderField: "Cookie") }
        if let t = credentials.token(origin) { r.setValue(t.clientID, forHTTPHeaderField: "CF-Access-Client-Id"); r.setValue(t.secret, forHTTPHeaderField: "CF-Access-Client-Secret") }
        if method != "GET" && method != "HEAD" {
            r.setValue(origin, forHTTPHeaderField: "Origin")
            if Gateway.needsCSRF(path) { r.setValue("1", forHTTPHeaderField: "X-Attention-CSRF") }
        }
        if let body { r.httpBody = body; r.setValue(contentType, forHTTPHeaderField: "Content-Type") }
        return r
    }

    /// Stores Set-Cookie for this exact origin (HTTPCookieStorage ignores ports; this does not).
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

    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let data: Data, response: URLResponse
        do { (data, response) = try await session.data(for: request) } catch { throw GatewayError.network((error as NSError).localizedDescription) }
        guard let http = response as? HTTPURLResponse else { throw GatewayError.network("no HTTP response") }
        absorb(http)
        if Gateway.accessChallenge(http) { throw GatewayError.accessRequired }
        let text = String(data: data, encoding: .utf8) ?? ""
        if http.statusCode == 401 && text.contains("Pairing required") { throw GatewayError.pairingRequired }
        return (data, http)
    }

    public func call(_ method: String, _ path: String, query: [String: String?] = [:], json body: Any? = nil) async throws -> (Data, HTTPURLResponse) {
        let data = try body.map { try JSONSerialization.data(withJSONObject: $0) }
        let (out, http) = try await send(try makeRequest(method, path, query: query, body: data))
        guard (200...299).contains(http.statusCode) else { throw GatewayError.http(http.statusCode, String(data: out, encoding: .utf8) ?? "") }
        return (out, http)
    }

    public func get(_ path: String, _ query: [String: String?] = [:]) async throws -> JSON { try JSON.parse(try await call("GET", path, query: query).0) }

    /// Pairing: form POST of the code; 303 with the es_remote cookie is success.
    public func pair(code: String) async throws -> Bool {
        let body = "code=" + (code.trimmingCharacters(in: .whitespaces).addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "")
        let (_, http) = try await send(try makeRequest("POST", "/__es/pair", body: Data(body.utf8), contentType: "application/x-www-form-urlencoded"))
        return http.statusCode == 303 && paired
    }

    /// Raw bytes of an absolute same-origin URL (report PDFs, transcript images). Callers guard scope.
    public func bytes(_ url: URL) async throws -> (Data, String?) {
        var r = try makeRequest("GET", "/")
        r.url = url
        let (data, http) = try await send(r)
        guard (200...299).contains(http.statusCode) else { throw GatewayError.http(http.statusCode, "") }
        return (data, http.value(forHTTPHeaderField: "Content-Type"))
    }

    /// One server-sent-events connection; returns when it ends (the caller reconnects).
    public func stream(_ path: String, onEvent: @Sendable (String) -> Void) async throws {
        var r = try makeRequest("GET", path)
        r.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        r.timeoutInterval = 3600
        let (bytes, response) = try await session.bytes(for: r)
        guard let http = response as? HTTPURLResponse else { return }
        if Gateway.accessChallenge(http) { throw GatewayError.accessRequired }
        if http.statusCode == 401 { throw GatewayError.pairingRequired }
        guard http.statusCode == 200 else { throw GatewayError.http(http.statusCode, "SSE") }
        // AsyncLineSequence drops blank lines, so event boundaries are invisible here; the gateway's
        // streams send one-line payloads, so each data line is one event.
        for try await line in bytes.lines where line.hasPrefix("data:") {
            onEvent(line.dropFirst(5).trimmingCharacters(in: .whitespaces))
        }
    }
}
