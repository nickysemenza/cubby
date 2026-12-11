import CryptoKit
import CubbyKitCore
import Foundation

#if os(macOS)
    import IOKit
    import SystemConfiguration
#elseif os(iOS)
    import Security
#endif

/// Resolves stable physical-machine identity and suggested display names shared by the Cubby app
/// and the `cubby` CLI.
///
/// - macOS (app & CLI): SHA-256 of `IOPlatformUUID` so Release, Dev, and CLI installs on the same
///   Mac auto-attach to one `Device` without transmitting the raw hardware UUID.
/// - Physical iOS: a random UUID persisted in the shared Keychain access group
///   (`CubbySharedKeychainGroup`, `ThisDeviceOnly`) so Release and Dev installs on one phone share
///   one `Device` without cloning across backups.
/// - Simulator: a fixed key (`simulator:shared`) so every simulator lands in one shared
///   `"Simulator"` `Device`.
public enum DeviceMachineIdentity {
    public static let simulatorMachineKey = "simulator:shared"
    public static let simulatorDeviceName = "Simulator"

    /// Deterministic hash for a macOS `IOPlatformUUID` string.
    public static func hashMacPlatformUUID(_ platformUUID: String) -> String {
        let normalized = platformUUID.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        let digest = SHA256.hash(data: Data("cubby.machine.v1:\(normalized)".utf8))
        let hex = digest.map { String(format: "%02x", $0) }.joined()
        return "mac:\(hex)"
    }

    public static func displayLabel(for bundle: DeviceInstallBundle) -> String {
        switch bundle {
        case .release: "Release"
        case .dev: "Dev"
        case .cli: "CLI"
        case .simulator: "Simulator"
        case .e2e: "E2E"
        case .unrecognized(let raw): raw
        }
    }

    #if os(macOS)
        /// Hashed `IOPlatformUUID` readable from both sandboxed macOS apps and the CLI.
        public static func macMachineKey() -> String? {
            let service = IOServiceGetMatchingService(
                kIOMainPortDefault, IOServiceMatching("IOPlatformExpertDevice"))
            guard service != 0 else { return nil }
            defer { IOObjectRelease(service) }
            guard
                let raw = IORegistryEntryCreateCFProperty(
                    service, kIOPlatformUUIDKey as CFString, kCFAllocatorDefault, 0
                )?.takeRetainedValue() as? String
            else { return nil }
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return nil }
            return hashMacPlatformUUID(trimmed)
        }

        /// The Mac's human Computer Name (`SCDynamicStoreCopyComputerName`), avoiding WARP/VPN
        /// reverse-DNS hostnames such as `connectivity-check.warp-svc`.
        public static func suggestedMacComputerName() -> String {
            if let name = SCDynamicStoreCopyComputerName(nil, nil) as String? {
                let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty { return trimmed }
            }
            return ProcessInfo.processInfo.hostName
        }
    #endif

    #if os(iOS) && !targetEnvironment(simulator)
        private static let iosKeychainService = "com.nickysemenza.cubby.machine-identity"
        private static let iosKeychainAccount = "machine-key"

        /// Persistent per-device UUID stored in Cubby's shared Keychain access group
        /// (`ThisDeviceOnly`) so Release and Dev installs on the same iOS device share one key.
        public static func iosSharedKeychainMachineKey(
            accessGroup: String? = Bundle.main.object(forInfoDictionaryKey: "CubbySharedKeychainGroup")
                as? String
        ) -> String? {
            guard let group = accessGroup, !group.isEmpty, !group.hasPrefix("$(") else { return nil }
            if let existing = readSharedKeychainUUID(accessGroup: group) {
                return "ios:\(existing.uuidString.lowercased())"
            }
            let created = UUID()
            let data = Data(created.uuidString.lowercased().utf8)
            var attributes = sharedKeychainQuery(accessGroup: group)
            attributes[kSecValueData as String] = data
            attributes[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            let status = SecItemAdd(attributes as CFDictionary, nil)
            if status == errSecSuccess {
                return "ios:\(created.uuidString.lowercased())"
            }
            if status == errSecDuplicateItem, let existing = readSharedKeychainUUID(accessGroup: group) {
                return "ios:\(existing.uuidString.lowercased())"
            }
            return nil
        }

        private static func readSharedKeychainUUID(accessGroup: String) -> UUID? {
            var query = sharedKeychainQuery(accessGroup: accessGroup)
            query[kSecReturnData as String] = true
            query[kSecMatchLimit as String] = kSecMatchLimitOne
            var result: AnyObject?
            guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
                let data = result as? Data,
                let string = String(data: data, encoding: .utf8)
            else { return nil }
            return UUID(uuidString: string)
        }

        private static func sharedKeychainQuery(accessGroup: String) -> [String: Any] {
            [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: iosKeychainService,
                kSecAttrAccount as String: iosKeychainAccount,
                kSecAttrAccessGroup as String: accessGroup,
            ]
        }
    #endif
}
