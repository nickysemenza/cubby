import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import SwiftUI
import UserNotifications

#if os(iOS)
    import ActivityKit
    import UIKit
#else
    import AppKit
#endif

struct NotificationSettingsSection: View {
    @State private var permission: UNAuthorizationStatus?
    @State private var requestingPermission = false
    @State private var permissionError: String?
    #if os(iOS)
        @State private var systemActivitiesEnabled: Bool?
    #endif

    var body: some View {
        let preferences = NotificationPreferences.shared
        Section {
            LabeledContent("Notifications", value: NotificationSystemPermission.label(permission))
            Toggle(
                "Import notifications",
                isOn: Binding(
                    get: { preferences.importNotificationsEnabled },
                    set: { setPreference(\.importNotificationsEnabled, enabled: $0) })
            )
            .disabled(requestingPermission)
            .accessibilityIdentifier("settings.importNotifications")
            Toggle(
                "Background results",
                isOn: Binding(
                    get: { preferences.backgroundResultsEnabled },
                    set: { setPreference(\.backgroundResultsEnabled, enabled: $0) })
            )
            .disabled(requestingPermission)
            .accessibilityIdentifier("settings.backgroundResults")
            if requestingPermission { LoadingIndicator(label: "Updating notifications") }
            if let registrationError = PhotoImportNotificationCoordinator.shared.registrationError {
                ActionFailureNotice(
                    title: "Notification registration failed",
                    message: registrationError
                )
            }
            if let permissionError {
                ActionFailureNotice(
                    title: "Notification permission needed",
                    message: permissionError
                )
            }
            #if os(iOS)
                LabeledContent(
                    "Live Activities",
                    value: systemActivitiesEnabled.map { $0 ? "Allowed" : "Disabled in system settings" }
                        ?? "Checking…")
            #endif
            Button("Open System Settings", systemImage: CubbyIcon.externalLink.systemName) {
                NotificationSystemPermission.openSystemSettings()
            }
            .accessibilityIdentifier("settings.notificationSystemSettings")
        } header: {
            SettingsSectionHeader(sectionTitle)
        } footer: {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(
                    "Import notifications alert you when an import is ready or needs attention. This is the default for new imports; each import can override it."
                )
                Text(
                    "Background results include purchase and task details and available images. Related additions arrive together on this device."
                )
                #if os(iOS)
                    Text("Live Activities show ongoing progress and are controlled in system settings.")
                #endif
            }
        }
        .onAppActivation { await refreshPermissions() }
    }

    private var sectionTitle: String {
        #if os(iOS)
            "Notifications & Live Activities"
        #else
            "Notifications"
        #endif
    }

    private func setPreference(
        _ preference: ReferenceWritableKeyPath<NotificationPreferences, Bool>, enabled: Bool
    ) {
        guard !requestingPermission else { return }
        requestingPermission = true
        permissionError = nil
        Task {
            defer { requestingPermission = false }
            do {
                let allowed = enabled ? try await NotificationSystemPermission.request() : false
                NotificationPreferences.shared[keyPath: preference] = allowed
                if enabled && !allowed { permissionError = "Notifications are disabled in system settings." }
            } catch {
                Diagnostics.report(error, context: "settings.notifications.permission")
                permissionError = error.userMessage
            }
            await refreshPermissions()
        }
    }

    private func refreshPermissions() async {
        let status = await NotificationSystemPermission.status()
        permission = status
        if status == .authorized || status == .provisional {
            permissionError = nil
        }
        await PhotoImportNotificationCoordinator.shared.refreshRegistration()
        #if os(iOS)
            systemActivitiesEnabled = ActivityAuthorizationInfo().areActivitiesEnabled
        #endif
    }
}
