import ActivityKit
import CubbyKit
import Foundation
import Observation

/// The Cook Live Activity follows the open cook-mode session: started when cooking opens,
/// updated on each step, ended when cooking ends. At most one runs; opening another recipe
/// replaces it. Activities are held by id and looked up off the main actor, as the device-work
/// coordinator does, because `Activity` is not `Sendable`.
@MainActor
final class CookLiveActivity {
    static let shared = CookLiveActivity()
    private var activityID: String?
    private var recipeID: String?

    func show(recipeID: String, title: String, step: Int, stepCount: Int, stepText: String) {
        let state = CookActivityAttributes.ContentState(
            step: step + 1, stepCount: stepCount,
            // Steps are Markdown; the Lock Screen shows their plain text.
            stepText: (try? AttributedString(markdown: stepText)).map { String($0.characters) } ?? stepText)
        if let activityID, self.recipeID == recipeID {
            Task { await Self.update(activityID, state: state) }
            return
        }
        end()
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }
        // One left by a terminated launch has no owner; it would stay on the Lock Screen.
        for orphan in Activity<CookActivityAttributes>.activities.map(\.id) {
            Task { await Self.end(orphan) }
        }
        do {
            let activity = try Activity.request(
                attributes: CookActivityAttributes(
                    recipeID: recipeID, recipeTitle: title, startedAt: .now,
                    destination: CubbyLink.entity(.recipe, id: recipeID).url.absoluteString),
                content: ActivityContent(state: state, staleDate: nil),
                pushType: nil)
            activityID = activity.id
            self.recipeID = recipeID
        } catch {
            Diagnostics.report(error, context: "cook.liveActivity.start")
        }
    }

    func end() {
        guard let activityID else { return }
        self.activityID = nil
        recipeID = nil
        Task { await Self.end(activityID) }
    }

    nonisolated private static func update(_ id: String, state: CookActivityAttributes.ContentState) async {
        guard let activity = Activity<CookActivityAttributes>.activities.first(where: { $0.id == id })
        else { return }
        await activity.update(ActivityContent(state: state, staleDate: nil))
    }

    nonisolated private static func end(_ id: String) async {
        guard let activity = Activity<CookActivityAttributes>.activities.first(where: { $0.id == id })
        else { return }
        await activity.end(nil, dismissalPolicy: .immediate)
    }
}

/// The Count Live Activity follows one recount session: bins committed out of the scope's bins.
/// It starts once the session has bins, ends when the pass completes (the final tally stays
/// briefly on the Lock Screen) or when the recount screen goes away. Tapping it reopens Camera
/// Count on the same scope, which resumes the persisted session.
@MainActor
final class CountLiveActivity {
    static let shared = CountLiveActivity()
    private var activityID: String?
    private weak var session: RecountSession?
    private var last: CountActivityAttributes.ContentState?

    func track(_ session: RecountSession) {
        guard self.session !== session else { return }
        end()
        self.session = session
        observe()
    }

    func end() {
        session = nil
        last = nil
        guard let activityID else { return }
        self.activityID = nil
        Task { await Self.end(activityID, state: nil) }
    }

    private func observe() {
        guard let session else { return }
        withObservationTracking {
            reconcile(session)
        } onChange: { [weak self] in
            Task { @MainActor [weak self] in self?.observe() }
        }
    }

    private func reconcile(_ session: RecountSession) {
        let total = session.bins.count
        guard let scope = session.scope, total > 0 else { return }
        let complete = session.phase == .complete
        let state = CountActivityAttributes.ContentState(
            counted: min(total, session.completed.count), total: total,
            binName: session.currentBin?.name ?? "", isComplete: complete)
        guard state != last else { return }
        last = state
        if let activityID {
            if complete {
                self.activityID = nil
                Task { await Self.end(activityID, state: state) }
            } else {
                Task { await Self.update(activityID, state: state) }
            }
            return
        }
        guard !complete, ActivityAuthorizationInfo().areActivitiesEnabled else { return }
        // One left by a terminated launch has no owner; it would stay on the Lock Screen.
        for orphan in Activity<CountActivityAttributes>.activities.map(\.id) {
            Task { await Self.end(orphan, state: nil) }
        }
        do {
            let activity = try Activity.request(
                attributes: CountActivityAttributes(
                    scopeName: scope.name,
                    destination: CubbyLink.camera(mode: .count, locationId: scope.id).url.absoluteString),
                content: ActivityContent(state: state, staleDate: nil), pushType: nil)
            activityID = activity.id
        } catch {
            Diagnostics.report(error, context: "count.liveActivity.start")
        }
    }

    nonisolated private static func update(_ id: String, state: CountActivityAttributes.ContentState) async {
        guard let activity = Activity<CountActivityAttributes>.activities.first(where: { $0.id == id })
        else { return }
        await activity.update(ActivityContent(state: state, staleDate: nil))
    }

    /// A final state stays on the Lock Screen for ten minutes; without one the activity goes now.
    nonisolated private static func end(_ id: String, state: CountActivityAttributes.ContentState?) async {
        guard let activity = Activity<CountActivityAttributes>.activities.first(where: { $0.id == id })
        else { return }
        if let state {
            await activity.end(
                ActivityContent(state: state, staleDate: nil),
                dismissalPolicy: .after(.now.addingTimeInterval(10 * 60)))
        } else {
            await activity.end(nil, dismissalPolicy: .immediate)
        }
    }
}
