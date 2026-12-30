import CubbyKitCore
import Foundation

extension HouseholdPulseSnapshot {
    /// `nil` for a cold night snapshot: between 23:00 and 07:00 Pacific the server serves only
    /// what it retained and answers `data == nil` when it retained nothing.
    ///
    /// Keeps only the member's own deliveries (`mine`, the server's call): the widget and the
    /// Live Activity show on a Lock Screen and have no switch to Everyone.
    public init?(_ pulse: HouseholdPulse, readAt now: Date) {
        guard let data = pulse.data else { return nil }
        let arriving = data.arriving.filter(\.mine)
        let tone: Tone =
            switch data.statusTone {
            case .ok, .unrecognized: .ok
            case .warn: .warn
            case .quiet: .quiet
            }
        self.init(
            caughtUpSentence: data.caughtUpSentence,
            statusTone: tone,
            needsYouCount: data.needsYouCount,
            arrivingCount: arriving.count,
            deliveries: arriving.map(Delivery.init),
            householdDeliveredToday: data.householdDeliveredToday.map {
                HouseholdDelivery(
                    id: $0.id, recipientFirstName: $0.recipientFirstName, carrier: $0.carrier,
                    deliveredAt: $0.deliveredAt, statusDay: $0.statusDay)
            },
            quietHoursActive: pulse.meta.quietHoursActive,
            quietHoursUntil: pulse.meta.quietHoursUntil,
            updatedAt: pulse.meta.computedAt ?? now)
    }
}

extension HouseholdPulseSnapshot.Delivery {
    init(_ item: HouseholdPulseDataArrivingItem) {
        self.init(
            shipmentShortcode: item.shipmentShortcode, purchaseShortcode: item.purchaseShortcode,
            vendorName: item.vendorName, carrier: item.carrier, etaDate: item.etaDate,
            etaWindow: item.etaWindow,
            etaWindowStart: item.etaWindowStart.valueIfPresent ?? nil,
            etaWindowEnd: item.etaWindowEnd.valueIfPresent ?? nil,
            latestLocation: item.latestLocation.valueIfPresent ?? nil,
            delayReason: item.delayReason.valueIfPresent ?? nil,
            deliveredAt: item.deliveredAt.valueIfPresent ?? nil,
            itemSummary: item.itemSummary, itemCount: item.itemCount,
            imageURL: item.imageUrl, imageIsBrandMark: item.imageIsBrandMark,
            carrierImageURL: item.carrierImageUrl, status: item.status,
            statusDay: item.statusDay.valueIfPresent ?? nil,
            delivered: item.convergence.delivered,
            outForDelivery: item.outForDelivery, delayed: item.delayed, etaFrom: item.etaFrom,
            itemNames: item.items.map { line in
                if let quantity = line.quantity, quantity > 1 {
                    "\(line.name) ×\(quantity)"
                } else {
                    line.name
                }
            },
            receivableCount: item.receivable.count)
        if let number = item.trackingNumber.valueIfPresent ?? nil {
            let characters = number.filter { $0.isLetter || $0.isNumber }
            if characters.count > 4 { trackingSuffix = String(characters.suffix(4)) }
        }
    }
}

/// Folds one `observability.householdPulse` read into the stored snapshot.
public enum HouseholdPulseRefresh {
    public enum Outcome: Equatable, Sendable {
        /// A live pulse. Only this outcome may start or end delivery Live Activities.
        case fresh(HouseholdPulseSnapshot)
        /// The server stayed quiet overnight (HTTP 503 without a cached session, or a cold
        /// snapshot); the previous snapshot stands, with the server's quiet-hours window when
        /// it sent one.
        case retained(HouseholdPulseSnapshot?)
        /// Any other failure (offline, a server error); the previous snapshot stands.
        case failed(HouseholdPulseSnapshot?)

        public var snapshot: HouseholdPulseSnapshot? {
            switch self {
            case .fresh(let snapshot): snapshot
            case .retained(let snapshot), .failed(let snapshot): snapshot
            }
        }
    }

    /// The quiet-hours refusal: the server will not wake the database for an uncached session.
    public static func isQuietHoursRefusal(_ error: any Error) -> Bool {
        (error as? CubbyAPIError).map { $0.status == 503 && $0.reason == "QUIET_HOURS_SESSION_UNAVAILABLE" }
            ?? false
    }

    public static func resolve(
        _ result: Result<HouseholdPulse, any Error>, previous: HouseholdPulseSnapshot?, now: Date
    ) -> Outcome {
        switch result {
        case .success(let pulse):
            if let snapshot = HouseholdPulseSnapshot(pulse, readAt: now) { return .fresh(snapshot) }
            guard var kept = previous else { return .retained(nil) }
            kept.quietHoursActive = pulse.meta.quietHoursActive
            kept.quietHoursUntil = pulse.meta.quietHoursUntil
            return .retained(kept)
        case .failure(let error):
            return isQuietHoursRefusal(error) ? .retained(previous) : .failed(previous)
        }
    }
}

/// What the app does to its single consolidated "Out for delivery" Live Activity after a fresh
/// pulse: starts or updates one card covering up to `maxVisible` shipments, ends with a brief
/// delivered summary when the last shipment arrives, or ends immediately once nothing is out.
public enum DeliveryActivityPlan: Equatable, Sendable {
    /// Maximum package rows rendered inside the consolidated Lock Screen / Dynamic Island card.
    /// Three two-line rows plus the single-line header stay comfortably under iOS's 160pt ceiling.
    public static let maxVisible = 3

    /// Visible delivery rows plus total today count and per-bucket counts.
    public struct Summary: Equatable, Sendable {
        public var items: [HouseholdPulseSnapshot.Delivery]
        public var householdDelivered: [HouseholdPulseSnapshot.HouseholdDelivery]
        public var totalCount: Int
        public var outForDeliveryCount: Int
        public var deliveredCount: Int
        public var delayedCount: Int
        public var allDelivered: Bool

        public init(
            items: [HouseholdPulseSnapshot.Delivery],
            householdDelivered: [HouseholdPulseSnapshot.HouseholdDelivery] = [],
            totalCount: Int,
            outForDeliveryCount: Int? = nil,
            deliveredCount: Int? = nil,
            delayedCount: Int? = nil,
            allDelivered: Bool
        ) {
            self.items = items
            self.householdDelivered = householdDelivered
            self.totalCount = totalCount
            self.outForDeliveryCount = outForDeliveryCount ?? (allDelivered ? 0 : totalCount)
            self.deliveredCount =
                deliveredCount ?? (allDelivered ? totalCount : householdDelivered.count)
            self.delayedCount = delayedCount ?? 0
            self.allDelivered = allDelivered
        }
    }

    case none
    case start(Summary)
    case update(Summary)
    case endDelivered(Summary)
    case endImmediate

    /// - Parameters:
    ///   - snapshot: fresh household pulse snapshot.
    ///   - hasRunningActivity: whether the consolidated delivery Live Activity is currently active.
    ///   - limit: maximum package rows included in the Activity payload.
    ///   - now: reference timestamp for the household's local calendar day; defaults to `snapshot.updatedAt`.
    public static func plan(
        for snapshot: HouseholdPulseSnapshot, hasRunningActivity: Bool, limit: Int = maxVisible,
        now: Date? = nil
    ) -> DeliveryActivityPlan {
        let cap = max(1, limit)
        let today = snapshot.today(on: HouseholdDay.string(for: now ?? snapshot.updatedAt))
        let outForDelivery = today.outForDelivery
        let deliveredToday = today.deliveredToday
        let otherDelivered = today.householdDeliveredToday
        let totalDelivered = deliveredToday.count + otherDelivered.count
        // Starts when something is out for delivery; stays running while something is out for
        // delivery or delayed.
        let hasActive = !outForDelivery.isEmpty || (hasRunningActivity && !today.delayed.isEmpty)

        if hasActive {
            // Order: out for delivery -> own delivered -> household delivered -> delayed -> due today.
            let beforeHousehold = outForDelivery + deliveredToday
            let afterHousehold = today.delayed + today.dueToday
            let ownBeforeCap = Array(beforeHousehold.prefix(cap))
            let remainingAfterBefore = max(0, cap - ownBeforeCap.count)
            let visibleHousehold = Array(otherDelivered.prefix(remainingAfterBefore))
            let remainingAfterHousehold = max(0, remainingAfterBefore - visibleHousehold.count)
            let ownAfterCap = Array(afterHousehold.prefix(remainingAfterHousehold))
            let visibleOwn = ownBeforeCap + ownAfterCap
            let total = beforeHousehold.count + otherDelivered.count + afterHousehold.count
            let summary = Summary(
                items: visibleOwn, householdDelivered: visibleHousehold, totalCount: total,
                outForDeliveryCount: outForDelivery.count, deliveredCount: totalDelivered,
                delayedCount: today.delayed.count, allDelivered: false)
            return hasRunningActivity ? .update(summary) : .start(summary)
        }
        guard hasRunningActivity else { return .none }
        if totalDelivered > 0 {
            let visibleOwn = Array(deliveredToday.prefix(cap))
            let visibleHousehold = Array(otherDelivered.prefix(max(0, cap - visibleOwn.count)))
            return .endDelivered(
                Summary(
                    items: visibleOwn, householdDelivered: visibleHousehold,
                    totalCount: totalDelivered, outForDeliveryCount: 0,
                    deliveredCount: totalDelivered, delayedCount: 0, allDelivered: true))
        }
        return .endImmediate
    }
}
