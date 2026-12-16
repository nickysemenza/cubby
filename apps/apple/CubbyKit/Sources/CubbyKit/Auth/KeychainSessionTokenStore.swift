import Foundation
import Security

/// A `SessionTokenStore` backed by the platform Keychain. Not unit-tested (Keychain access needs
/// an entitled, code-signed host); `InMemorySessionTokenStore` covers the store's contract.
///
/// Stored as a generic password in Cubby's shared Keychain access group (`CubbySharedKeychainGroup`)
/// so the embedded Safari Web Extension can authenticate `/api/capture/*` requests with the host
/// app's Better Auth bearer token without relying on Safari cookies. Existing items in the app's
/// legacy default Keychain group are transparently migrated on load, and unsigned local builds
/// that lack the shared entitlement fall back to the default group.
///
/// `service` is scoped to the app identity, `account` is the host (so dev/prod server tokens
/// coexist), and the credential is JSON-encoded into `kSecValueData`.
/// `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` keeps the item off backups/migrations and
/// unreadable before first unlock, while still allowing background refresh after that.
public final class KeychainSessionTokenStore: SessionTokenStore, Sendable {
    private let service: String
    private let accessGroup: String?
    private let legacyGroup: String?

    public static var defaultAccessGroup: String? {
        guard
            let group = Bundle.main.object(forInfoDictionaryKey: "CubbySharedKeychainGroup") as? String,
            !group.isEmpty,
            !group.hasPrefix("$(")
        else { return nil }
        return group
    }

    public init(
        appIdentity: AppleAppIdentity = .current,
        accessGroup: String? = KeychainSessionTokenStore.defaultAccessGroup
    ) {
        service = appIdentity.sessionService
        self.accessGroup = accessGroup
        // The first entitlement is the app ID. An omitted group matches every accessible group.
        legacyGroup = accessGroup.flatMap { group in
            guard let dot = group.firstIndex(of: ".") else { return nil }
            let appGroup = String(group[...dot]) + appIdentity.bundleIdentifier
            return appGroup == group ? nil : appGroup
        }
    }

    public func loadState(for host: String) throws -> CubbyAuthState? {
        if let accessGroup {
            let (status, data) = readRawData(for: host, accessGroup: accessGroup)
            switch status {
            case errSecSuccess:
                guard let data else { throw KeychainError(status: status) }
                return try decodeState(from: data)
            case errSecItemNotFound:
                if let legacyData = try readLegacyData(for: host) {
                    let state = try decodeState(from: legacyData)
                    // Migrate into the shared group so the Safari extension sees existing logins.
                    try? writeRawData(legacyData, for: host, accessGroup: accessGroup)
                    return state
                }
                return nil
            case errSecMissingEntitlement:
                // Unsigned local test hosts lack the shared access-group entitlement.
                if let legacyData = try readLegacyData(for: host) {
                    return try decodeState(from: legacyData)
                }
                return nil
            default:
                throw KeychainError(status: status)
            }
        }

        if let data = try readLegacyData(for: host) {
            return try decodeState(from: data)
        }
        return nil
    }

    public func saveState(_ state: CubbyAuthState, for host: String) throws {
        let data = try JSONEncoder().encode(state)
        if let accessGroup {
            do {
                try writeRawData(data, for: host, accessGroup: accessGroup)
                // Remove any legacy default-group copy now that the shared item is authoritative.
                if let legacyGroup {
                    _ = SecItemDelete(baseQuery(for: host, accessGroup: legacyGroup) as CFDictionary)
                }
                return
            } catch let error as KeychainError where error.status == errSecMissingEntitlement {
                // Fall back to the app's default group in unsigned builds.
            }
        }
        try writeRawData(data, for: host, accessGroup: nil)
    }

    public func clear(for host: String) throws {
        if let accessGroup {
            let sharedStatus = SecItemDelete(baseQuery(for: host, accessGroup: accessGroup) as CFDictionary)
            guard
                sharedStatus == errSecSuccess
                    || sharedStatus == errSecItemNotFound
                    || sharedStatus == errSecMissingEntitlement
            else {
                throw KeychainError(status: sharedStatus)
            }
        }
        let legacyStatus = SecItemDelete(baseQuery(for: host, accessGroup: nil) as CFDictionary)
        guard legacyStatus == errSecSuccess || legacyStatus == errSecItemNotFound else {
            throw KeychainError(status: legacyStatus)
        }
    }

    private func decodeState(from data: Data) throws -> CubbyAuthState {
        if let state = try? JSONDecoder().decode(CubbyAuthState.self, from: data) {
            return state
        }
        return CubbyAuthState(
            credential: try JSONDecoder().decode(CubbyCredential.self, from: data)
        )
    }

    private func readLegacyData(for host: String) throws -> Data? {
        let (status, data) = readRawData(for: host, accessGroup: nil)
        switch status {
        case errSecSuccess:
            guard let data else { throw KeychainError(status: status) }
            return data
        case errSecItemNotFound:
            return nil
        default:
            throw KeychainError(status: status)
        }
    }

    private func readRawData(for host: String, accessGroup: String?) -> (OSStatus, Data?) {
        var query = baseQuery(for: host, accessGroup: accessGroup)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne

        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        return (status, result as? Data)
    }

    private func writeRawData(_ data: Data, for host: String, accessGroup: String?) throws {
        let query = baseQuery(for: host, accessGroup: accessGroup)
        let update: [String: Any] = [kSecValueData as String: data]
        let updateStatus = SecItemUpdate(query as CFDictionary, update as CFDictionary)
        if updateStatus == errSecSuccess { return }
        guard updateStatus == errSecItemNotFound else {
            throw KeychainError(status: updateStatus)
        }

        var attributes = baseQuery(for: host, accessGroup: accessGroup)
        attributes[kSecValueData as String] = data
        attributes[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(attributes as CFDictionary, nil)
        guard status == errSecSuccess else { throw KeychainError(status: status) }
    }

    private func baseQuery(for host: String, accessGroup: String?) -> [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: host,
        ]
        if let accessGroup {
            query[kSecAttrAccessGroup as String] = accessGroup
        }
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
