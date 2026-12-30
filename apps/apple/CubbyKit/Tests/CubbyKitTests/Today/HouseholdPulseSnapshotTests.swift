import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitWorkflows

/// Synthetic pulses only: shortcodes, vendors and carriers are placeholders.
@Suite("Household pulse snapshot")
struct HouseholdPulseSnapshotTests {
    private static let now = Date(timeIntervalSince1970: 1_800_000_000)

    private static func arriving(
        _ code: String, out: Bool, delivered: Bool = false, delayed: Bool = false,
        status: String? = nil, statusDay: String? = nil, eta: String? = nil,
        etaFrom: String? = nil, etaWindow: String? = nil, itemSummary: String? = nil,
        itemCount: Int = 0, imageURL: String? = nil, imageIsBrandMark: Bool = false,
        carrierImageURL: String? = nil, mine: Bool = true
    ) -> String {
        let resolvedStatus =
            status
            ?? (delivered ? "delivered" : delayed ? "delayed" : out ? "out_for_delivery" : "in_transit")
        return """
            {"shipmentShortcode":"\(code)","purchaseShortcode":"PUR-0001","vendorName":"Vendor \(code)",
             "carrier":"Carrier","status":"\(resolvedStatus)",
             "statusDay":\(statusDay.map { "\"\($0)\"" } ?? "null"),
             "outForDelivery":\(out),"delayed":\(delayed),"mine":\(mine),
             "etaFrom":\(etaFrom.map { "\"\($0)\"" } ?? "null"),
             "etaDate":\(eta.map { "\"\($0)\"" } ?? "null"),
             "etaWindow":\(etaWindow.map { "\"\($0)\"" } ?? "null"),"items":[],"receivable":[],
             "itemSummary":\(itemSummary.map { "\"\($0)\"" } ?? "null"),"itemCount":\(itemCount),
             "imageUrl":\(imageURL.map { "\"\($0)\"" } ?? "null"),
             "imageIsBrandMark":\(imageIsBrandMark),
             "carrierImageUrl":\(carrierImageURL.map { "\"\($0)\"" } ?? "null"),
             "convergence":{"hasEmail":true,"hasShop":false,"hasCharge":true,"delivered":\(delivered)}}
            """
    }

    private static func pulse(
        data: Bool = true, quiet: Bool = false, needsYou: Int = 0, arriving: [String] = [],
        householdDeliveredToday: [String] = []
    ) throws -> HouseholdPulse {
        let body =
            data
            ? """
            {"caughtUpSentence":"Caught up","needsYouCount":\(needsYou),"retryingCount":null,
             "pausedWorkCount":0,"blockedProviderCount":null,
             "sourceHeartbeats":[],
             "vitals":{"pantryRecountAgeDays":null,"recipesMissingNutritionCount":0,
               "gardenLogAgeDays":null,"overdueMaintenanceTasksCount":0,"moneyImportedThroughDate":null},
             "paidAiWeekCents":0,"statusTone":"\(needsYou > 0 ? "warn" : "ok")",
             "handledDigest":{"sinceAt":null,"windowDays":7,"items":[]},
             "arriving":[\(arriving.joined(separator: ","))],
             "householdDeliveredToday":[\(householdDeliveredToday.joined(separator: ","))],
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
        arrivingCount: 1, deliveries: [], quietHoursActive: false, quietHoursUntil: nil,
        updatedAt: now.addingTimeInterval(-3600))

    @Test func mapsCountsToneAndArrivingShipments() throws {
        let pulse = try Self.pulse(
            needsYou: 3,
            arriving: [
                Self.arriving(
                    "SHIP-0001", out: true, etaWindow: "10:45 AM – 2:45 PM",
                    itemSummary: "Air Filter Pack + 1 more", itemCount: 2,
                    imageURL: "https://media.example.invalid/filter.jpg",
                    carrierImageURL: "https://media.example.invalid/carrier.png"),
                Self.arriving(
                    "SHIP-0002", out: false, eta: "2027-01-15",
                    imageURL: "https://media.example.invalid/carrier.png",
                    imageIsBrandMark: true,
                    carrierImageURL: "https://media.example.invalid/carrier.png"),
                Self.arriving("SHIP-0003", out: true, eta: "2027-01-15"),
                Self.arriving("SHIP-0004", out: false, delayed: true),
            ])
        let snapshot = try #require(HouseholdPulseSnapshot(pulse, readAt: Self.now))
        #expect(snapshot.needsYouCount == 3)
        #expect(snapshot.arrivingCount == 4)
        #expect(snapshot.statusTone == .warn)
        #expect(
            snapshot.deliveries.map(\.shipmentShortcode) == [
                "SHIP-0001", "SHIP-0002", "SHIP-0003", "SHIP-0004",
            ])
        #expect(snapshot.deliveries[3].delayed)
        #expect(snapshot.deliveries[0].displayTitle == "Air Filter Pack + 1 more")
        #expect(snapshot.deliveries[0].displayVendorContext == "Vendor SHIP-0001")
        #expect(snapshot.deliveries[0].imageURL == "https://media.example.invalid/filter.jpg")
        #expect(
            snapshot.deliveries[0].resolvedThumbnailURL
                == "https://media.example.invalid/filter.jpg")
        #expect(!snapshot.deliveries[0].thumbnailIsLogo)
        #expect(snapshot.deliveries[0].compactEtaWindow == "10:45–2:45")
        #expect(
            snapshot.deliveries[1].resolvedThumbnailURL
                == "https://media.example.invalid/carrier.png")
        #expect(snapshot.deliveries[1].thumbnailIsLogo)
        #expect(snapshot.deliveries[1].thumbnailIsCarrierLogo)
        #expect(snapshot.deliveries[2].displayTitle == "Vendor SHIP-0003")
        #expect(snapshot.deliveries[2].displayVendorContext == nil)
        #expect(snapshot.deliveries[2].etaDate == "2027-01-15")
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
        let refusal = CubbyAPIError(
            status: 503, operationID: "observability.householdPulse",
            detail: .init(
                code: "SERVICE_UNAVAILABLE", message: "Quiet", reason: "QUIET_HOURS_SESSION_UNAVAILABLE"))
        #expect(
            HouseholdPulseRefresh.resolve(.failure(refusal), previous: Self.stored, now: Self.now)
                == .retained(Self.stored))
        let outage = CubbyAPIError(status: 503, operationID: "observability.householdPulse", detail: nil)
        #expect(
            HouseholdPulseRefresh.resolve(.failure(outage), previous: Self.stored, now: Self.now)
                == .failed(Self.stored))
        let offline = URLError(.notConnectedToInternet)
        #expect(
            HouseholdPulseRefresh.resolve(.failure(offline), previous: Self.stored, now: Self.now)
                == .failed(Self.stored))
    }

    /// The widget and the Live Activity show on a Lock Screen, so nobody else's order reaches them.
    @Test func onlyTheMembersOwnDeliveriesAreKept() throws {
        let theirs = Self.arriving("SHIP-0002", out: true, mine: false)
        let mixed = try #require(
            HouseholdPulseSnapshot(
                try Self.pulse(arriving: [Self.arriving("SHIP-0001", out: true), theirs]),
                readAt: Self.now))
        #expect(mixed.arrivingCount == 1)
        #expect(mixed.deliveries.map(\.shipmentShortcode) == ["SHIP-0001"])

        let othersOnly = try #require(
            HouseholdPulseSnapshot(try Self.pulse(arriving: [theirs]), readAt: Self.now))
        #expect(othersOnly.arrivingCount == 0)
        #expect(DeliveryActivityPlan.plan(for: othersOnly, hasRunningActivity: false) == .none)
        #expect(DeliveryActivityPlan.plan(for: othersOnly, hasRunningActivity: true) == .endImmediate)
    }

    /// What an earlier build left in the Keychain, with only the fields it always wrote.
    @Test func anEarlierBuildsStoredSnapshotStillLoads() throws {
        let earlier = """
            {"caughtUpSentence":"Caught up","statusTone":"ok","needsYouCount":0,"arrivingCount":1,
             "deliveries":[{"shipmentShortcode":"SHIP-0001","vendorName":"Example Store",
               "delivered":false}],
             "quietHoursActive":false,"updatedAt":"2027-01-15T08:00:00Z"}
            """
        let store = HouseholdPulseSnapshotStore(read: { Data(earlier.utf8) }, write: { _ in })
        let snapshot = try #require(store.load())
        #expect(snapshot.arrivingCount == 1)
        #expect(snapshot.deliveries.map(\.shipmentShortcode) == ["SHIP-0001"])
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
        #expect(
            started.items.map(\.shipmentShortcode) == ["SHIP-0001", "SHIP-0002", "SHIP-0003"])
        #expect(started.totalCount == 5)
        #expect(started.outForDeliveryCount == 5)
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

    @Test func deliveryPlanSelectsAndOrdersTodaysPackages() throws {
        // Pulse computedAt is 2027-01-15T08:00:00Z -> household local day 2027-01-15.
        let pulse = try Self.pulse(arriving: [
            Self.arriving("SHIP-YEST", out: false, delivered: true, statusDay: "2027-01-14"),
            Self.arriving("SHIP-NEXT", out: false, status: "in_transit", eta: "2027-01-18"),
            Self.arriving("SHIP-DELV", out: false, delivered: true, statusDay: "2027-01-15"),
            Self.arriving("SHIP-LABL", out: false, status: "label_created", eta: "2027-01-15"),
            Self.arriving(
                "SHIP-TRNS", out: false, status: "in_transit", eta: "2027-01-16", etaFrom: "2027-01-14"),
            Self.arriving("SHIP-DELY", out: false, delayed: true, eta: "2027-01-16"),
            Self.arriving("SHIP-OUT1", out: true),
        ])
        let snapshot = try #require(HouseholdPulseSnapshot(pulse, readAt: Self.now))

        guard
            case .start(let summary) = DeliveryActivityPlan.plan(
                for: snapshot, hasRunningActivity: false, limit: 10)
        else {
            Issue.record("expected .start")
            return
        }
        #expect(
            summary.items.map(\.shipmentShortcode) == [
                "SHIP-OUT1", "SHIP-DELV", "SHIP-DELY", "SHIP-LABL", "SHIP-TRNS",
            ])
        #expect(summary.totalCount == 5)
        #expect(summary.outForDeliveryCount == 1)
        #expect(summary.deliveredCount == 1)
        #expect(summary.delayedCount == 1)
        #expect(!summary.allDelivered)

        // Default cap keeps the top 3 while preserving totalCount and outForDeliveryCount.
        guard
            case .update(let capped) = DeliveryActivityPlan.plan(
                for: snapshot, hasRunningActivity: true)
        else {
            Issue.record("expected .update")
            return
        }
        #expect(
            capped.items.map(\.shipmentShortcode) == [
                "SHIP-OUT1", "SHIP-DELV", "SHIP-DELY",
            ])
        #expect(capped.totalCount == 5)
        #expect(capped.outForDeliveryCount == 1)

        // Delay alone never starts an Activity, but keeps an already-running Activity alive.
        let delayedOnly = try #require(
            HouseholdPulseSnapshot(
                try Self.pulse(arriving: [
                    Self.arriving("SHIP-DELY", out: false, delayed: true),
                    Self.arriving("SHIP-DELV", out: false, delivered: true, statusDay: "2027-01-15"),
                ]),
                readAt: Self.now))
        #expect(DeliveryActivityPlan.plan(for: delayedOnly, hasRunningActivity: false) == .none)
        guard
            case .update(let kept) = DeliveryActivityPlan.plan(
                for: delayedOnly, hasRunningActivity: true)
        else {
            Issue.record("expected .update for running delayed Activity")
            return
        }
        #expect(kept.items.map(\.shipmentShortcode) == ["SHIP-DELV", "SHIP-DELY"])
        #expect(kept.outForDeliveryCount == 0)
        #expect(kept.totalCount == 2)

        // Anonymized household deliveries join an active/ending Activity without starting a new one alone.
        let otherDelivered = """
            {"id":"household-abc123","recipientFirstName":"Alex","carrier":"UPS",
             "deliveredAt":"2027-01-15T20:12:00.000Z","statusDay":"2027-01-15"}
            """
        let householdOnly = try #require(
            HouseholdPulseSnapshot(
                try Self.pulse(arriving: [], householdDeliveredToday: [otherDelivered]),
                readAt: Self.now))
        #expect(DeliveryActivityPlan.plan(for: householdOnly, hasRunningActivity: false) == .none)
        guard
            case .endDelivered(let finishedWithOther) = DeliveryActivityPlan.plan(
                for: householdOnly, hasRunningActivity: true)
        else {
            Issue.record("expected .endDelivered with household row")
            return
        }
        #expect(finishedWithOther.householdDelivered.map(\.id) == ["household-abc123"])
        #expect(finishedWithOther.totalCount == 1)
    }
}
