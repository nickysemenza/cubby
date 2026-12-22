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

    /// Records whose choices these are, and turns both off when someone else signs in on this
    /// device. Choices saved before owners were recorded stay with the first account named.
    package func claim(for owner: String) {
        let key = "notificationPreferencesOwner"
        let previous = defaults.string(forKey: key)
        guard previous != owner else { return }
        defaults.set(owner, forKey: key)
        guard previous != nil else { return }
        backgroundResultsEnabled = false
        importNotificationsEnabled = false
    }
}
