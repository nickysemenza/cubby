import ActivityKit
import CubbyKit
import Foundation
import ImageIO
import Observation
import UIKit
import WidgetKit

/// Reads `observability.householdPulse` for the Home Screen widget and the consolidated
/// "Out for delivery" Live Activity. The widget extension has no session, so the app stores each
/// read in `HouseholdPulseSnapshotStore` and small delivery thumbnails in
/// `HouseholdPulseThumbnailStore`, then reloads the widget.
///
/// Overnight the server serves only its retained snapshot: a cold snapshot (`data == nil`) or a
/// 503 keeps the stored pulse, and only a fresh pulse may start or end the delivery Activity, so a
/// quiet night never ends an Activity for a parcel that is still on the truck.
@MainActor
final class HouseholdPulseCoordinator {
    static let shared = HouseholdPulseCoordinator()

    private let store: HouseholdPulseSnapshotStore
    private let thumbnailStore: HouseholdPulseThumbnailStore
    private weak var model: AppModel?
    private var foreground = false
    private var observing = false
    private var refreshing: Task<Void, Never>?
    private var pendingDeliverySnapshot: HouseholdPulseSnapshot?
    private var lastRead = Date.distantPast

    init(
        store: HouseholdPulseSnapshotStore = .shared,
        thumbnailStore: HouseholdPulseThumbnailStore = .shared
    ) {
        self.store = store
        self.thumbnailStore = thumbnailStore
    }

    func start(model: AppModel, foreground: Bool) {
        self.model = model
        self.foreground = foreground
        if !observing {
            observing = true
            armObservation()
        }
        refresh(force: true)
    }

    func setForeground(_ foreground: Bool) {
        self.foreground = foreground
        guard foreground else { return }
        if let pending = pendingDeliverySnapshot, model?.phase == .signedIn {
            pendingDeliverySnapshot = nil
            Task { await reconcileDeliveries(pending) }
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
        let store = self.store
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
            let previous = await Self.loadSnapshot(from: store)
            let outcome = HouseholdPulseRefresh.resolve(result, previous: previous, now: .now)
            if case .failed = outcome, case .failure(let error) = result {
                Diagnostics.report(error, context: "observability.householdPulse")
            }
            await apply(outcome, previous: previous)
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

    private func apply(_ outcome: HouseholdPulseRefresh.Outcome, previous: HouseholdPulseSnapshot?) async {
        // A read that lands after sign-out must not put household data back on the Home Screen.
        guard model?.phase == .signedIn else { return }
        if let snapshot = outcome.snapshot, snapshot != previous {
            await Self.saveSnapshot(snapshot, to: store)
            WidgetCenter.shared.reloadTimelines(ofKind: HouseholdPulseSnapshot.widgetKind)
        }
        if case .fresh(let snapshot) = outcome { await reconcileDeliveries(snapshot) }
    }

    /// Sign-out removes household data and cached thumbnails from the Home Screen and Lock Screen.
    private func clear() async {
        refreshing?.cancel()
        pendingDeliverySnapshot = nil
        lastRead = .distantPast
        await Self.saveSnapshot(nil, to: store)
        await Self.saveThumbnails([:], to: thumbnailStore)
        WidgetCenter.shared.reloadTimelines(ofKind: HouseholdPulseSnapshot.widgetKind)
        for id in await Self.runningActivities().map(\.id) { await Self.endActivity(id, state: nil) }
    }

    private func reconcileDeliveries(_ snapshot: HouseholdPulseSnapshot) async {
        let running = await Self.runningActivities()
        // Always collapse any duplicate activities so deliveries occupy at most one slot.
        for duplicate in running.dropFirst() {
            await Self.endActivity(duplicate.id, state: nil)
        }
        let primary = running.first
        let plan = DeliveryActivityPlan.plan(for: snapshot, hasRunningActivity: primary != nil)
        let now = Date.now

        switch plan {
        case .none:
            pendingDeliverySnapshot = nil
            await Self.clearThumbnailsIfNeeded(in: thumbnailStore)
        case .endImmediate:
            pendingDeliverySnapshot = nil
            if let primary { await Self.endActivity(primary.id, state: nil) }
            await Self.clearThumbnailsIfNeeded(in: thumbnailStore)
        case .endDelivered(let summary):
            pendingDeliverySnapshot = nil
            let cached = await Self.syncThumbnails(for: summary.items, store: thumbnailStore)
            if cached.changed {
                WidgetCenter.shared.reloadTimelines(ofKind: HouseholdPulseSnapshot.widgetKind)
            }
            if let primary {
                let state = DeliveryActivityAttributes.ContentState(
                    summary, thumbnailKeys: cached.keys, now: now)
                await Self.endActivity(primary.id, state: state)
            }
        case .update(let summary):
            pendingDeliverySnapshot = nil
            let cached = await Self.syncThumbnails(for: summary.items, store: thumbnailStore)
            if cached.changed {
                WidgetCenter.shared.reloadTimelines(ofKind: HouseholdPulseSnapshot.widgetKind)
            }
            if let primary {
                let state = DeliveryActivityAttributes.ContentState(
                    summary, thumbnailKeys: cached.keys, now: now)
                if primary.state != state {
                    await Self.updateActivity(primary.id, state: state)
                }
            }
        case .start(let summary):
            let cached = await Self.syncThumbnails(for: summary.items, store: thumbnailStore)
            if cached.changed {
                WidgetCenter.shared.reloadTimelines(ofKind: HouseholdPulseSnapshot.widgetKind)
            }
            guard foreground else {
                // Activity.request requires a foreground scene; retry once the app becomes active.
                pendingDeliverySnapshot = snapshot
                return
            }
            pendingDeliverySnapshot = nil
            let state = DeliveryActivityAttributes.ContentState(
                summary, thumbnailKeys: cached.keys, now: now)
            if let error = await Self.startActivity(state: state, now: now) {
                Diagnostics.report(error, context: "shipments.liveActivity.start")
            }
        }
    }

    /// ActivityKit's synchronous XPC calls (`activities`, `areActivitiesEnabled`, `request`) and
    /// Keychain IPC run off the main actor so a slow daemon reply never blocks the UI thread.
    @concurrent private static func loadSnapshot(
        from store: HouseholdPulseSnapshotStore
    ) async -> HouseholdPulseSnapshot? {
        store.load()
    }

    @concurrent private static func saveSnapshot(
        _ snapshot: HouseholdPulseSnapshot?, to store: HouseholdPulseSnapshotStore
    ) async {
        store.save(snapshot)
    }

    @concurrent private static func saveThumbnails(
        _ thumbnails: [String: Data], to store: HouseholdPulseThumbnailStore
    ) async {
        store.save(thumbnails)
    }

    @concurrent private static func clearThumbnailsIfNeeded(
        in store: HouseholdPulseThumbnailStore
    ) async {
        if !store.load().isEmpty { store.save([:]) }
    }

    /// Keeps cached 88px JPEG thumbnails for the visible delivery items in `store`, keyed by
    /// shipment shortcode + cover URL identity so cover edits or removals invalidate stale bytes
    /// and prune shipments no longer shown.
    @concurrent static func syncThumbnails(
        for items: [HouseholdPulseSnapshot.Delivery],
        store: HouseholdPulseThumbnailStore,
        fetch: @Sendable (URL) async -> Data? = HouseholdPulseCoordinator.fetchThumbnailData
    ) async -> (keys: [String: String], changed: Bool) {
        let existing = store.load()
        var next: [String: Data] = [:]
        var keysByShipment: [String: String] = [:]
        for item in items {
            guard let raw = item.imageURL, !raw.isEmpty,
                let url = URL(string: raw),
                let cacheKey = item.thumbnailKey
            else { continue }
            if let cached = existing[cacheKey], !cached.isEmpty {
                next[cacheKey] = cached
                keysByShipment[item.shipmentShortcode] = cacheKey
                continue
            }
            if let data = await fetch(url), !data.isEmpty {
                next[cacheKey] = data
                keysByShipment[item.shipmentShortcode] = cacheKey
            }
        }
        let changed = next != existing
        if changed { store.save(next) }
        return (keysByShipment, changed)
    }

    /// Fetches the public cover image (Cloudflare-transformed rung first, canonical URL fallback)
    /// and downscales it via ImageIO to an ~88px JPEG suitable for Keychain widget sharing.
    nonisolated private static func fetchThumbnailData(from url: URL) async -> Data? {
        let transformed = ImageTransform.transformed(url, renderedWidth: 44)
        let candidates = transformed == url ? [url] : [transformed, url]
        for candidate in candidates {
            var request = URLRequest(url: candidate)
            request.timeoutInterval = 8
            guard let (data, response) = try? await URLSession.shared.data(for: request),
                let http = response as? HTTPURLResponse,
                (200..<300).contains(http.statusCode),
                let encoded = encodeThumbnailJPEG(from: data)
            else { continue }
            return encoded
        }
        return nil
    }

    nonisolated static func encodeThumbnailJPEG(from data: Data, maxPixelSize: Int = 88) -> Data? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
        ]
        guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
        else { return nil }
        return UIImage(cgImage: cgImage).jpegData(compressionQuality: 0.72)
    }

    // ActivityKit's Activity handles are not Sendable. Resolve each handle in the concurrent
    // operation instead of sending an actor-owned handle across executors.
    @concurrent private static func runningActivities() async -> [(
        id: String, state: DeliveryActivityAttributes.ContentState
    )] {
        Activity<DeliveryActivityAttributes>.activities
            .filter { $0.activityState == .active || $0.activityState == .stale }
            .map { ($0.id, $0.content.state) }
    }

    /// Starts the consolidated delivery Activity off the main actor, treating expected quota and
    /// visibility refusals cleanly instead of reporting them as errors.
    @concurrent static func startActivity(
        state: DeliveryActivityAttributes.ContentState, now: Date,
        areEnabled: @Sendable () -> Bool = { ActivityAuthorizationInfo().areActivitiesEnabled },
        request: @Sendable (DeliveryActivityAttributes.ContentState, Date) throws -> Void = {
            state, now in
            _ = try Activity.request(
                attributes: DeliveryActivityAttributes(sessionID: UUID().uuidString),
                content: ActivityContent(
                    state: state, staleDate: now.addingTimeInterval(4 * 60 * 60)),
                pushType: nil)
        }
    ) async -> (any Error)? {
        guard areEnabled() else { return nil }
        do {
            try request(state, now)
            return nil
        } catch let error as ActivityAuthorizationError {
            switch error {
            case .visibility, .denied, .unsupported, .unsupportedTarget,
                .targetMaximumExceeded, .globalMaximumExceeded:
                return nil
            default:
                return error
            }
        } catch {
            return error
        }
    }

    @concurrent private static func updateActivity(
        _ id: String, state: DeliveryActivityAttributes.ContentState
    ) async {
        guard let activity = Activity<DeliveryActivityAttributes>.activities.first(where: { $0.id == id })
        else { return }
        await activity.update(
            ActivityContent(state: state, staleDate: Date.now.addingTimeInterval(4 * 60 * 60)))
    }

    /// A delivered summary stays on the Lock Screen briefly; cleared deliveries leave at once.
    @concurrent private static func endActivity(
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

nonisolated extension DeliveryActivityAttributes.ContentState {
    init(_ summary: DeliveryActivityPlan.Summary, thumbnailKeys: [String: String], now: Date) {
        self.init(
            items: summary.items.map { item in
                DeliveryActivityAttributes.Item(
                    item, thumbnailKey: thumbnailKeys[item.shipmentShortcode], now: now)
            },
            totalCount: summary.totalCount,
            allDelivered: summary.allDelivered)
    }
}

nonisolated extension DeliveryActivityAttributes.Item {
    /// Out for delivery means today, so only a different expected day is worth a label.
    init(_ item: HouseholdPulseSnapshot.Delivery, thumbnailKey: String?, now: Date) {
        let eta = item.etaDate.flatMap { day -> String? in
            guard day != HouseholdDay.string(for: now), let date = HouseholdDay.date(from: day) else {
                return nil
            }
            var style = Date.FormatStyle.dateTime.weekday(.abbreviated).month(.abbreviated).day()
            style.timeZone = HouseholdDay.timeZone
            return "Due \(date.formatted(style))"
        }
        let parts = [
            item.displayVendorContext,
            item.carrier,
            eta,
            item.convergenceLine,
        ].compactMap { $0 }.filter { !$0.isEmpty }
        self.init(
            shipmentShortcode: item.shipmentShortcode,
            title: item.displayTitle,
            subtitle: parts.isEmpty ? nil : parts.joined(separator: " · "),
            delivered: item.delivered,
            thumbnailKey: thumbnailKey,
            destination: CubbyLink.entity(.shipment, id: item.shipmentShortcode).url.absoluteString)
    }
}
