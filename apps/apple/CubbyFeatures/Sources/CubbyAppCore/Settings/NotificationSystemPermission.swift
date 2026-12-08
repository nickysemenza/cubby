import SwiftUI
import UserNotifications

#if os(iOS)
    import UIKit
#else
    import AppKit
#endif

/// Runs `action` when the view appears and whenever the app becomes active again, so a change
/// made in System Settings shows on return. A Mac app regaining focus keeps its scene phase, so
/// macOS also listens for app activation.
private struct AppActivationTask: ViewModifier {
    let action: @MainActor () async -> Void
    @Environment(\.scenePhase) private var scenePhase

    func body(content: Content) -> some View {
        content
            .task(id: scenePhase) { await action() }
            #if os(macOS)
                .onReceive(
                    NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)
                ) { _ in Task { await action() } }
            #endif
    }
}

package extension View {
    func onAppActivation(_ action: @escaping @MainActor () async -> Void) -> some View {
        modifier(AppActivationTask(action: action))
    }
}

/// The system's notification permission, as both notification surfaces read, word and open it.
@MainActor
package enum NotificationSystemPermission {
    package static func status() async -> UNAuthorizationStatus {
        await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
    }

    package static func label(_ status: UNAuthorizationStatus?) -> String {
        switch status {
        case .authorized: "Allowed"
        case .denied: "Disabled in system settings"
        case .notDetermined: "Not requested"
        case .provisional: "Quiet delivery"
        case .ephemeral: "Allowed temporarily"
        case nil: "Checking…"
        @unknown default: "Unknown"
        }
    }

    package static func openSystemSettings() {
        #if os(iOS)
            if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
        #else
            if let url = NSWorkspace.shared.urlForApplication(
                withBundleIdentifier: "com.apple.systempreferences")
            {
                NSWorkspace.shared.open(url)
            }
        #endif
    }
}
