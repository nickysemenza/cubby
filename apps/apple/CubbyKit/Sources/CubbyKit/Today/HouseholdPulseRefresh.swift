import Foundation

extension HouseholdPulseSnapshot {
    /// `nil` for a cold night snapshot: between 23:00 and 07:00 Pacific the server serves only
    /// what it retained and answers `data == nil` when it retained nothing.
    public init?(_ pulse: HouseholdPulse, readAt now: Date) {
        guard let data = pulse.data else { return nil }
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
            arrivingCount: data.arriving.count,
            outForDeliveryItems: data.arriving
                .filter { $0.outForDelivery || $0.delayed || $0.convergence.delivered }
                .map(Delivery.init),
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
            itemSummary: item.itemSummary, itemCount: item.itemCount, imageURL: item.imageUrl,
            hasEmail: item.convergence.hasEmail, hasShop: item.convergence.hasShop,
            hasCharge: item.convergence.hasCharge, delivered: item.convergence.delivered,
            outForDelivery: item.outForDelivery, delayed: item.delayed, etaFrom: item.etaFrom,
            itemNames: item.items.map { line in
                if let quantity = line.quantity, quantity > 1 {
                    "\(line.name) ×\(quantity)"
                } else {
                    line.name
                }
            },
            receivableCount: item.receivable.count)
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
        (error as? CubbyAPIError)?.status == 503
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
    public static let maxVisible = 3

    /// Visible delivery rows plus total out-for-delivery count (for "+N more" overflow).
    public struct Summary: Equatable, Sendable {
        public var items: [HouseholdPulseSnapshot.Delivery]
        public var totalCount: Int
        public var allDelivered: Bool

        public init(
            items: [HouseholdPulseSnapshot.Delivery], totalCount: Int, allDelivered: Bool
        ) {
            self.items = items
            self.totalCount = totalCount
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
    public static func plan(
        for snapshot: HouseholdPulseSnapshot, hasRunningActivity: Bool, limit: Int = maxVisible
    ) -> DeliveryActivityPlan {
        let cap = max(1, limit)
        var seen: Set<String> = []
        let unique = snapshot.outForDeliveryItems.filter {
            seen.insert($0.shipmentShortcode).inserted
        }
        // A running card keeps a package the carrier then delayed, badged; a delay alone never
        // starts one.
        let active = unique.filter {
            !$0.delivered && ($0.outForDelivery || ($0.delayed && hasRunningActivity))
        }
        if !active.isEmpty {
            let summary = Summary(
                items: Array(active.prefix(cap)), totalCount: active.count, allDelivered: false)
            return hasRunningActivity ? .update(summary) : .start(summary)
        }
        guard hasRunningActivity else { return .none }
        let delivered = unique.filter(\.delivered)
        if !delivered.isEmpty {
            return .endDelivered(
                Summary(
                    items: Array(delivered.prefix(cap)), totalCount: delivered.count,
                    allDelivered: true))
        }
        return .endImmediate
    }
}
