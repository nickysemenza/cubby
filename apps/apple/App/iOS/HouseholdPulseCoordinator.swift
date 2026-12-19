import ActivityKit
import CubbyAppCore
import CubbyAppServices
import CubbyKit
import CubbyRecords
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
///
/// Reconciles run one at a time and coalesce: a burst of reads and foregroundings reconciles the
/// newest snapshot once, so two passes can never both see no Activity and both request one
/// (`targetMaximumExceeded`). Every ActivityKit, Keychain and WidgetKit call runs off the main
/// actor; the main actor only compares small values and schedules.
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
    private var reconciling: Task<Void, Never>?
    private var queuedSnapshot: HouseholdPulseSnapshot?
    private var startBackoff = LiveActivityRequestPolicy.Backoff()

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
            scheduleReconcile(pending)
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
            await Self.reloadWidget()
        }
        if case .fresh(let snapshot) = outcome { scheduleReconcile(snapshot) }
    }

    /// Reconciles `snapshot` after any pass already running; a newer snapshot replaces one still
    /// waiting, so a burst costs one extra pass at most.
    private func scheduleReconcile(_ snapshot: HouseholdPulseSnapshot) {
        queuedSnapshot = snapshot
        guard reconciling == nil else { return }
        reconciling = Task {
            while let next = queuedSnapshot {
                queuedSnapshot = nil
                await reconcileDeliveries(next)
            }
            reconciling = nil
        }
    }

    /// Sign-out removes household data and cached thumbnails from the Home Screen and Lock Screen.
    private func clear() async {
        refreshing?.cancel()
        pendingDeliverySnapshot = nil
        queuedSnapshot = nil
        startBackoff.succeeded()
        lastRead = .distantPast
        await Self.saveSnapshot(nil, to: store)
        await Self.saveThumbnails([:], to: thumbnailStore)
        await Self.reloadWidget()
        for id in await Self.runningActivities().map(\.id) { await Self.endActivity(id, state: nil) }
    }

    private func reconcileDeliveries(_ snapshot: HouseholdPulseSnapshot) async {
        guard model?.phase == .signedIn else { return }
        let running = await Self.runningActivities()
        // Always collapse any duplicate activities so deliveries occupy at most one slot.
        for duplicate in running.dropFirst() {
            await Self.endActivity(duplicate.id, state: nil)
        }
        let primary = running.first
        let now = Date.now
        let plan = DeliveryActivityPlan.plan(for: snapshot, hasRunningActivity: primary != nil, now: now)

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
            if cached.changed { await Self.reloadWidget() }
            if let primary {
                let state = DeliveryActivityAttributes.ContentState(
                    summary, thumbnailKeys: cached.keys, now: now)
                await Self.endActivity(primary.id, state: state)
            }
        case .update(let summary):
            pendingDeliverySnapshot = nil
            let cached = await Self.syncThumbnails(for: summary.items, store: thumbnailStore)
            if cached.changed { await Self.reloadWidget() }
            if let primary {
                let state = DeliveryActivityAttributes.ContentState(
                    summary, thumbnailKeys: cached.keys, now: now)
                if primary.state != state {
                    await Self.updateActivity(primary.id, state: state)
                }
            }
        case .start(let summary):
            let cached = await Self.syncThumbnails(for: summary.items, store: thumbnailStore)
            if cached.changed { await Self.reloadWidget() }
            // Activity.request requires an active scene (`visibility` otherwise), and a refused
            // start waits out its backoff; either way the next foregrounding retries.
            guard foreground, LiveActivityRequestPolicy.canRequest, startBackoff.allows(at: now) else {
                pendingDeliverySnapshot = snapshot
                return
            }
            pendingDeliverySnapshot = nil
            let state = DeliveryActivityAttributes.ContentState(
                summary, thumbnailKeys: cached.keys, now: now)
            switch await Self.startActivity(state: state, now: now) {
            case .started:
                startBackoff.succeeded()
            case .disabled:
                break
            case .refused:
                startBackoff.refused(at: .now)
                pendingDeliverySnapshot = snapshot
            case .failed(let error):
                startBackoff.refused(at: .now)
                Diagnostics.report(error, context: "shipments.liveActivity.start")
            }
        }
    }

    /// WidgetKit's reload is an XPC round trip; it never waits on the main actor.
    @concurrent private static func reloadWidget() async {
        WidgetCenter.shared.reloadTimelines(ofKind: HouseholdPulseSnapshot.widgetKind)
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
            guard let raw = item.resolvedThumbnailURL, !raw.isEmpty,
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
        if changed, !store.save(next) {
            // If Keychain refused the write, do not advertise keys the widget extension cannot read.
            return ([:], false)
        }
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
        let alpha = cgImage.alphaInfo
        let hasAlpha =
            alpha == .first || alpha == .last || alpha == .premultipliedFirst
            || alpha == .premultipliedLast
        if hasAlpha, let png = UIImage(cgImage: cgImage).pngData() {
            return png
        }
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

    /// Starts the consolidated delivery Activity off the main actor. Quota and visibility
    /// refusals come back as `.refused` (the caller backs off), never as reportable failures.
    @concurrent static func startActivity(
        state: DeliveryActivityAttributes.ContentState, now: Date,
        areEnabled: @Sendable () -> Bool = { ActivityAuthorizationInfo().areActivitiesEnabled },
        request: @Sendable (DeliveryActivityAttributes.ContentState, Date) throws -> String = {
            state, now in
            try Activity.request(
                attributes: DeliveryActivityAttributes(sessionID: UUID().uuidString),
                content: ActivityContent(
                    state: state, staleDate: now.addingTimeInterval(4 * 60 * 60)),
                pushType: nil
            ).id
        }
    ) async -> LiveActivityStartOutcome {
        LiveActivityStartOutcome.run(areEnabled: areEnabled()) { try request(state, now) }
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
                var row = DeliveryActivityAttributes.Item(
                    item, thumbnailKey: thumbnailKeys[item.shipmentShortcode], now: now)
                if summary.items.contains(where: { $0.id != item.id && $0.displayTitle == item.displayTitle })
                {
                    row.trackingSuffix = item.trackingSuffix
                }
                return row
            },
            totalCount: summary.totalCount,
            outForDeliveryCount: summary.outForDeliveryCount,
            allDelivered: summary.allDelivered)
    }
}

nonisolated extension DeliveryActivityAttributes.Item {
    /// Secondary line: vendor (when distinct from title), compact ETA window (or carrier when no
    /// window is known and the carrier's logo isn't already drawn), followed by `statusText`
    /// ("Out for delivery", "In transit", "Label created", "Delayed", or the ETA day).
    init(_ item: HouseholdPulseSnapshot.Delivery, thumbnailKey: String?, now: Date) {
        let day = { (value: String) in DatePresentation.format(day: value, as: .weekdayMonthDay) }
        let today = HouseholdDay.string(for: now)
        let eta: String? =
            if !item.delivered, !item.delayed, !item.outForDelivery,
                let until = item.etaDate, until != today, let last = day(until)
            {
                if let from = item.etaFrom, let first = day(from) {
                    "Due \(first) – \(last)"
                } else {
                    "Due \(last)"
                }
            } else {
                nil
            }
        let isLogo = thumbnailKey != nil && item.thumbnailIsLogo
        let isCarrierLogo = thumbnailKey != nil && item.thumbnailIsCarrierLogo
        let vendor = item.displayVendorContext
        let window = item.delivered ? nil : item.compactEtaWindow
        let carrier: String? =
            if window != nil || isCarrierLogo {
                nil
            } else if let rawCarrier = item.carrier?.trimmingCharacters(in: .whitespacesAndNewlines),
                !rawCarrier.isEmpty,
                rawCarrier.caseInsensitiveCompare(item.displayTitle) != .orderedSame,
                vendor.map({ rawCarrier.caseInsensitiveCompare($0) != .orderedSame }) ?? true
            {
                rawCarrier
            } else {
                nil
            }
        let contextParts = [vendor, window, carrier]
            .compactMap { $0 }.filter { !$0.isEmpty }
        let statusText = eta ?? item.statusDisplayLabel
        self.init(
            shipmentShortcode: item.shipmentShortcode,
            title: item.displayTitle,
            subtitle: contextParts.isEmpty ? nil : contextParts.joined(separator: " · "),
            statusText: statusText,
            delivered: item.delivered,
            outForDelivery: item.outForDelivery,
            delayed: item.delayed,
            contents: item.boxContentsLine,
            thumbnailKey: thumbnailKey,
            isLogoThumbnail: isLogo,
            destination: CubbyLink.entity(.shipment, id: item.shipmentShortcode).url.absoluteString)
    }
}
