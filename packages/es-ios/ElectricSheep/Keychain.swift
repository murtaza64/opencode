import Foundation
import Security
import SheepKit

/// Gateway cookies and Access tokens in the Keychain (this device only, after first unlock so
/// background refresh can read them). One item holds the whole per-origin map.
final class KeychainCredentials: Credentials, @unchecked Sendable {
    private struct Blob: Codable { var cookies: [String: [String: String]] = [:]; var tokens: [String: AccessToken] = [:] }
    private let service = "ai.opencode.sheep.gateway"
    private let lock = NSLock()
    private var cache: Blob?

    private func load() -> Blob {
        if let cache { return cache }
        var query = base(); query[kSecReturnData as String] = true; query[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        let blob = SecItemCopyMatching(query as CFDictionary, &out) == errSecSuccess ? (out as? Data).flatMap { try? JSONDecoder().decode(Blob.self, from: $0) } ?? Blob() : Blob()
        cache = blob
        return blob
    }
    private func save(_ blob: Blob) {
        cache = blob
        let data = (try? JSONEncoder().encode(blob)) ?? Data()
        let attrs: [String: Any] = [kSecValueData as String: data, kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
        if SecItemUpdate(base() as CFDictionary, attrs as CFDictionary) == errSecItemNotFound {
            SecItemAdd(base().merging(attrs) { $1 } as CFDictionary, nil)
        }
    }
    private func base() -> [String: Any] { [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: "pairings"] }
    private func edit(_ change: (inout Blob) -> Void) { lock.withLock { var b = load(); change(&b); save(b) } }

    func cookies(_ origin: String) -> [String: String] { lock.withLock { load().cookies[Origin.normalize(origin)] ?? [:] } }
    func setCookies(_ origin: String, _ cookies: [String: String]) { edit { $0.cookies[Origin.normalize(origin)] = cookies } }
    func token(_ origin: String) -> AccessToken? { lock.withLock { load().tokens[Origin.normalize(origin)] } }
    func setToken(_ origin: String, _ token: AccessToken?) { edit { $0.tokens[Origin.normalize(origin)] = token } }
    func origins() -> [String] { lock.withLock { load().cookies.filter { $0.value["es_remote"] != nil }.map(\.key).sorted() } }
    func forget(_ origin: String) { edit { $0.cookies[Origin.normalize(origin)] = nil; $0.tokens[Origin.normalize(origin)] = nil } }
}
