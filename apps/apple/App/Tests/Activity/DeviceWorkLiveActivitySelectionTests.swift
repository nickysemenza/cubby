import CubbyKit
import Foundation
import Synchronization
import Testing

@testable import Cubby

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
        #expect(selected.contentState().symbol == "arrow.up.doc")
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
        #expect(state.symbol == "photo.badge.gearshape")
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
        #expect(presentation.symbol == "arrow.up.doc")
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
        #expect(presentation.symbol == "exclamationmark.circle")
        #expect(presentation.isRunning == false)
        #expect(presentation.url?.absoluteString == "cubby://activity/RUN-ABCD")
        #expect(state.shouldEnd)
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        #expect(state.dismissalDate(at: now).timeIntervalSince(now) == 1_200)

        let complete = PhotoRunActivityAttributes.ContentState(
            phase: "completed", title: "Photo import complete", detail: "5 photos imported",
            completed: 5, total: 5, needsAttention: false)
        #expect(complete.shouldEnd)
        #expect(attributes.presentation(for: complete).symbol == "checkmark.circle")
        #expect(attributes.presentation(for: complete).isRunning == false)
        let processing = PhotoRunActivityAttributes.ContentState(
            phase: "describing", title: "Describing photos", detail: "3 of 5",
            completed: 3, total: 5, needsAttention: false)
        #expect(processing.shouldEnd == false)
        #expect(attributes.presentation(for: processing).symbol == "photo.stack")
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
        @Test func deliveryLiveActivityStartRunsOffMainAndStopsOnQuotaOrVisibilityError() async {
            let items = (1...5).map { index in
                HouseholdPulseSnapshot.Delivery(
                    shipmentShortcode: "SHIP-000\(index)", purchaseShortcode: "PUR-0001",
                    vendorName: "Synthetic Vendor", carrier: "Carrier", etaDate: nil,
                    hasEmail: true, hasShop: false, hasCharge: false, delivered: false)
            }
            let seenMainThread = Mutex(false)
            let attempts = Mutex<[String]>([])
            let quotaError = await HouseholdPulseCoordinator.startActivities(
                items, now: .now, areEnabled: { true }
            ) { item, _ in
                if Thread.isMainThread { seenMainThread.withLock { $0 = true } }
                let count = attempts.withLock { list -> Int in
                    list.append(item.shipmentShortcode)
                    return list.count
                }
                if count == 2 { throw ActivityAuthorizationError.targetMaximumExceeded }
            }
            #expect(quotaError == nil)
            #expect(seenMainThread.withLock { $0 } == false)
            #expect(attempts.withLock { $0 } == ["SHIP-0001", "SHIP-0002"])

            let visibilityAttempts = Mutex(0)
            let visibilityError = await HouseholdPulseCoordinator.startActivities(
                items, now: .now, areEnabled: { true }
            ) { _, _ in
                visibilityAttempts.withLock { $0 += 1 }
                throw ActivityAuthorizationError.visibility
            }
            #expect(visibilityError == nil)
            #expect(visibilityAttempts.withLock { $0 } == 1)

            let unexpected = await HouseholdPulseCoordinator.startActivities(
                items, now: .now, areEnabled: { true }
            ) { _, _ in
                throw ActivityAuthorizationError.attributesTooLarge
            }
            #expect(unexpected as? ActivityAuthorizationError == .attributesTooLarge)
        }
    #endif
}
