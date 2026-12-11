import CubbyKitCore
import Foundation

/// The phone's cached copy of the server's message cues. The app refreshes it on launch and when
/// it returns to the foreground; the Shortcuts automation reads whatever was cached last, falling
/// back to the rules compiled into the app.
public nonisolated enum MessageIntakeRulesStore {
    static let key = "cubby.messageIntake.rules"

    public static func load(from defaults: UserDefaults = .standard) -> MessageIntakeFilter.Rules {
        guard let data = defaults.data(forKey: key),
            let rules = try? JSONDecoder().decode(MessageIntakeFilter.Rules.self, from: data)
        else { return .defaults }
        return rules
    }

    public static func save(_ rules: MessageIntakeFilter.Rules, to defaults: UserDefaults = .standard) {
        guard let data = try? JSONEncoder().encode(rules) else { return }
        defaults.set(data, forKey: key)
    }

    public static func filter(from defaults: UserDefaults = .standard) -> MessageIntakeFilter {
        MessageIntakeFilter(rules: load(from: defaults))
    }

    /// Reads `imports.messageIntakeRules` and caches it. The server's OTP lists are not stored:
    /// the compiled-in deny-list always applies.
    public static func refresh(using client: CubbyClient, defaults: UserDefaults = .standard)
        async throws
    {
        let remote = try await client.messageIntakeRules([:])
        save(
            MessageIntakeFilter.Rules(
                version: remote.version,
                cues: remote.cues.map {
                    .init(domain: $0.domain.rawValue, label: $0.label, pattern: $0.pattern)
                },
                automatedSenderMaxLength: remote.automatedSenderMaxLength),
            to: defaults)
    }
}
