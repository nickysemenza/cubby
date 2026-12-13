import CubbyKit
import Foundation
import Synchronization
import Testing

@testable import Cubby
@testable import CubbyAppCore
@testable import CubbyAppServices

#if os(iOS)
    import ActivityKit
#endif

@MainActor
@Suite("Device work Live Activity")
struct DeviceWorkLiveActivitySelectionTests {
    private func activity(
        id: String, kind: BackgroundActivity.Kind, age: TimeInterval,
        userInitiated: Bool = false, progress: Double? = nil
    ) -> BackgroundActivity {
        BackgroundActivity(
            id: id, kind: kind, title: id, phase: .running, progress: progress,
            detail: "In progress", startedAt: Date.now.addingTimeInterval(-age),
            link: .localActivity(id), isUserInitiated: userInitiated, isCancellable: false)
    }

    @Test func ignoresBriefWork() {
        let now = Date.now
        #expect(DeviceWorkLiveSelection.select([], at: now) == nil)
        #expect(
            DeviceWorkLiveSelection.select(
                [
                    activity(id: "short", kind: .upload, age: 5)
                ], at: now) == nil)
    }

    @Test func prioritizesSustainedUserWorkAndCountsOtherDeviceTasks() throws {
        let now = Date.now
        let selected = try #require(
            DeviceWorkLiveSelection.select(
                [
                    activity(id: "scan", kind: .libraryScan, age: 120, progress: 0.4),
                    activity(id: "companion-image-queue", kind: .companionJob, age: 120, progress: 0.5),
                    activity(id: "upload", kind: .upload, age: 5, userInitiated: true, progress: 0.2),
                ], at: now))
        #expect(selected.id == "upload")
        #expect(selected.additionalCount == 2)
        #expect(selected.progress == 0.2)
        #expect(selected.contentState().localActivityID == "upload")
        #expect(selected.contentState().systemName == CubbyIcon.upload.systemName)
        #expect(DeviceWorkLiveSelection.select([], at: now) == nil)
    }

    @Test func queueProcessingIsEligibleImmediatelyAndEndsWithItsSource() throws {
        let now = Date.now
        let queue = BackgroundActivity(
            id: "companion-image-queue", kind: .companionJob, title: "Processing image queue",
            phase: .running, progress: 0.25,
            detail: "4 running · 20 done · about 3 minutes at this pace",
            startedAt: now, link: .activity, isUserInitiated: false, isCancellable: false)
        let selection = try #require(DeviceWorkLiveSelection.select([queue], at: now))
        let state = selection.contentState()
        #expect(state.title == queue.title)
        #expect(state.detail == queue.detail)
        #expect(state.progress == 0.25)
        #expect(state.estimatedRemaining == nil)
        #expect(state.systemName == CubbyIcon.imageJob.systemName)
        #expect(state.destinationURL?.absoluteString == "cubby://activity")
        #expect(DeviceWorkLiveSelection.select([], at: now) == nil)
    }

    @Test func importProgressOpensItsServerRunInsteadOfALocalActivity() throws {
        let now = Date.now
        let upload = BackgroundActivity(
            id: "synthetic-import", kind: .upload, title: "Importing photos",
            phase: .running, progress: 0.5, detail: "Uploading", startedAt: now,
            link: .serverRun("RUN-ABCD"), isUserInitiated: true, isCancellable: false)
        let selected = try #require(DeviceWorkLiveSelection.select([upload], at: now))
        let state = selected.contentState()
        let presentation = DeviceWorkAttributes(sessionID: "synthetic").presentation(for: state)
        #expect(presentation.url?.absoluteString == "cubby://activity/RUN-ABCD")
        #expect(presentation.systemName == CubbyIcon.upload.systemName)
        let ended = DeviceWorkAttributes(sessionID: "synthetic").presentation(for: state.ending())
        #expect(ended.isRunning == false)
        #expect(ended.progress == nil)
        #expect(ended.url == presentation.url)
    }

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

    @Test func estimateNeedsObservedProgressAndResetsForAnotherTask() throws {
        let now = Date.now
        var estimate = DeviceWorkProgressETA()
        let first = try #require(
            DeviceWorkLiveSelection.select(
                [activity(id: "scan", kind: .libraryScan, age: 40, progress: 0.2)], at: now))
        estimate.record(first, at: now)
        #expect(estimate.remaining(at: now) == nil)

        let advanced = try #require(
            DeviceWorkLiveSelection.select(
                [activity(id: "scan", kind: .libraryScan, age: 60, progress: 0.4)],
                at: now.addingTimeInterval(20)))
        estimate.record(advanced, at: now.addingTimeInterval(20))
        #expect(estimate.remaining(at: now.addingTimeInterval(20)) == 60)

        let other = try #require(
            DeviceWorkLiveSelection.select(
                [activity(id: "upload", kind: .upload, age: 40, progress: 0.5)],
                at: now.addingTimeInterval(20)))
        estimate.record(other, at: now.addingTimeInterval(20))
        #expect(estimate.remaining(at: now.addingTimeInterval(20)) == nil)
        estimate.record(nil, at: now.addingTimeInterval(21))
        #expect(estimate.remaining(at: now.addingTimeInterval(21)) == nil)
    }

    #if os(iOS)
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
            #expect(state.items.map(\.hasThumbnail) == [true, true, true])
            #expect(state.items.map { $0.isLogoThumbnail == true } == [false, true, false])
            #expect(state.items[0].subtitle == "Synthetic Vendor 1 · Carrier")
            #expect(state.items[0].statusText == "Out for delivery")
            #expect(state.items[0].outForDelivery == true)
            #expect(state.items[1].subtitle == "Synthetic Vendor 2")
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
            #expect(updatedState.items[1].hasThumbnail == false)
            #expect(updatedState.items[1].isLogoThumbnail == false)
            #expect(updatedState.items[1].subtitle == "Synthetic Vendor 2 · Carrier")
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
