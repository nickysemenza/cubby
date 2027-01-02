import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// Independent install status flags, dot precedence, badges, and spoken status for a device install.
struct DeviceInstallStatus: Equatable, Sendable {
    enum DotState: Equatable, Sendable {
        case paused
        case updateRequired
        case inactive
        case active

        var dotColor: Color {
            switch self {
            case .paused, .inactive: CubbyTokens.graphiteSecondary
            case .updateRequired: CubbyTokens.warning
            case .active: CubbyTokens.positive
            }
        }

        var isHollowDot: Bool { self == .inactive }
    }

    enum Badge: Equatable, Hashable, Sendable {
        case updateRequired
        case inactive

        var label: String {
            switch self {
            case .updateRequired: "Update required"
            case .inactive: "Inactive"
            }
        }

        var tone: StatusPill.Tone {
            switch self {
            case .updateRequired: .warning
            case .inactive: .neutral
            }
        }

        var symbol: CubbyIcon? {
            switch self {
            case .updateRequired: .warning
            case .inactive: nil
            }
        }
    }

    let isPaused: Bool
    let updateRequired: Bool
    let isInactive: Bool

    init(isPaused: Bool, updateRequired: Bool, isInactive: Bool) {
        self.isPaused = isPaused
        self.updateRequired = updateRequired
        self.isInactive = isInactive
    }

    init(row: EntityRow) {
        self.init(
            isPaused: row.raw["remotePaused"]?.boolValue ?? false,
            updateRequired: row.raw.recordValue("updateRequired")?.boolValue == true,
            isInactive: row.raw.recordValue("inactive")?.boolValue == true)
    }

    /// Leading dot precedence mirrors web's `RecordDot`: Paused > Update required > Inactive > Active.
    var dotState: DotState {
        if isPaused { return .paused }
        if updateRequired { return .updateRequired }
        if isInactive { return .inactive }
        return .active
    }

    /// `Update required` and `Inactive` badges surface independently regardless of pause state.
    var badges: [Badge] {
        var result: [Badge] = []
        if updateRequired { result.append(.updateRequired) }
        if isInactive { result.append(.inactive) }
        return result
    }

    /// Spoken status names every active condition independently (never hiding `Update required` or
    /// `Inactive` behind `Paused`).
    var spokenStatus: String {
        var parts: [String] = []
        if isPaused { parts.append("Paused") }
        if updateRequired { parts.append("Update required") }
        if isInactive { parts.append("Inactive") }
        return parts.isEmpty ? "Active" : parts.joined(separator: ", ")
    }
}

/// Renders the `device.installs` detail slot natively: lists every live `DeviceInstall` attached
/// to this physical `Device`, marks the running app copy with `"This app"`, lets the member pause
/// or resume individual installs, and offers "Pause all" / "Resume all" through
/// `device.setAllPaused`.
struct DeviceInstallsDetailSlot: View {
    let row: EntityRow
    @Environment(AppModel.self) private var model
    @Environment(\.locale) private var locale
    @State private var installs: [EntityRow] = []
    @State private var loading = true
    @State private var loadGeneration = 0
    @State private var loadError: String?
    @State private var actionError: String?
    @State private var busyIDs: Set<String> = []
    @State private var settingAllPaused = false

    private var anyActive: Bool {
        installs.contains { !isPaused($0) }
    }

    private var anyPaused: Bool {
        installs.contains { isPaused($0) }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            if !installs.isEmpty {
                HStack(spacing: CubbyTokens.Space.sm) {
                    if anyActive {
                        Button {
                            Task { await setAllPaused(true) }
                        } label: {
                            Text("Pause all")
                                .frame(minHeight: CubbyTokens.hitTarget)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.bordered)
                        #if os(macOS)
                            .controlSize(.small)
                        #endif
                        .disabled(settingAllPaused || !busyIDs.isEmpty)
                        .accessibilityIdentifier("device.installs.pauseAll")
                    }
                    if anyPaused {
                        Button {
                            Task { await setAllPaused(false) }
                        } label: {
                            Text("Resume all")
                                .frame(minHeight: CubbyTokens.hitTarget)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.bordered)
                        #if os(macOS)
                            .controlSize(.small)
                        #endif
                        .disabled(settingAllPaused || !busyIDs.isEmpty)
                        .accessibilityIdentifier("device.installs.resumeAll")
                    }
                }
            }

            if let actionError {
                ActionFailureNotice(title: "Couldn’t update device installs", message: actionError)
            }

            if let loadError {
                InlineLoadFailure(message: loadError, isRetrying: loading) { await load() }
            }
            if loading && installs.isEmpty {
                LoadingIndicator(label: "Loading installs")
            } else if installs.isEmpty, loadError == nil {
                Text("No app installs are registered on this device yet.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            } else {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    ForEach(installs, id: \.id) { install in
                        installRow(install)
                        if install.id != installs.last?.id {
                            Separator()
                        }
                    }
                }
            }
        }
        .task(id: row.id) { await load() }
        .reloadsForEntityChanges(of: [.device, .deviceInstall]) {
            await load()
        }
    }

    @ViewBuilder
    private func installRow(_ install: EntityRow) -> some View {
        let status = DeviceInstallStatus(row: install)
        let paused = status.isPaused
        let dot = status.dotState
        let displayTitle =
            install.raw.recordValue("displayName")?.stringValue
            ?? install.title
        let ref = RecordReference(entity: .deviceInstall, id: install.id, title: displayTitle)
        let isCurrent = model.currentMarkerLabel(for: .deviceInstall, row: install) != nil
        let details = metadataLine(for: install)

        HStack(alignment: .center, spacing: CubbyTokens.Space.sm) {
            Group {
                if dot.isHollowDot {
                    Circle()
                        .strokeBorder(dot.dotColor, lineWidth: 1.5)
                } else {
                    Circle()
                        .fill(dot.dotColor)
                }
            }
            .frame(width: 8, height: 8)
            .accessibilityLabel(status.spokenStatus)

            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                    RecordReferenceLink(ref: ref, style: .inline)
                    if isCurrent {
                        CurrentDeviceBadge(label: "This app")
                    }
                    ForEach(status.badges, id: \.self) { badge in
                        StatusPill(text: badge.label, tone: badge.tone, symbol: badge.symbol)
                    }
                }
                if !details.isEmpty {
                    Text(details)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            Toggle(
                paused ? "Paused" : "Active",
                isOn: Binding(
                    get: { !paused },
                    set: { active in
                        Task { await setInstallPaused(install.id, remotePaused: !active) }
                    }
                )
            )
            .labelsHidden()
            .disabled(busyIDs.contains(install.id) || settingAllPaused)
            .accessibilityLabel("\(paused ? "Resume" : "Pause") \(displayTitle)")
            .accessibilityValue(paused ? "Paused" : "Active")
            .accessibilityIdentifier("device.installs.toggle.\(install.id)")
        }
    }

    private func isPaused(_ install: EntityRow) -> Bool {
        install.raw["remotePaused"]?.boolValue ?? false
    }

    private func metadataLine(for install: EntityRow) -> String {
        var parts: [String] = []
        if let rawBundle = install.raw["bundle"]?.stringValue {
            parts.append(DeviceMachineIdentity.displayLabel(for: DeviceInstallBundle(rawValue: rawBundle)))
        }
        if let appVersion = install.raw["appVersion"]?.stringValue, !appVersion.isEmpty {
            parts.append("v\(appVersion)")
        }
        if let lastSeen = install.raw["lastSeenAt"]?.stringValue,
            let display = DatePresentation.value(lastSeen, compact: true, locale: locale)
        {
            parts.append("Seen \(display.relative)")
        } else {
            parts.append("Never seen")
        }
        if install.raw["pushRegistered"]?.boolValue == true {
            let alertsOn = install.raw["backgroundAlerts"]?.boolValue == true
            parts.append(alertsOn ? "Push alerts on" : "Push ready")
        }
        if install.raw["automaticWork"]?.boolValue == false {
            parts.append("Manual work only")
        }
        return parts.joined(separator: " · ")
    }

    private func load() async {
        loadGeneration += 1
        let generation = loadGeneration
        loading = true
        defer {
            if loadGeneration == generation { loading = false }
        }
        do {
            let filters = EntityFilterState([
                EntityKey.deviceInstall.filterParameter("deviceId"): [row.id]
            ])
            let client = model.client
            let fetched = try await ListPage<EntityRow>.collectAll(pageSize: 50) { page, size in
                try await client.list(
                    EntityCatalog[.deviceInstall], page: page, pageSize: size,
                    sort: "-lastSeenAt", filters: filters)
            }
            try Task.checkCancellation()
            guard generation == loadGeneration else { return }
            var seen: Set<String> = []
            installs = fetched.filter { seen.insert($0.id).inserted }
            loadError = nil
        } catch {
            guard !Task.isCancelled, !error.isCancellation, generation == loadGeneration else { return }
            loadError = error.userMessage
            Diagnostics.report(error, context: "device.installs.load")
        }
    }

    private func setAllPaused(_ remotePaused: Bool) async {
        guard !settingAllPaused, busyIDs.isEmpty else { return }
        settingAllPaused = true
        actionError = nil
        defer { settingAllPaused = false }
        do {
            _ = try await model.client.setAllDeviceInstallsPaused(
                DeviceSetAllPausedInput(
                    deviceId: DeviceShortcode(row.id),
                    remotePaused: remotePaused))
            model.recordEntityMutation(keys: [.device, .deviceInstall])
            await load()
        } catch {
            guard !error.isCancellation else { return }
            actionError = error.userMessage
            Diagnostics.report(error, context: "device.installs.setAllPaused")
        }
    }

    private func setInstallPaused(_ installID: String, remotePaused: Bool) async {
        guard !settingAllPaused, busyIDs.insert(installID).inserted else { return }
        actionError = nil
        defer { busyIDs.remove(installID) }
        do {
            try await model.client.update(
                EntityCatalog[.deviceInstall],
                id: installID,
                patch: EntityPatch(values: ["remotePaused": .bool(remotePaused)]))
            model.recordEntityMutation(keys: [.device, .deviceInstall])
            await load()
        } catch {
            guard !error.isCancellation else { return }
            actionError = error.userMessage
            Diagnostics.report(error, context: "device.installs.togglePaused")
        }
    }
}
