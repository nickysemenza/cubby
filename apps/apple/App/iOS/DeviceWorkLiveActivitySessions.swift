import ActivityKit
import CubbyAppCore
import CubbyAppServices
import CubbyKit
import Foundation
import Observation

/// The Cook Live Activity follows the open cook-mode session: started when cooking opens,
/// updated on each step, ended when cooking ends. At most one runs; opening another recipe
/// replaces it. Activities are held by id and looked up off the main actor, as the device-work
/// coordinator does, because `Activity` is not `Sendable`.
@MainActor
final class CookLiveActivity: CookStepActivity {
    static let shared = CookLiveActivity()
    private var activityID: String?
    private var recipeID: String?
    private var latestState: CookActivityAttributes.ContentState?
    private var generation = 0
    private var startTask: Task<Void, Never>?
    private var startBackoff = LiveActivityRequestPolicy.Backoff()

    func show(recipeID: String, title: String, step: Int, stepCount: Int, stepText: String) {
        let state = CookActivityAttributes.ContentState(
            step: step + 1, stepCount: stepCount,
            // Steps are Markdown; the Lock Screen shows their plain text.
            stepText: (try? AttributedString(markdown: stepText)).map { String($0.characters) } ?? stepText)
        if self.recipeID == recipeID {
            latestState = state
            if let activityID {
                Task { await Self.update(activityID, state: state) }
            }
            return
        }
        end()
        // A refused start (backgrounded, over quota) waits out its backoff; a later step asks again.
        guard LiveActivityRequestPolicy.canRequest, startBackoff.allows(at: .now) else { return }
        self.recipeID = recipeID
        latestState = state
        generation += 1
        let startGen = generation
        let attributes = CookActivityAttributes(
            recipeID: recipeID, recipeTitle: title, startedAt: .now,
            destination: CubbyLink.entity(.recipe, id: recipeID).url.absoluteString)
        startTask = Task { [weak self] in
            let outcome = await Self.start(attributes: attributes, state: state)
            guard let self else {
                if case .started(let id) = outcome { await Self.end(id) }
                return
            }
            switch outcome {
            case .started(let id):
                self.startBackoff.succeeded()
                guard self.generation == startGen, self.recipeID == recipeID else {
                    await Self.end(id)
                    return
                }
                self.activityID = id
                if let latest = self.latestState, latest != state {
                    await Self.update(id, state: latest)
                }
            case .disabled, .refused:
                // Off, backgrounded or over quota: cooking goes on without a Lock Screen card.
                if case .refused = outcome { self.startBackoff.refused(at: .now) }
                if self.generation == startGen {
                    self.recipeID = nil
                    self.latestState = nil
                }
            case .failed(let error):
                self.startBackoff.refused(at: .now)
                if self.generation == startGen {
                    self.recipeID = nil
                    self.latestState = nil
                }
                Diagnostics.report(error, context: "cook.liveActivity.start")
            }
        }
    }

    func end() {
        generation += 1
        startTask?.cancel()
        startTask = nil
        recipeID = nil
        latestState = nil
        guard let activityID else { return }
        self.activityID = nil
        Task { await Self.end(activityID) }
    }

    @concurrent private static func start(
        attributes: CookActivityAttributes, state: CookActivityAttributes.ContentState
    ) async -> LiveActivityStartOutcome {
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return .disabled }
        // One left by a terminated launch has no owner; it would stay on the Lock Screen.
        for orphan in Activity<CookActivityAttributes>.activities {
            await orphan.end(nil, dismissalPolicy: .immediate)
        }
        return LiveActivityStartOutcome.run(areEnabled: true) {
            try Activity.request(
                attributes: attributes,
                content: ActivityContent(state: state, staleDate: nil),
                pushType: nil
            ).id
        }
    }

    @concurrent private static func update(_ id: String, state: CookActivityAttributes.ContentState) async {
        guard let activity = Activity<CookActivityAttributes>.activities.first(where: { $0.id == id })
        else { return }
        await activity.update(ActivityContent(state: state, staleDate: nil))
    }

    @concurrent private static func end(_ id: String) async {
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
    private var generation = 0
    private var starting = false
    private var startBackoff = LiveActivityRequestPolicy.Backoff()

    func track(_ session: RecountSession) {
        guard self.session !== session else { return }
        end()
        self.session = session
        observe()
    }

    func end() {
        generation += 1
        starting = false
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
        guard !complete, !starting, LiveActivityRequestPolicy.canRequest, startBackoff.allows(at: .now)
        else { return }
        starting = true
        generation += 1
        let startGen = generation
        let attributes = CountActivityAttributes(
            scopeName: scope.name,
            destination: CubbyLink.camera(mode: .count, locationId: scope.id).url.absoluteString)
        Task { [weak self] in
            let outcome = await Self.start(attributes: attributes, state: state)
            guard let self else {
                if case .started(let id) = outcome { await Self.end(id, state: nil) }
                return
            }
            if self.generation == startGen {
                self.starting = false
            }
            switch outcome {
            case .started(let id):
                self.startBackoff.succeeded()
                guard self.generation == startGen, self.session != nil else {
                    await Self.end(id, state: nil)
                    return
                }
                if let latest = self.last, latest.isComplete {
                    await Self.end(id, state: latest)
                } else {
                    self.activityID = id
                    if let latest = self.last, latest != state {
                        await Self.update(id, state: latest)
                    }
                }
            case .disabled:
                break
            case .refused:
                // Backgrounded or over quota: wait out the backoff before the next bin asks.
                self.startBackoff.refused(at: .now)
            case .failed(let error):
                self.startBackoff.refused(at: .now)
                Diagnostics.report(error, context: "count.liveActivity.start")
            }
        }
    }

    @concurrent private static func start(
        attributes: CountActivityAttributes, state: CountActivityAttributes.ContentState
    ) async -> LiveActivityStartOutcome {
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return .disabled }
        // One left by a terminated launch has no owner; it would stay on the Lock Screen.
        for orphan in Activity<CountActivityAttributes>.activities {
            await orphan.end(nil, dismissalPolicy: .immediate)
        }
        return LiveActivityStartOutcome.run(areEnabled: true) {
            try Activity.request(
                attributes: attributes,
                content: ActivityContent(state: state, staleDate: nil), pushType: nil
            ).id
        }
    }

    @concurrent private static func update(_ id: String, state: CountActivityAttributes.ContentState) async {
        guard let activity = Activity<CountActivityAttributes>.activities.first(where: { $0.id == id })
        else { return }
        await activity.update(ActivityContent(state: state, staleDate: nil))
    }

    /// A final state stays on the Lock Screen for ten minutes; without one the activity goes now.
    @concurrent private static func end(_ id: String, state: CountActivityAttributes.ContentState?) async {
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
