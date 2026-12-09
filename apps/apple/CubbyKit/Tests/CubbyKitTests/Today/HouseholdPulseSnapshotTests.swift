import Foundation
import Testing

@testable import CubbyKit

/// Synthetic pulses only: shortcodes, vendors and carriers are placeholders.
@Suite("Household pulse snapshot")
struct HouseholdPulseSnapshotTests {
    private static let now = Date(timeIntervalSince1970: 1_800_000_000)

    private static func arriving(
        _ code: String, out: Bool, delivered: Bool = false, delayed: Bool = false, eta: String? = nil,
        itemSummary: String? = nil, itemCount: Int = 0, imageURL: String? = nil
    ) -> String {
        """
        {"shipmentShortcode":"\(code)","purchaseShortcode":"PUR-0001","vendorName":"Vendor \(code)",
         "carrier":"Carrier","status":"\(out ? "out_for_delivery" : "in_transit")",
         "outForDelivery":\(out),"delayed":\(delayed),"etaFrom":null,
         "etaDate":\(eta.map { "\"\($0)\"" } ?? "null"),"items":[],"receivable":[],
         "itemSummary":\(itemSummary.map { "\"\($0)\"" } ?? "null"),"itemCount":\(itemCount),
         "imageUrl":\(imageURL.map { "\"\($0)\"" } ?? "null"),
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

    @Test func mapsCountsToneAndOnlyActiveShipments() throws {
        let pulse = try Self.pulse(
            needsYou: 3,
            arriving: [
                Self.arriving(
                    "SHIP-0001", out: true, itemSummary: "Air Filter Pack + 1 more", itemCount: 2,
                    imageURL: "https://media.example.invalid/filter.jpg"),
                Self.arriving("SHIP-0002", out: false),
                Self.arriving("SHIP-0003", out: true, eta: "2027-01-15"),
                Self.arriving("SHIP-0004", out: false, delayed: true),
            ])
        let snapshot = try #require(HouseholdPulseSnapshot(pulse, readAt: Self.now))
        #expect(snapshot.needsYouCount == 3)
        #expect(snapshot.arrivingCount == 4)
        #expect(snapshot.statusTone == .warn)
        #expect(
            snapshot.outForDeliveryItems.map(\.shipmentShortcode) == ["SHIP-0001", "SHIP-0003", "SHIP-0004"])
        #expect(snapshot.outForDeliveryItems[2].delayed)
        #expect(snapshot.outForDeliveryItems[0].displayTitle == "Air Filter Pack + 1 more")
        #expect(snapshot.outForDeliveryItems[0].displayVendorContext == "Vendor SHIP-0001")
        #expect(snapshot.outForDeliveryItems[0].imageURL == "https://media.example.invalid/filter.jpg")
        #expect(snapshot.outForDeliveryItems[1].displayTitle == "Vendor SHIP-0003")
        #expect(snapshot.outForDeliveryItems[1].displayVendorContext == nil)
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

        let thumbs = HouseholdPulseThumbnailStore.inMemory(["SHIP-0001": Data([1, 2, 3])])
        #expect(thumbs.load() == ["SHIP-0001": Data([1, 2, 3])])
        thumbs.save([:])
        #expect(thumbs.load().isEmpty)
    }

    @Test func deliveryPlanConsolidatesIntoOneActivityAndCapsVisibleRows() throws {
        let arriving = (1...5).map { Self.arriving(String(format: "SHIP-%04d", $0), out: true) }
        let snapshot = try #require(
            HouseholdPulseSnapshot(try Self.pulse(arriving: arriving), readAt: Self.now))

        guard
            case .start(let started) = DeliveryActivityPlan.plan(
                for: snapshot, hasRunningActivity: false)
        else {
            Issue.record("expected .start")
            return
        }
        #expect(started.items.map(\.shipmentShortcode) == ["SHIP-0001", "SHIP-0002", "SHIP-0003"])
        #expect(started.totalCount == 5)
        #expect(!started.allDelivered)

        guard
            case .update(let updated) = DeliveryActivityPlan.plan(
                for: snapshot, hasRunningActivity: true)
        else {
            Issue.record("expected .update")
            return
        }
        #expect(updated == started)
    }

    @Test func deliveryPlanEndsDeliveredOrImmediateAndNeverStartsForDeliveredOnly() throws {
        let deliveredPulse = try Self.pulse(arriving: [
            Self.arriving("SHIP-0001", out: true, delivered: true)
        ])
        let deliveredSnapshot = try #require(
            HouseholdPulseSnapshot(deliveredPulse, readAt: Self.now))
        #expect(
            DeliveryActivityPlan.plan(for: deliveredSnapshot, hasRunningActivity: false) == .none)
        guard
            case .endDelivered(let finished) = DeliveryActivityPlan.plan(
                for: deliveredSnapshot, hasRunningActivity: true)
        else {
            Issue.record("expected .endDelivered")
            return
        }
        #expect(finished.items.map(\.shipmentShortcode) == ["SHIP-0001"])
        #expect(finished.allDelivered)

        let emptySnapshot = try #require(
            HouseholdPulseSnapshot(try Self.pulse(arriving: []), readAt: Self.now))
        #expect(DeliveryActivityPlan.plan(for: emptySnapshot, hasRunningActivity: false) == .none)
        #expect(
            DeliveryActivityPlan.plan(for: emptySnapshot, hasRunningActivity: true) == .endImmediate)
    }
}
