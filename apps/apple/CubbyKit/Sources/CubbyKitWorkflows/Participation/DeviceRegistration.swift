import CubbyKitCore
import Foundation

extension DevicePlatform {
    /// The platform this build runs on.
    public static var current: DevicePlatform {
        #if os(macOS)
            .macos
        #else
            .ios
        #endif
    }
}

/// Registers or refreshes this app installation and attaches it to its physical `Device` via the
/// atomic `device.register` operation.
public enum DeviceRegistration {
    public struct Info: Sendable {
        public let installationID: UUID
        public let name: String
        public let platform: DevicePlatform
        public let machineKey: String?
        public let bundle: DeviceInstallBundle?
        public let appVersion: String?
        public let osVersion: String?
        public let automaticWork: Bool
        public let appleIntelligenceAvailable: Bool?

        public init(
            installationID: UUID,
            name: String,
            platform: DevicePlatform,
            machineKey: String? = nil,
            bundle: DeviceInstallBundle? = nil,
            appVersion: String?,
            osVersion: String?,
            automaticWork: Bool,
            appleIntelligenceAvailable: Bool? = nil
        ) {
            self.installationID = installationID
            self.name = name
            self.platform = platform
            self.machineKey = machineKey
            self.bundle = bundle
            self.appVersion = appVersion
            self.osVersion = osVersion
            self.automaticWork = automaticWork
            self.appleIntelligenceAvailable = appleIntelligenceAvailable
        }
    }

    /// Atomically finds or creates this install's `Device` (by `installationId`, then `machineKey`)
    /// and upserts its `DeviceInstall` row. `name` is only a creation hint; later syncs preserve
    /// the name edited in Cubby.
    @discardableResult
    public static func sync(_ info: Info, client: CubbyClient) async throws -> DeviceRegisterOutput {
        try await client.registerDevice(
            DeviceRegisterInput(
                installationId: info.installationID.uuidString.lowercased(),
                name: info.name,
                platform: CubbyAPI.DevicePlatform(rawValue: info.platform.rawValue),
                machineKey: info.machineKey.map { .value($0) } ?? .absent,
                bundle: info.bundle.map { .value($0) } ?? .absent,
                appVersion: info.appVersion.map { .value($0) } ?? .absent,
                osVersion: info.osVersion.map { .value($0) } ?? .absent,
                automaticWork: info.automaticWork,
                appleIntelligenceAvailable: info.appleIntelligenceAvailable.map { .value($0) } ?? .absent
            )
        )
    }
}
