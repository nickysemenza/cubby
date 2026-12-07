import ActivityKit
import Foundation
import UIKit

/// The one rule set every Live Activity owner (delivery, device work, photo import, Cook, Count)
/// follows before and after `Activity.request`.
///
/// - Only an active scene asks: ActivityKit refuses a background request with `visibility`.
/// - A refusal that is the system's policy (`visibility`, `targetMaximumExceeded`,
///   `globalMaximumExceeded`, `denied`, unsupported targets) is expected, never a Sentry event.
/// - A refused owner waits before asking again (`Backoff`), so a reconcile loop that ticks every
///   few seconds cannot turn one quota refusal into hundreds of requests and reports.
enum LiveActivityRequestPolicy {
    /// Whether ActivityKit will accept a request from this process now. Read on the main actor
    /// right before the request leaves it; a scene-phase flag can lag a backgrounding by a turn.
    @MainActor static var canRequest: Bool {
        UIApplication.shared.applicationState == .active
    }

    /// Refusals that reflect the user's settings or ActivityKit's quotas and visibility rules.
    nonisolated static func isExpectedRefusal(_ error: any Error) -> Bool {
        guard let error = error as? ActivityAuthorizationError else { return false }
        switch error {
        case .visibility, .denied, .unsupported, .unsupportedTarget, .targetMaximumExceeded,
            .globalMaximumExceeded:
            return true
        default:
            return false
        }
    }

    /// Whether the refusal is about how many activities exist, which ending a stale one can free.
    nonisolated static func isQuotaRefusal(_ error: any Error) -> Bool {
        guard let error = error as? ActivityAuthorizationError else { return false }
        return error == .targetMaximumExceeded || error == .globalMaximumExceeded
    }

    /// Bounded retries for one owner's starts: 30 seconds after the first refusal, doubling to a
    /// 15-minute ceiling, reset by a start that succeeds.
    struct Backoff {
        private(set) var notBefore = Date.distantPast
        private var delay: TimeInterval = 0

        static let first: TimeInterval = 30
        static let ceiling: TimeInterval = 15 * 60

        func allows(at now: Date) -> Bool { now >= notBefore }

        mutating func refused(at now: Date) {
            delay = min(max(delay * 2, Self.first), Self.ceiling)
            notBefore = now.addingTimeInterval(delay)
        }

        mutating func succeeded() {
            delay = 0
            notBefore = .distantPast
        }
    }
}

/// What one `Activity.request` came to.
enum LiveActivityStartOutcome: Sendable {
    /// Started; carries the new activity's id.
    case started(String)
    /// Live Activities are off for this app.
    case disabled
    /// ActivityKit's policy said no (`LiveActivityRequestPolicy.isExpectedRefusal`): back off.
    case refused(any Error)
    /// A real fault worth reporting.
    case failed(any Error)

    /// Runs `request` (which returns the new activity's id) and sorts what it throws.
    nonisolated static func run(
        areEnabled: Bool, _ request: () throws -> String
    ) -> LiveActivityStartOutcome {
        guard areEnabled else { return .disabled }
        do {
            return .started(try request())
        } catch let error where LiveActivityRequestPolicy.isExpectedRefusal(error) {
            return .refused(error)
        } catch {
            return .failed(error)
        }
    }
}
