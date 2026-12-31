import Foundation

/// A lenient JSON value. Every model is read through it, so unknown keys, missing keys, numbers
/// sent as strings or ints sent as doubles never fail a whole response (the Android client's
/// `ignoreUnknownKeys + coerceInputValues`, made explicit).
public enum JSON: Decodable, Equatable, Sendable {
    case null, bool(Bool), number(Double), string(String), array([JSON]), object([String: JSON])

    public init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let n = try? c.decode(Double.self) { self = .number(n) }
        else if let s = try? c.decode(String.self) { self = .string(s) }
        else if let a = try? c.decode([JSON].self) { self = .array(a) }
        else if let o = try? c.decode([String: JSON].self) { self = .object(o) }
        else { self = .null }
    }

    public static func parse(_ data: Data) throws -> JSON { try JSONDecoder().decode(JSON.self, from: data) }

    public subscript(key: String) -> JSON { if case .object(let o) = self { return o[key] ?? .null }; return .null }

    public var string: String? {
        switch self { case .string(let s): return s; case .number(let n): return n == n.rounded() ? String(Int64(n)) : String(n); case .bool(let b): return b ? "true" : "false"; default: return nil }
    }
    public var double: Double? { switch self { case .number(let n): return n; case .string(let s): return Double(s); default: return nil } }
    public var int: Int? { double.map { Int($0) } }
    public var int64: Int64? { double.map { Int64($0) } }
    public var bool: Bool? { switch self { case .bool(let b): return b; case .string(let s): return s == "true"; case .number(let n): return n != 0; default: return nil } }
    public var array: [JSON] { if case .array(let a) = self { return a }; return [] }
    public var object: [String: JSON]? { if case .object(let o) = self { return o }; return nil }
    public var isNull: Bool { self == .null }

    public func str(_ key: String, _ fallback: String = "") -> String { self[key].string ?? fallback }
    public func list<T>(_ key: String, _ make: (JSON) -> T?) -> [T] { self[key].array.compactMap(make) }

    /// Encodes back to a JSON-compatible Foundation value (for request bodies).
    public var foundation: Any {
        switch self {
        case .null: return NSNull()
        case .bool(let b): return b
        case .number(let n): return n
        case .string(let s): return s
        case .array(let a): return a.map(\.foundation)
        case .object(let o): return o.mapValues(\.foundation)
        }
    }
}

public enum Time {
    private static let iso: ISO8601DateFormatter = { let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]; return f }()
    private static let isoPlain = ISO8601DateFormatter()
    /// Epoch milliseconds from an ISO-8601 string, nil when unparseable.
    public static func parseISO(_ value: String) -> Int64? {
        guard !value.isEmpty else { return nil }
        if let d = iso.date(from: value) ?? isoPlain.date(from: value) { return Int64(d.timeIntervalSince1970 * 1000) }
        return nil
    }
    public static func nowMs() -> Int64 { Int64(Date().timeIntervalSince1970 * 1000) }

    /// "now", "4m", "3h", "2d": the compact ages every row shows.
    public static func age(now: Int64, at: Int64) -> String {
        guard at > 0 else { return "" }
        let s = max(0, (now - at) / 1000)
        if s < 45 { return "now" }
        if s < 3600 { return "\(max(1, s / 60))m" }
        if s < 86_400 { return "\(s / 3600)h" }
        return "\(s / 86_400)d"
    }
}
