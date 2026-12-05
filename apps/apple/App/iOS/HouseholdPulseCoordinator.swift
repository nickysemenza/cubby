import ActivityKit
import CubbyKit
import Foundation
import Observation
import WidgetKit

/// Reads `observability.householdPulse` for the Home Screen widget and the "Out for delivery"
/// Live Activities. The widget extension has no session, so the app stores each read in the
/// shared `HouseholdPulseSnapshotStore` and reloads the widget.
///
/// Overnight the server serves only its retained snapshot: a cold snapshot (`data == nil`) or a
/// 503 keeps the stored pulse, and only a fresh pulse may start or end a delivery Activity, so a
/// quiet night never ends an Activity for a parcel that is still on the truck.
@MainActor
final class HouseholdPulseCoordinator {
    static let shared = HouseholdPulseCoordinator()

    private let store: HouseholdPulseSnapshotStore
    private weak var model: AppModel?
    private var observing = false
    private var refreshing: Task<Void, Never>?
    private var lastRead = Date.distantPast

    init(store: HouseholdPulseSnapshotStore = .shared) {
        self.store = store
    }

    func start(model: AppModel) {
        self.model = model
        if !observing {
            observing = true
            armObservation()
        }
        refresh(force: true)
    }

    /// Activation and Today's refreshes. Unforced reads wait five minutes; forced reads ten seconds,
    /// so an activation that also refreshes Today reads once.
    func refresh(force: Bool = false) {
        guard let model, model.phase == .signedIn, refreshing == nil else { return }
        guard Date.now.timeIntervalSince(lastRead) >= (force ? 10 : 5 * 60) else { return }
        lastRead = .now
        let client = model.client
        refreshing = Task {
            defer { refreshing = nil }
            let result: Result<HouseholdPulse, any Error>
            do {
                result = .success(try await client.householdPulse(.init()))
            } catch is CancellationError {
                return
            } catch {
                result = .failure(error)
            }
            let outcome = HouseholdPulseRefresh.resolve(result, previous: store.load(), now: .now)
            if case .failed = outcome, case .failure(let error) = result {
                Diagnostics.report(error, context: "observability.householdPulse")
            }
            await apply(outcome)
        }
    }

    private func armObservation() {
        withObservationTracking {
            _ = model?.phase
            _ = model?.host
        } onChange: { [weak self] in
            Task { @MainActor [weak self] in
                guard let self else { return }
                armObservation()
                switch model?.phase {
                case .signedIn: refresh(force: true)
                case .signedOut: await clear()
                case .restoring, nil: break
                }
            }
        }
    }

    private func apply(_ outcome: HouseholdPulseRefresh.Outcome) async {
        // A read that lands after sign-out must not put household data back on the Home Screen.
        guard model?.phase == .signedIn else { return }
        if let snapshot = outcome.snapshot, snapshot != store.load() {
            store.save(snapshot)
            WidgetCenter.shared.reloadTimelines(ofKind: HouseholdPulseSnapshot.widgetKind)
        }
        if case .fresh(let snapshot) = outcome { await reconcileDeliveries(snapshot) }
    }

    /// Sign-out removes household data from the Home Screen and the Lock Screen.
    private func clear() async {
        refreshing?.cancel()
        lastRead = .distantPast
        store.save(nil)
        WidgetCenter.shared.reloadTimelines(ofKind: HouseholdPulseSnapshot.widgetKind)
        for id in Self.runningActivities().map(\.id) { await Self.endActivity(id, state: nil) }
    }

    private func reconcileDeliveries(_ snapshot: HouseholdPulseSnapshot) async {
        let running = Self.runningActivities()
        let plan = DeliveryActivityPlan.plan(for: snapshot, tracked: Set(running.map(\.shipment)))
        let now = Date.now
        for code in plan.end {
            for activity in running where activity.shipment == code {
                await Self.endActivity(activity.id, state: nil)
            }
        }
        for item in plan.delivered {
            for activity in running where activity.shipment == item.shipmentShortcode {
                await Self.endActivity(activity.id, state: .init(item, now: now))
            }
        }
        for item in plan.update {
            let state = DeliveryActivityAttributes.ContentState(item, now: now)
            for activity in running
            where activity.shipment == item.shipmentShortcode && activity.state != state {
                await Self.updateActivity(activity.id, state: state)
            }
        }
        guard !plan.start.isEmpty, ActivityAuthorizationInfo().areActivitiesEnabled else { return }
        for item in plan.start {
            do {
                _ = try Activity.request(
                    attributes: DeliveryActivityAttributes(item),
                    content: ActivityContent(
                        state: .init(item, now: now), staleDate: now.addingTimeInterval(4 * 60 * 60)),
                    pushType: nil)
            } catch {
                Diagnostics.report(error, context: "shipments.liveActivity.start")
            }
        }
    }

    // ActivityKit's Activity handles are not Sendable. Resolve each handle in the nonisolated
    // operation instead of sending an actor-owned handle across executors.
    private static func runningActivities() -> [(
        id: String, shipment: String, state: DeliveryActivityAttributes.ContentState
    )] {
        Activity<DeliveryActivityAttributes>.activities
            .filter { $0.activityState == .active || $0.activityState == .stale }
            .map { ($0.id, $0.attributes.shipmentShortcode, $0.content.state) }
    }

    nonisolated private static func updateActivity(
        _ id: String, state: DeliveryActivityAttributes.ContentState
    ) async {
        guard let activity = Activity<DeliveryActivityAttributes>.activities.first(where: { $0.id == id })
        else { return }
        await activity.update(
            ActivityContent(state: state, staleDate: Date.now.addingTimeInterval(4 * 60 * 60)))
    }

    /// A delivered shipment stays on the Lock Screen briefly; one no longer out leaves at once.
    nonisolated private static func endActivity(
        _ id: String, state: DeliveryActivityAttributes.ContentState?
    ) async {
        guard let activity = Activity<DeliveryActivityAttributes>.activities.first(where: { $0.id == id })
        else { return }
        if let state {
            await activity.end(
                ActivityContent(state: state, staleDate: nil),
                dismissalPolicy: .after(state.dismissalDate(at: .now)))
        } else {
            await activity.end(nil, dismissalPolicy: .immediate)
        }
    }
}

extension DeliveryActivityAttributes {
    init(_ item: HouseholdPulseSnapshot.Delivery) {
        self.init(
            shipmentShortcode: item.shipmentShortcode, purchaseShortcode: item.purchaseShortcode,
            vendorName: item.vendorName, carrier: item.carrier,
            destination: CubbyLink.entity(.shipment, id: item.shipmentShortcode).url.absoluteString)
    }
}

extension DeliveryActivityAttributes.ContentState {
    /// Out for delivery means today, so only a different expected day is worth a label.
    init(_ item: HouseholdPulseSnapshot.Delivery, now: Date) {
        let eta = item.etaDate.flatMap { day -> String? in
            guard day != HouseholdDay.string(for: now), let date = HouseholdDay.date(from: day) else {
                return nil
            }
            var style = Date.FormatStyle.dateTime.weekday(.abbreviated).month(.abbreviated).day()
            style.timeZone = HouseholdDay.timeZone
            return "Due \(date.formatted(style))"
        }
        self.init(
            statusLabel: item.delivered ? "Delivered" : "Out for delivery", etaLabel: eta,
            hasEmail: item.hasEmail, hasShop: item.hasShop, hasCharge: item.hasCharge,
            delivered: item.delivered)
    }
}
