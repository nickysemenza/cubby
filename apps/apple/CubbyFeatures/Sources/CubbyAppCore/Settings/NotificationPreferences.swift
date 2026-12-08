import Foundation
import Observation

@MainActor
@Observable
package final class NotificationPreferences {
    package static let shared = NotificationPreferences()
    private let defaults: UserDefaults

    package var backgroundResultsEnabled: Bool {
        didSet { defaults.set(backgroundResultsEnabled, forKey: "backgroundResultsEnabled") }
    }

    package var importNotificationsEnabled: Bool {
        didSet { defaults.set(importNotificationsEnabled, forKey: "importNotificationsEnabled") }
    }

    package init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        backgroundResultsEnabled = defaults.bool(forKey: "backgroundResultsEnabled")
        importNotificationsEnabled = defaults.bool(forKey: "importNotificationsEnabled")
    }
}
