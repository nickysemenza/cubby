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
            outForDeliveryItems: data.arriving.filter(\.outForDelivery).map(Delivery.init),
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
            hasEmail: item.convergence.hasEmail, hasShop: item.convergence.hasShop,
            hasCharge: item.convergence.hasCharge, delivered: item.convergence.delivered)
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

/// What the app does to its "Out for delivery" Live Activities after a fresh pulse: one Activity
/// per shipment the carrier has out for delivery, ended once it is delivered or no longer out.
public struct DeliveryActivityPlan: Equatable, Sendable {
    public var start: [HouseholdPulseSnapshot.Delivery] = []
    public var update: [HouseholdPulseSnapshot.Delivery] = []
    /// Delivered shipments: end showing the delivered state.
    public var delivered: [HouseholdPulseSnapshot.Delivery] = []
    /// Shipment shortcodes no longer out for delivery: end without a final state.
    public var end: [String] = []

    public init(
        start: [HouseholdPulseSnapshot.Delivery] = [], update: [HouseholdPulseSnapshot.Delivery] = [],
        delivered: [HouseholdPulseSnapshot.Delivery] = [], end: [String] = []
    ) {
        self.start = start
        self.update = update
        self.delivered = delivered
        self.end = end
    }

    /// - Parameter tracked: the shipments that already have a running Activity. Every tracked
    ///   shipment still out for delivery is listed in `update`; the caller skips unchanged state.
    public static func plan(
        for snapshot: HouseholdPulseSnapshot, tracked: Set<String>
    ) -> DeliveryActivityPlan {
        var plan = DeliveryActivityPlan()
        var seen: Set<String> = []
        for item in snapshot.outForDeliveryItems where seen.insert(item.shipmentShortcode).inserted {
            let running = tracked.contains(item.shipmentShortcode)
            if item.delivered {
                if running { plan.delivered.append(item) }
            } else if running {
                plan.update.append(item)
            } else {
                plan.start.append(item)
            }
        }
        plan.end = tracked.subtracting(seen).sorted()
        return plan
    }
}
