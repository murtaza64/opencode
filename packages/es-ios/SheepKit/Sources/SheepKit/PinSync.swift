import Foundation

public struct Pin: Codable, Equatable, Hashable, Sendable {
    public var editspace: String
    public var lane: String?
    public var sessionID: String?
    public init(editspace: String, lane: String? = nil, sessionID: String? = nil) { self.editspace = editspace; self.lane = lane; self.sessionID = sessionID }
    public var key: String { lane.map { "\(editspace)/\($0)" } ?? "\(editspace)#\(sessionID ?? "")" }
}

/// Shared pins, same contract as Android #268 (dotfiles es_pins.py at /es/api/pins): union read
/// across hosts, each pin written only to its own host; a host without the route keeps local pins.
public enum PinSync {
    public enum Kind: Sendable { case pin, unpin, order }

    public struct Entry: Codable, Equatable, Sendable {
        public var ref: String; public var pinnedAt: Int64; public var order: Double?
        public init(ref: String, pinnedAt: Int64, order: Double?) { self.ref = ref; self.pinnedAt = pinnedAt; self.order = order }
    }
    public struct Listing: Sendable {
        public var rev: Int64; public var reset: Bool; public var pins: [Entry]; public var tombstones: [String]
        public init(rev: Int64 = 0, reset: Bool = false, pins: [Entry] = [], tombstones: [String] = []) { self.rev = rev; self.reset = reset; self.pins = pins; self.tombstones = tombstones }
        public init(_ j: JSON) {
            self.init(rev: j["rev"].int64 ?? 0, reset: j["reset"].bool ?? false, pins: j.list("pins") { p in p["ref"].string.map { Entry(ref: $0, pinnedAt: p["pinnedAt"].int64 ?? 0, order: p["order"].double) } }, tombstones: j.list("tombstones") { $0["ref"].string })
        }
    }
    public struct Host: Codable, Equatable, Sendable {
        public var supported: Bool?; public var rev: Int64 = 0; public var pins: [String: Entry] = [:]; public var imported = false
        public init(supported: Bool? = nil, rev: Int64 = 0, pins: [String: Entry] = [:], imported: Bool = false) { self.supported = supported; self.rev = rev; self.pins = pins; self.imported = imported }
    }

    private static let laneRef = try! NSRegularExpression(pattern: "^lane:([A-Za-z0-9._-]{1,64})/([A-Za-z0-9._-]{1,64})$")
    private static let sessionRef = try! NSRegularExpression(pattern: "^session:([A-Za-z0-9_-]{1,128})$")
    private static func groups(_ re: NSRegularExpression, _ s: String) -> [String]? {
        guard let m = re.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) else { return nil }
        return (1..<m.numberOfRanges).compactMap { Range(m.range(at: $0), in: s).map { String(s[$0]) } }
    }

    public static func ref(_ pin: Pin) -> String? {
        if let lane = pin.lane { let r = "lane:\(pin.editspace)/\(lane)"; return groups(laneRef, r) == nil ? nil : r }
        if let id = pin.sessionID { let r = "session:\(id)"; return groups(sessionRef, r) == nil ? nil : r }
        return nil
    }
    public static func pin(_ ref: String, editspaceOf: (String) -> String?) -> Pin? {
        if let g = groups(laneRef, ref) { return Pin(editspace: g[0], lane: g[1]) }
        if let g = groups(sessionRef, ref) { return Pin(editspace: editspaceOf(g[0]) ?? "", sessionID: g[0]) }
        return nil
    }
    public static func apply(_ host: Host, _ listing: Listing, since: Int64?) -> Host {
        var pins = since == nil || listing.reset ? [:] : host.pins
        listing.tombstones.forEach { pins[$0] = nil }
        listing.pins.forEach { pins[$0.ref] = $0 }
        return Host(supported: true, rev: listing.rev, pins: pins, imported: host.imported)
    }
    public static func ordered(_ entries: some Collection<Entry>) -> [Entry] {
        entries.sorted { ($0.order == nil ? 1 : 0, $0.order ?? 0, $0.pinnedAt, $0.ref) < ($1.order == nil ? 1 : 0, $1.order ?? 0, $1.pinnedAt, $1.ref) }
    }
    public static func importPlan(local: [Pin], host: Host) -> [String] {
        guard host.supported == true, !host.imported else { return [] }
        var seen = Set<String>()
        return local.compactMap(ref).filter { host.pins[$0] == nil && seen.insert($0).inserted }
    }
    public static func unsupported(_ code: Int) -> Bool { code == 404 || code == 405 || code == 501 }
}
