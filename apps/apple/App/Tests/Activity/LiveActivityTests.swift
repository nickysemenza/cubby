import CubbyKit
import Foundation
import Synchronization
import Testing

@testable import Cubby
@testable import CubbyAppCore
@testable import CubbyAppServices

#if os(iOS)
    import ActivityKit
    import SwiftUI
#endif

@MainActor
@Suite("Live Activities")
struct LiveActivityTests {
    @Test func runPushAttentionAndFinalStatesUseTheSharedPresentation() throws {
        // The server's APNs content-state remains decodable without a local-only symbol field.
        let payload = Data(
            #"{"phase":"needs_attention","title":"Photo import needs attention","detail":"2 descriptions failed","completed":3,"total":5,"needsAttention":true}"#
                .utf8)
        let state = try JSONDecoder().decode(PhotoRunActivityAttributes.ContentState.self, from: payload)
        let attributes = PhotoRunActivityAttributes(runId: "RUN-ABCD")
        let presentation = attributes.presentation(for: state)
        #expect(presentation.systemName == CubbyIcon.error.systemName)
        #expect(presentation.isRunning == false)
        #expect(presentation.url?.absoluteString == "cubby://activity/RUN-ABCD")
        #expect(state.shouldEnd)
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        #expect(state.dismissalDate(at: now).timeIntervalSince(now) == 1_200)

        let complete = PhotoRunActivityAttributes.ContentState(
            phase: "completed", title: "Photo import complete", detail: "5 photos imported",
            completed: 5, total: 5, needsAttention: false)
        #expect(complete.shouldEnd)
        #expect(attributes.presentation(for: complete).systemName == CubbyIcon.approve.systemName)
        #expect(attributes.presentation(for: complete).isRunning == false)
        let processing = PhotoRunActivityAttributes.ContentState(
            phase: "describing", title: "Describing photos", detail: "3 of 5",
            completed: 3, total: 5, needsAttention: false)
        #expect(processing.shouldEnd == false)
        #expect(attributes.presentation(for: processing).systemName == CubbyIcon.photos.systemName)
        #expect(attributes.presentation(for: processing).isRunning)
    }

    #if os(iOS)
        @Test func deliveryReceiptDistinguishesMatchingBoxesAndKeepsLinks() {
            var first = HouseholdPulseSnapshot.Delivery(
                shipmentShortcode: "SHIP-0001", purchaseShortcode: nil, vendorName: "USPS package",
                carrier: "USPS", etaDate: nil, delivered: true, outForDelivery: false)
            first.trackingSuffix = "4821"
            var second = first
            second.shipmentShortcode = "SHIP-0002"
            second.trackingSuffix = "7360"
            let state = DeliveryActivityAttributes.ContentState(
                .init(items: [first, second], totalCount: 2, allDelivered: true), thumbnailKeys: [:],
                now: .now)
            #expect(state.headline == "2 USPS packages delivered")
            #expect(state.items.map(\.trackingSuffix) == ["4821", "7360"])
            #expect(state.items[0].destination != state.items[1].destination)
            #expect(state.visibleCount == 2)
            let single = DeliveryActivityAttributes.ContentState(
                .init(items: [first], totalCount: 1, allDelivered: true), thumbnailKeys: [:], now: .now)
            #expect(single.items.first?.trackingSuffix == nil)
        }

        @Test func deliveryLiveActivityStartsConsolidatedOffMainAndSyncsThumbnails() async throws {
            let items = [
                HouseholdPulseSnapshot.Delivery(
                    shipmentShortcode: "SHIP-0001", purchaseShortcode: "PUR-0001",
                    vendorName: "Synthetic Vendor 1", carrier: "Carrier", etaDate: nil,
                    itemSummary: "Synthetic Item 1", itemCount: 1,
                    imageURL: "https://media.example.invalid/item-1.jpg",
                    carrierImageURL: "https://media.example.invalid/carrier.png",
                    delivered: false),
                HouseholdPulseSnapshot.Delivery(
                    shipmentShortcode: "SHIP-0002", purchaseShortcode: "PUR-0002",
                    vendorName: "Synthetic Vendor 2", carrier: "Carrier", etaDate: nil,
                    itemSummary: "Synthetic Item 2", itemCount: 1,
                    imageURL: nil,
                    carrierImageURL: "https://media.example.invalid/carrier.png",
                    delivered: false),
                HouseholdPulseSnapshot.Delivery(
                    shipmentShortcode: "SHIP-0003", purchaseShortcode: "PUR-0003",
                    vendorName: "Synthetic Vendor 3", carrier: "Carrier", etaDate: nil,
                    itemSummary: "Synthetic Item 3", itemCount: 1,
                    imageURL: "https://media.example.invalid/item-3.jpg",
                    delivered: false),
            ]
            let firstKey = try #require(items[0].thumbnailKey)
            let thumbStore = HouseholdPulseThumbnailStore.inMemory([
                firstKey: Data([9, 9]), "STALE": Data([1]),
            ])
            let fetched = Mutex<[String]>([])
            let synced = await HouseholdPulseCoordinator.syncThumbnails(for: items, store: thumbStore) {
                url in
                fetched.withLock { $0.append(url.lastPathComponent) }
                return Data([7, 8])
            }
            #expect(synced.changed)
            #expect(Set(synced.keys.keys) == ["SHIP-0001", "SHIP-0002", "SHIP-0003"])
            #expect(synced.keys["SHIP-0001"] == firstKey)
            #expect(fetched.withLock { $0 } == ["carrier.png", "item-3.jpg"])
            #expect(thumbStore.load()["STALE"] == nil)

            let summary = DeliveryActivityPlan.Summary(
                items: items, totalCount: 7, outForDeliveryCount: 3, allDelivered: false)
            let state = DeliveryActivityAttributes.ContentState(
                summary, thumbnailKeys: synced.keys, now: .now)
            #expect(state.items.map(\.title) == ["Synthetic Item 1", "Synthetic Item 2", "Synthetic Item 3"])
            #expect(state.items.allSatisfy { $0.thumbnailKey != nil })
            #expect(state.items.map { $0.isLogoThumbnail == true } == [false, true, false])
            #expect(state.items[0].subtitle == "Synthetic Vendor 1 · Out for delivery")
            #expect(state.items[0].statusText == "Out for delivery")
            #expect(state.items[0].statusPill == "Out today")
            #expect(state.items[0].outForDelivery == true)
            #expect(state.items[1].subtitle == "Synthetic Vendor 2 · Out for delivery")
            #expect(state.items[1].statusText == "Out for delivery")
            #expect(state.outForDeliveryCount == 3)
            #expect(state.overflowCount == 4)
            let encoded = try JSONEncoder().encode(state)
            #expect(encoded.count < 2_048)

            // Replacing a cover URL or removing a cover must invalidate cached bytes and change
            // ActivityKit redraw identity (`thumbnailKey`) rather than reusing bytes by shortcode.
            var updatedItems = items
            updatedItems[0].imageURL = "https://media.example.invalid/item-1-v2.jpg"
            updatedItems[1].carrierImageURL = nil
            let refetched = Mutex<[String]>([])
            let resynced = await HouseholdPulseCoordinator.syncThumbnails(
                for: updatedItems, store: thumbStore
            ) { url in
                refetched.withLock { $0.append(url.lastPathComponent) }
                return Data([4, 5])
            }
            #expect(resynced.changed)
            #expect(refetched.withLock { $0 } == ["item-1-v2.jpg"])
            #expect(resynced.keys["SHIP-0001"] != firstKey)
            #expect(resynced.keys["SHIP-0002"] == nil)
            #expect(resynced.keys["SHIP-0003"] == synced.keys["SHIP-0003"])
            #expect(thumbStore.load()[firstKey] == nil)
            let updatedState = DeliveryActivityAttributes.ContentState(
                DeliveryActivityPlan.Summary(
                    items: updatedItems, totalCount: 7, outForDeliveryCount: 3, allDelivered: false),
                thumbnailKeys: resynced.keys, now: .now)
            #expect(updatedState != state)
            #expect(updatedState.items[0].thumbnailKey != state.items[0].thumbnailKey)
            #expect(updatedState.items[1].thumbnailKey == nil)
            #expect(updatedState.items[1].isLogoThumbnail == false)
            #expect(updatedState.items[1].subtitle == "Synthetic Vendor 2 · Out for delivery")
            #expect(updatedState.items[1].statusText == "Out for delivery")

            let seenMainThread = Mutex(false)
            let quota = await HouseholdPulseCoordinator.startActivity(
                state: state, now: .now, areEnabled: { true }
            ) { _, _ in
                if Thread.isMainThread { seenMainThread.withLock { $0 = true } }
                throw ActivityAuthorizationError.targetMaximumExceeded
            }
            guard case .refused = quota else {
                Issue.record("A quota refusal is expected, not reportable: \(quota)")
                return
            }
            #expect(seenMainThread.withLock { $0 } == false)

            let visibility = await HouseholdPulseCoordinator.startActivity(
                state: state, now: .now, areEnabled: { true }
            ) { _, _ in
                throw ActivityAuthorizationError.visibility
            }
            guard case .refused = visibility else {
                Issue.record("A background refusal is expected, not reportable: \(visibility)")
                return
            }

            let unexpected = await HouseholdPulseCoordinator.startActivity(
                state: state, now: .now, areEnabled: { true }
            ) { _, _ in
                throw ActivityAuthorizationError.attributesTooLarge
            }
            guard case .failed(let error) = unexpected else {
                Issue.record("An oversized payload is a fault: \(unexpected)")
                return
            }
            #expect(error as? ActivityAuthorizationError == .attributesTooLarge)

            let started = await HouseholdPulseCoordinator.startActivity(
                state: state, now: .now, areEnabled: { true }
            ) { _, _ in "activity-1" }
            guard case .started("activity-1") = started else {
                Issue.record("A granted request reports its id: \(started)")
                return
            }
        }

        @Test func deliveryApnsPayloadDecodesWithDefaultJsonDecoder() throws {
            let payload = Data(
                """
                {
                  "items": [
                    {
                      "shipmentShortcode": "SHIP-0001",
                      "title": "Synthetic Item",
                      "subtitle": "UPS · Out for delivery · San Francisco",
                      "statusText": "Out for delivery",
                      "statusPill": "10:45–12:45",
                      "statusTone": "active",
                      "carrierCode": "ups",
                      "delivered": false,
                      "outForDelivery": true,
                      "delayed": false,
                      "anonymized": false,
                      "windowStartEpoch": 1798656300,
                      "windowEndEpoch": 1798663500,
                      "thumbnailKey": null,
                      "isLogoThumbnail": false,
                      "destination": "cubby://entity/SHIP-0001"
                    },
                    {
                      "shipmentShortcode": "household-a1b2c3",
                      "title": "Package for Alex",
                      "subtitle": "Delivered · UPS",
                      "statusText": "Delivered",
                      "statusPill": "12:12 PM",
                      "statusTone": "delivered",
                      "carrierCode": "ups",
                      "delivered": true,
                      "outForDelivery": false,
                      "delayed": false,
                      "anonymized": true,
                      "thumbnailKey": null,
                      "isLogoThumbnail": false,
                      "destination": "cubby://today"
                    }
                  ],
                  "totalCount": 2,
                  "outForDeliveryCount": 1,
                  "deliveredCount": 1,
                  "delayedCount": 0,
                  "allDelivered": false,
                  "updatedAtEpoch": 1798662120
                }
                """.utf8)
            // ActivityKit uses Swift's default JSONDecoder strategy (no custom date decoding).
            let state = try JSONDecoder().decode(DeliveryActivityAttributes.ContentState.self, from: payload)
            #expect(state.headline == "1 out · 1 delivered")
            #expect(state.items[0].liveWindowInterval != nil)
            #expect(CubbyLink(url: try #require(URL(string: state.items[0].destination))) != nil)
            #expect(state.items[1].anonymized == true)
            #expect(state.items[1].destination == "cubby://today")
            #expect(state.updatedDate == Date(timeIntervalSince1970: 1_798_662_120))
        }

        @Test func contentStateFitsUnderActivityKitByteBudget() throws {
            let hugeText = String(repeating: "A", count: 900)
            let items = (1...3).map { index in
                DeliveryActivityAttributes.Item(
                    shipmentShortcode: "SHIP-BIG\(index)",
                    title: "\(hugeText)-\(index)",
                    subtitle: hugeText,
                    statusText: "Out for delivery",
                    statusPill: "by 7:50 PM",
                    statusTone: "active",
                    carrierCode: "ups",
                    delivered: false,
                    outForDelivery: true,
                    contents: "In this box: \(hugeText)",
                    thumbnailKey: nil,
                    destination: "cubby://entity/SHIP-BIG\(index)")
            }
            let raw = DeliveryActivityAttributes.ContentState(
                items: items, totalCount: 3, outForDeliveryCount: 3, allDelivered: false,
                updatedAtEpoch: 1_798_662_120)
            let fitted = raw.fittedForActivityKit()
            let encodedSize = try JSONEncoder().encode(fitted).count
            #expect(encodedSize <= 3800)
            #expect(fitted.items.allSatisfy { $0.contents == nil })
        }

        @Test func collapsingDuplicatesReassertsTheSurvivorsToken() {
            let survivor = DeliveryActivityRegistry.Report.active(.init(sessionID: "s1", token: "t1"))
            var registry = DeliveryActivityRegistry()
            registry.attach(activityID: "a1", sessionID: "s1")
            registry.attach(activityID: "a2", sessionID: "s2")

            // While both coexist, only the active Activity is ever reported.
            registry.recordToken("t2", for: "a2")
            #expect(registry.pendingReport == nil)
            registry.recordToken("t1", for: "a1")
            #expect(registry.pendingReport == survivor)
            registry.acknowledge(survivor)
            #expect(registry.pendingReport == nil)

            // ActivityKit's order does not decide the survivor. The duplicate is cleared, then the
            // survivor registers again.
            let kept = registry.settle(running: [("a2", "s2"), ("a1", "s1")])
            #expect(kept == "a1")
            #expect(registry.pendingReport == .ended(sessionID: "s2"))
            registry.acknowledge(.ended(sessionID: "s2"))
            #expect(registry.pendingReport == survivor)
            registry.acknowledge(survivor)

            // Late events from the retired duplicate change nothing.
            registry.recordToken("t2-late", for: "a2")
            let reattached = registry.attach(activityID: "a2", sessionID: "s2")
            let dismissed = registry.end("a2", dismissed: true)
            #expect(!reattached)
            #expect(!dismissed)
            #expect(registry.activeActivityID == "a1")
            #expect(registry.pendingReport == nil)
        }

        @Test func endingTheActiveActivityPromotesTheRemainingOne() {
            var registry = DeliveryActivityRegistry()
            registry.attach(activityID: "a1", sessionID: "s1")
            registry.attach(activityID: "a2", sessionID: "s2")
            registry.recordToken("t1", for: "a1")
            registry.recordToken("t2", for: "a2")
            registry.acknowledge(.active(.init(sessionID: "s1", token: "t1")))

            // ActivityKit will not emit t2 again, so settlement confirms a2 and retires s1 first.
            let dismissed = registry.end("a1", dismissed: true)
            #expect(!dismissed)
            #expect(registry.hasPendingAmbiguousDismissal)
            _ = registry.settle(running: [("a2", "s2")])
            #expect(registry.pendingReport == .ended(sessionID: "s1"))
            registry.acknowledge(.ended(sessionID: "s1"))
            #expect(registry.pendingReport == .active(.init(sessionID: "s2", token: "t2")))
        }

        @Test func anActivityMissingFromActivityKitNeverBecomesActiveAgain() {
            var registry = DeliveryActivityRegistry()
            registry.attach(activityID: "a1", sessionID: "s1")
            registry.attach(activityID: "a2", sessionID: "s2")
            registry.recordToken("t1", for: "a1")

            let kept = registry.settle(running: [("a2", "s2")])
            #expect(kept == "a2")
            registry.acknowledge(.ended(sessionID: "s1"))
            let dismissed = registry.end("a2", dismissed: true)
            #expect(dismissed)
            #expect(registry.activeActivityID == nil)
            #expect(registry.pendingReport == .dismissed(sessionID: "s2"))
        }

        @Test func anActivityGoneBeforeItsEndEventCanStillBeDismissed() {
            var registry = DeliveryActivityRegistry()
            registry.attach(activityID: "a1", sessionID: "s1")
            registry.recordToken("t1", for: "a1")
            registry.acknowledge(.active(.init(sessionID: "s1", token: "t1")))

            let kept = registry.settle(running: [])
            #expect(kept == nil)
            #expect(registry.activeActivityID == nil)
            #expect(registry.pendingReport == nil)
            let dismissed = registry.end("a1", dismissed: true)
            #expect(dismissed)
            #expect(registry.pendingReport == .dismissed(sessionID: "s1"))
        }

        @Test func aSuccessorRetiresAVanishedActivityBeforeItsOwnReports() {
            var registry = DeliveryActivityRegistry()
            registry.attach(activityID: "a1", sessionID: "s1")
            registry.recordToken("t1", for: "a1")
            registry.acknowledge(.active(.init(sessionID: "s1", token: "t1")))
            _ = registry.settle(running: [])

            // s2 is dismissed before s1's end event arrives. The server must drop s1 first.
            registry.attach(activityID: "a2", sessionID: "s2")
            #expect(registry.pendingReport == .ended(sessionID: "s1"))
            let dismissed = registry.end("a2", dismissed: true)
            #expect(dismissed)
            let late = registry.end("a1", dismissed: true)
            #expect(!late)
            #expect(registry.pendingReport == .ended(sessionID: "s1"))
            registry.acknowledge(.ended(sessionID: "s1"))
            #expect(registry.pendingReport == .dismissed(sessionID: "s2"))
            registry.acknowledge(.dismissed(sessionID: "s2"))
            #expect(registry.pendingReport == nil)
        }

        @Test func anActivityMissingWhileASuccessorAttachesIsRetired() {
            // The successor attached after the empty list was read.
            var registry = DeliveryActivityRegistry()
            registry.attach(activityID: "a1", sessionID: "s1")
            let attached = registry.attachedActivityIDs
            registry.attach(activityID: "a2", sessionID: "s2")
            let kept = registry.settle(running: [], attachedBefore: attached)
            #expect(kept == nil)
            #expect(registry.activeActivityID == "a2")
            #expect(registry.pendingReport == .ended(sessionID: "s1"))
        }

        @Test func aSuccessorDismissedDuringAnEmptyReadKeepsItsDismissal() {
            var registry = DeliveryActivityRegistry()
            registry.attach(activityID: "a1", sessionID: "s1")
            registry.attach(activityID: "a2", sessionID: "s2")
            let attached = registry.attachedActivityIDs
            registry.attach(activityID: "a3", sessionID: "s3")
            let dismissedEarly = registry.end("a3", dismissed: true)
            #expect(!dismissedEarly)
            // Must NOT emit `.ended("s3")` before settlement resolves whether a1/a2 vanished.
            #expect(registry.pendingReport == nil)

            let kept = registry.settle(running: [], attachedBefore: attached)
            #expect(kept == nil)
            #expect(registry.pendingReport == .ended(sessionID: "s1"))
            registry.acknowledge(.ended(sessionID: "s1"))
            #expect(registry.pendingReport == .ended(sessionID: "s2"))
            registry.acknowledge(.ended(sessionID: "s2"))
            #expect(registry.pendingReport == .dismissed(sessionID: "s3"))
            registry.acknowledge(.dismissed(sessionID: "s3"))
            #expect(registry.pendingReport == nil)
        }

        @Test func aStaleReadStartedBeforeDismissalNeverDemotesIt() {
            var registry = DeliveryActivityRegistry()
            registry.attach(activityID: "a1", sessionID: "s1")
            let staleAttached = registry.attachedActivityIDs
            let staleEpoch = registry.dismissalEpoch

            // a2 attaches and is dismissed while the older read is still in flight.
            registry.attach(activityID: "a2", sessionID: "s2")
            _ = registry.end("a2", dismissed: true)
            #expect(registry.hasPendingAmbiguousDismissal)

            // Stale reads returning either a1 or an unseen a3 must be discarded without mutating state.
            _ = registry.settle(
                running: [("a1", "s1")], attachedBefore: staleAttached, readEpoch: staleEpoch)
            _ = registry.settle(
                running: [("a3", "s3")], attachedBefore: staleAttached, readEpoch: staleEpoch)
            #expect(registry.hasPendingAmbiguousDismissal)
            #expect(registry.pendingReport == nil)
            #expect(!registry.attachedActivityIDs.contains("a3"))

            // Fresh read started after the dismissal sees empty and promotes s2 after retiring s1.
            let freshAttached = registry.attachedActivityIDs
            let freshEpoch = registry.dismissalEpoch
            _ = registry.settle(running: [], attachedBefore: freshAttached, readEpoch: freshEpoch)
            #expect(!registry.hasPendingAmbiguousDismissal)
            #expect(registry.pendingReport == .ended(sessionID: "s1"))
            registry.acknowledge(.ended(sessionID: "s1"))
            #expect(registry.pendingReport == .dismissed(sessionID: "s2"))
        }

        @Test func anActivityAttachedAfterTheListWasReadIsNotMissing() {
            var registry = DeliveryActivityRegistry()
            registry.attach(activityID: "a1", sessionID: "s1")
            let attached = registry.attachedActivityIDs
            registry.attach(activityID: "a2", sessionID: "s2")

            let kept = registry.settle(running: [("a1", "s1")], attachedBefore: attached)
            #expect(kept == "a1")
            #expect(registry.attachedActivityIDs == ["a1", "a2"])
            #expect(registry.pendingReport == nil)
        }

        @Test func aRetiredDuplicateIsClearedBeforeTheSurvivorsDismissal() {
            // The server holds push-started s2 while local s1 has no token yet.
            var registry = DeliveryActivityRegistry()
            registry.attach(activityID: "a1", sessionID: "s1")
            _ = registry.settle(running: [("a1", "s1"), ("a2", "s2")])
            let dismissed = registry.end("a1", dismissed: true)
            #expect(dismissed)
            #expect(registry.pendingReport == .ended(sessionID: "s2"))
            registry.acknowledge(.ended(sessionID: "s2"))
            #expect(registry.pendingReport == .dismissed(sessionID: "s1"))
            registry.acknowledge(.dismissed(sessionID: "s1"))
            #expect(registry.pendingReport == nil)
        }

        @Test func anEndDuringRegistrationStaysPendingUntilAcknowledged() {
            var registry = DeliveryActivityRegistry()
            registry.attach(activityID: "a1", sessionID: "s1")
            registry.recordToken("t1", for: "a1")
            let inFlight = registry.pendingReport
            #expect(inFlight == .active(.init(sessionID: "s1", token: "t1")))
            registry.retire(activityID: "a1", sessionID: "s1")
            registry.acknowledge(.active(.init(sessionID: "s1", token: "t1")))

            // A failed clear is never acknowledged, so it outlives new Activities and is sent first.
            #expect(registry.pendingReport == .ended(sessionID: "s1"))
            registry.attach(activityID: "a2", sessionID: "s2")
            registry.recordToken("t2", for: "a2")
            #expect(registry.pendingReport == .ended(sessionID: "s1"))
            registry.acknowledge(.ended(sessionID: "s1"))
            #expect(registry.pendingReport == .active(.init(sessionID: "s2", token: "t2")))
        }

        @Test func dismissalBeforeTheFirstTokenIsReported() {
            var registry = DeliveryActivityRegistry()
            registry.attach(activityID: "a1", sessionID: "s1")
            let dismissed = registry.end("a1", dismissed: true)
            #expect(dismissed)
            registry.recordToken("t1", for: "a1")
            #expect(registry.pendingReport == .dismissed(sessionID: "s1"))

            // A replacement supersedes the unsent dismissal, but the server still retires s1.
            registry.attach(activityID: "a2", sessionID: "s2")
            registry.recordToken("t2", for: "a2")
            #expect(registry.pendingReport == .ended(sessionID: "s1"))
        }

        @Test func startBackoffBoundsRetriesAndResetsOnSuccess() {
            let start = Date(timeIntervalSinceReferenceDate: 0)
            var backoff = LiveActivityRequestPolicy.Backoff()
            #expect(backoff.allows(at: start))
            backoff.refused(at: start)
            #expect(!backoff.allows(at: start.addingTimeInterval(29)))
            #expect(backoff.allows(at: start.addingTimeInterval(30)))
            for _ in 0..<20 { backoff.refused(at: start) }
            #expect(backoff.notBefore == start.addingTimeInterval(LiveActivityRequestPolicy.Backoff.ceiling))
            backoff.succeeded()
            #expect(backoff.allows(at: start))
        }
    #endif
}
