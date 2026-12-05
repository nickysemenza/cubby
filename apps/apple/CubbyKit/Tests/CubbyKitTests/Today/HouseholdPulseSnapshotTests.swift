import Foundation
import Testing

@testable import CubbyKit

/// Synthetic pulses only: shortcodes, vendors and carriers are placeholders.
@Suite("Household pulse snapshot")
struct HouseholdPulseSnapshotTests {
    private static let now = Date(timeIntervalSince1970: 1_800_000_000)

    private static func arriving(
        _ code: String, out: Bool, delivered: Bool = false, eta: String? = nil
    ) -> String {
        """
        {"shipmentShortcode":"\(code)","purchaseShortcode":"PUR-0001","vendorName":"Vendor \(code)",
         "carrier":"Carrier","status":"\(out ? "out_for_delivery" : "in_transit")",
         "outForDelivery":\(out),"etaDate":\(eta.map { "\"\($0)\"" } ?? "null"),
         "convergence":{"hasEmail":true,"hasShop":false,"hasCharge":true,"delivered":\(delivered)}}
        """
    }

    private static func pulse(
        data: Bool = true, quiet: Bool = false, needsYou: Int = 0, arriving: [String] = []
    ) throws -> HouseholdPulse {
        let body =
            data
            ? """
            {"caughtUpSentence":"Caught up","needsYouCount":\(needsYou),"retryingCount":0,
             "sourceHeartbeats":[],
             "vitals":{"pantryRecountAgeDays":null,"recipesMissingNutritionCount":0,
               "gardenLogAgeDays":null,"overdueMaintenanceTasksCount":0,"moneyImportedThroughDate":null},
             "paidAiWeekCents":0,"statusTone":"\(needsYou > 0 ? "warn" : "ok")",
             "handledDigest":{"sinceAt":null,"windowDays":7,"items":[]},
             "arriving":[\(arriving.joined(separator: ","))],
             "whereIsMyUpdate":{"photoRun":null,
               "calendarFeed":{"publishedAt":null,"changeSeq":null,"statusLabel":"Not published"}}}
            """
            : "null"
        let json = """
            {"meta":{"computedAt":"2027-01-15T08:00:00.000Z","fromCache":\(!data),"nightMode":\(quiet),
              "quietHoursActive":\(quiet),"quietHoursUntil":\(quiet ? "\"2027-01-15T15:00:00.000Z\"" : "null")},
             "data":\(body)}
            """
        return try JSONDecoder.cubby().decode(HouseholdPulse.self, from: Data(json.utf8))
    }

    private static let stored = HouseholdPulseSnapshot(
        caughtUpSentence: "2 items need your attention", statusTone: .warn, needsYouCount: 2,
        arrivingCount: 1, outForDeliveryItems: [], quietHoursActive: false, quietHoursUntil: nil,
        updatedAt: now.addingTimeInterval(-3600))

    @Test func mapsCountsToneAndOnlyOutForDeliveryShipments() throws {
        let pulse = try Self.pulse(
            needsYou: 3,
            arriving: [
                Self.arriving("SHIP-0001", out: true), Self.arriving("SHIP-0002", out: false),
                Self.arriving("SHIP-0003", out: true, eta: "2027-01-15"),
            ])
        let snapshot = try #require(HouseholdPulseSnapshot(pulse, readAt: Self.now))
        #expect(snapshot.needsYouCount == 3)
        #expect(snapshot.arrivingCount == 3)
        #expect(snapshot.statusTone == .warn)
        #expect(snapshot.outForDeliveryItems.map(\.shipmentShortcode) == ["SHIP-0001", "SHIP-0003"])
        #expect(snapshot.outForDeliveryItems[1].etaDate == "2027-01-15")
        #expect(snapshot.outForDeliveryItems[0].convergenceLine == "Email ✓ · Charge ✓")
        #expect(snapshot.headline(at: Self.now) == "Caught up")
        #expect(!snapshot.isQuiet(at: Self.now))
    }

    @Test func coldNightSnapshotKeepsTheStoredPulseAndNotesQuietHours() throws {
        let outcome = HouseholdPulseRefresh.resolve(
            .success(try Self.pulse(data: false, quiet: true)), previous: Self.stored, now: Self.now)
        guard case .retained(let kept?) = outcome else {
            Issue.record("expected the stored pulse, got \(outcome)")
            return
        }
        #expect(kept.needsYouCount == 2)
        #expect(kept.caughtUpSentence == Self.stored.caughtUpSentence)
        #expect(kept.quietHoursActive)
        #expect(kept.isQuiet(at: Self.now))
        let utc = try #require(TimeZone(identifier: "UTC"))
        #expect(kept.headline(at: Self.now, timeZone: utc).hasPrefix("Quiet hours · resumes "))
        #expect(kept.nextReload(after: Self.now) == kept.quietHoursUntil)
    }

    @Test func quietHoursRefusalKeepsTheStoredPulseWithoutAnError() {
        let refusal = CubbyAPIError(status: 503, operationID: "observability.householdPulse", detail: nil)
        #expect(
            HouseholdPulseRefresh.resolve(.failure(refusal), previous: Self.stored, now: Self.now)
                == .retained(Self.stored))
        let offline = URLError(.notConnectedToInternet)
        #expect(
            HouseholdPulseRefresh.resolve(.failure(offline), previous: Self.stored, now: Self.now)
                == .failed(Self.stored))
    }

    @Test func storeRoundTripsAndClears() {
        let store = HouseholdPulseSnapshotStore.inMemory(Self.stored)
        #expect(store.load() == Self.stored)
        store.save(nil)
        #expect(store.load() == nil)
    }

    @Test func deliveryPlanStartsOutForDeliveryAndEndsDeliveredOrGone() throws {
        let pulse = try Self.pulse(arriving: [
            Self.arriving("SHIP-0001", out: true),
            Self.arriving("SHIP-0002", out: true),
            Self.arriving("SHIP-0003", out: true, delivered: true),
            Self.arriving("SHIP-0004", out: false),
        ])
        let snapshot = try #require(HouseholdPulseSnapshot(pulse, readAt: Self.now))
        let plan = DeliveryActivityPlan.plan(
            for: snapshot, tracked: ["SHIP-0002", "SHIP-0003", "SHIP-0004", "SHIP-0009"])
        #expect(plan.start.map(\.shipmentShortcode) == ["SHIP-0001"])
        #expect(plan.update.map(\.shipmentShortcode) == ["SHIP-0002"])
        #expect(plan.delivered.map(\.shipmentShortcode) == ["SHIP-0003"])
        // In transit again, or gone from the pulse: no longer out for delivery.
        #expect(plan.end == ["SHIP-0004", "SHIP-0009"])
    }

    @Test func deliveredShipmentWithoutAnActivityNeverStartsOne() throws {
        let pulse = try Self.pulse(arriving: [Self.arriving("SHIP-0001", out: true, delivered: true)])
        let snapshot = try #require(HouseholdPulseSnapshot(pulse, readAt: Self.now))
        #expect(DeliveryActivityPlan.plan(for: snapshot, tracked: []) == DeliveryActivityPlan())
    }

    @Test func deliveryPlanCapsConcurrentStartsAndTrimsExcessTrackedActivities() throws {
        let arriving = (1...20).map { Self.arriving(String(format: "SHIP-%04d", $0), out: true) }
        let snapshot = try #require(
            HouseholdPulseSnapshot(try Self.pulse(arriving: arriving), readAt: Self.now))

        let fresh = DeliveryActivityPlan.plan(for: snapshot, tracked: [])
        #expect(fresh.start.map(\.shipmentShortcode) == ["SHIP-0001", "SHIP-0002", "SHIP-0003"])
        #expect(fresh.update.isEmpty && fresh.end.isEmpty && fresh.delivered.isEmpty)

        // Upgrading from an uncapped build with 5 running activities trims excess to the cap.
        let excess = DeliveryActivityPlan.plan(
            for: snapshot, tracked: ["SHIP-0001", "SHIP-0002", "SHIP-0003", "SHIP-0004", "SHIP-0005"])
        #expect(excess.start.isEmpty)
        #expect(excess.update.map(\.shipmentShortcode) == ["SHIP-0001", "SHIP-0002", "SHIP-0003"])
        #expect(excess.end == ["SHIP-0004", "SHIP-0005"])
    }
}
