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

/// Activities by id. `Activity` is not Sendable and its lookups are synchronous XPC, so each call
/// resolves its handle off the main actor instead of carrying one across executors.
nonisolated extension ActivityAttributes where Self: Sendable, ContentState: Sendable {
    /// Starts the only activity of this kind. One left by a terminated launch has no owner and
    /// would stay on the Lock Screen, so it ends first.
    @concurrent static func startSole(_ attributes: Self, state: ContentState) async
        -> LiveActivityStartOutcome
    {
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return .disabled }
        guard !Task.isCancelled else { return .disabled }
        await endAll()
        guard !Task.isCancelled else { return .disabled }
        return LiveActivityStartOutcome.run(areEnabled: true) {
            try Activity.request(
                attributes: attributes, content: ActivityContent(state: state, staleDate: nil), pushType: nil
            ).id
        }
    }

    @concurrent static func update(_ id: String, state: ContentState, staleDate: Date? = nil) async {
        await Activity<Self>.activities.first { $0.id == id }?
            .update(ActivityContent(state: state, staleDate: staleDate))
    }

    /// Ends one activity now.
    @concurrent static func end(_ id: String) async {
        await Activity<Self>.activities.first { $0.id == id }?.end(nil, dismissalPolicy: .immediate)
    }

    /// Ends one activity on `state`, which stays on the Lock Screen until `dismissal`.
    @concurrent static func end(_ id: String, state: ContentState, until dismissal: Date) async {
        await Activity<Self>.activities.first { $0.id == id }?
            .end(ActivityContent(state: state, staleDate: nil), dismissalPolicy: .after(dismissal))
    }

    @concurrent static func endAll() async {
        for activity in Activity<Self>.activities {
            await activity.end(nil, dismissalPolicy: .immediate)
        }
    }
}
