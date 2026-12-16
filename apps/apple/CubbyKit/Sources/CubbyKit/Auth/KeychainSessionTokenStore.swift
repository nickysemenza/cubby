import Foundation
import Security

/// A `SessionTokenStore` backed by the platform Keychain. Not unit-tested (Keychain access needs
/// an entitled, code-signed host); `InMemorySessionTokenStore` covers the store's contract.
///
/// Stored as a generic password: service is scoped to the app identity, `account` is the host (so dev/prod server tokens
/// coexist), and the credential is JSON-encoded into `kSecValueData`.
/// `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` keeps the item off backups/migrations and
/// unreadable before first unlock, while still allowing background refresh after that.
public final class KeychainSessionTokenStore: SessionTokenStore, Sendable {
    private let service: String

    private let accessGroup: String?
    private let legacyGroup: String?

    public static var sharedGroup: String? {
        guard let group = Bundle.main.object(forInfoDictionaryKey: "CubbySharedKeychainGroup") as? String,
            !group.isEmpty, !group.hasPrefix("$(")
        else { return nil }
        return group
    }

    #if SWIFT_PACKAGE
        public convenience init(appIdentity: AppleAppIdentity = .current) {
            self.init(
                service: appIdentity.sessionService, group: Self.sharedGroup,
                migrateFrom: appIdentity.bundleIdentifier)
        }
    #endif

    init(service: String, group: String?, migrateFrom bundleID: String? = nil) {
        self.service = service
        accessGroup = group
        // The first entitlement is the app ID. Never use an unscoped delete for migration.
        if let bundleID, let group, let dot = group.firstIndex(of: ".") {
            let legacy = String(group[...dot]) + bundleID
            legacyGroup = legacy == group ? nil : legacy
        } else {
            legacyGroup = nil
        }
    }

    public func loadState(for host: String) throws -> CubbyAuthState? {
        do {
            if let state = try read(host, group: accessGroup) { return state }
        } catch let error as KeychainError
            where error.status == errSecMissingEntitlement && legacyGroup != nil
        {
            return try read(host, group: nil)
        }
        guard let legacyGroup, let state = try read(host, group: legacyGroup) else { return nil }
        try? saveState(state, for: host)
        return state
    }

    private func read(_ host: String, group: String?) throws -> CubbyAuthState? {
        var query = baseQuery(for: host, group: group)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne

        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)

        switch status {
        case errSecSuccess:
            guard let data = result as? Data else {
                throw KeychainError(status: status)
            }
            if let state = try? JSONDecoder().decode(CubbyAuthState.self, from: data) {
                return state
            }
            return CubbyAuthState(
                credential: try JSONDecoder().decode(CubbyCredential.self, from: data)
            )
        case errSecItemNotFound:
            return nil
        default:
            throw KeychainError(status: status)
        }
    }

    public func saveState(_ state: CubbyAuthState, for host: String) throws {
        let data = try JSONEncoder().encode(state)
        do {
            try write(data, for: host, group: accessGroup)
        } catch let error as KeychainError
            where error.status == errSecMissingEntitlement && legacyGroup != nil
        {
            return try write(data, for: host, group: nil)
        }
        if let legacyGroup {
            _ = SecItemDelete(baseQuery(for: host, group: legacyGroup) as CFDictionary)
        }
    }

    private func write(_ data: Data, for host: String, group: String?) throws {
        let query = baseQuery(for: host, group: group)
        let update: [String: Any] = [kSecValueData as String: data]
        let updateStatus = SecItemUpdate(query as CFDictionary, update as CFDictionary)
        if updateStatus == errSecSuccess { return }
        guard updateStatus == errSecItemNotFound else {
            throw KeychainError(status: updateStatus)
        }

        var attributes = query
        attributes[kSecValueData as String] = data
        attributes[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(attributes as CFDictionary, nil)
        guard status == errSecSuccess else { throw KeychainError(status: status) }
    }

    public func clear(for host: String) throws {
        // Sign-out clears both the app and shared copies.
        let query = baseQuery(for: host, group: nil)
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw KeychainError(status: status)
        }
    }

    private func baseQuery(for host: String, group: String?) -> [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: host,
        ]
        if let group { query[kSecAttrAccessGroup as String] = group }
        #if os(macOS)
            query[kSecUseDataProtectionKeychain as String] = true
        #endif
        return query
    }
}

public struct KeychainError: Error, Sendable {
    public let status: OSStatus

    public init(status: OSStatus) {
        self.status = status
    }
}
