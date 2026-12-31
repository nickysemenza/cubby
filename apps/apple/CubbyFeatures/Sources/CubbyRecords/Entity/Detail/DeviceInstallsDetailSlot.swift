import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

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
                        Button("Pause all") {
                            Task { await setAllPaused(true) }
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(settingAllPaused || !busyIDs.isEmpty)
                        .accessibilityIdentifier("device.installs.pauseAll")
                    }
                    if anyPaused {
                        Button("Resume all") {
                            Task { await setAllPaused(false) }
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(settingAllPaused || !busyIDs.isEmpty)
                        .accessibilityIdentifier("device.installs.resumeAll")
                    }
                }
            }

            if let actionError {
                Text(actionError)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.destructive)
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
                            Divider()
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

    private enum InstallDisplayStatus {
        case paused
        case updateRequired
        case inactive
        case active

        var label: String {
            switch self {
            case .paused: "Paused"
            case .updateRequired: "Update required"
            case .inactive: "Inactive"
            case .active: "Active"
            }
        }

        var tone: StatusPill.Tone {
            switch self {
            case .paused, .inactive: .neutral
            case .updateRequired: .warning
            case .active: .positive
            }
        }

        var dotColor: Color {
            switch self {
            case .paused, .inactive: CubbyTokens.graphiteSecondary
            case .updateRequired: CubbyTokens.warning
            case .active: CubbyTokens.positive
            }
        }

        var isHollowDot: Bool { self == .inactive }
    }

    private func displayStatus(for install: EntityRow) -> InstallDisplayStatus {
        if isPaused(install) { return .paused }
        if install.raw.recordValue("updateRequired")?.boolValue == true { return .updateRequired }
        if install.raw.recordValue("inactive")?.boolValue == true { return .inactive }
        return .active
    }

    @ViewBuilder
    private func installRow(_ install: EntityRow) -> some View {
        let paused = isPaused(install)
        let status = displayStatus(for: install)
        let displayTitle =
            install.raw.recordValue("displayName")?.stringValue
            ?? install.title
        let ref = RecordReference(entity: .deviceInstall, id: install.id, title: displayTitle)
        let isCurrent = model.currentMarkerLabel(for: .deviceInstall, row: install) != nil
        let details = metadataLine(for: install)

        HStack(alignment: .center, spacing: CubbyTokens.Space.sm) {
            Group {
                if status.isHollowDot {
                    Circle()
                        .strokeBorder(status.dotColor, lineWidth: 1.5)
                } else {
                    Circle()
                        .fill(status.dotColor)
                }
            }
            .frame(width: 8, height: 8)
            .accessibilityLabel(status.label)

            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                HStack(spacing: CubbyTokens.Space.xs) {
                    RecordReferenceLink(ref: ref, style: .inline)
                    if isCurrent {
                        CurrentDeviceBadge(label: "This app")
                    }
                    if status == .updateRequired || status == .inactive {
                        StatusPill(
                            text: status.label,
                            tone: status.tone,
                            symbol: status == .updateRequired ? .warning : nil)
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
            .accessibilityValue(status.label)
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
        if install.raw.recordValue("updateRequired")?.boolValue == true {
            parts.append("Update required")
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
