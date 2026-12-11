import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitWorkflows

@Suite("Photo grouping readiness")
struct PhotoGroupingReadinessTests {
    // Regression (server RUN-6KHAT): a skipped description counted as described, so grouping
    // auto-started on a photo with no description. Skipped and failed both hold grouping, even
    // when the Run already stopped for review, until the member continues without them.
    private func image(_ id: String, _ describe: ImageProcessingJobState) -> PhotoRunImage {
        PhotoRunImage(
            id: ImageCode(id), position: nil, capturedAt: nil, capturedAtOffsetMinutes: nil,
            targetState: .pending, skipReason: nil, originalUrl: "synthetic://\(id)",
            cutoutUrl: nil, cutout: nil, describe: describe,
            describeStartedAt: nil, describeCompletedAt: nil,
            describeAttemptMs: nil, describeWaitingMs: nil, localAnalysisReady: true,
            cutoutReason: nil, describeReason: nil, description: nil, recognizedText: nil,
            deviceWorkState: nil, deviceWorkError: nil, deviceWorkAttempts: 0)
    }

    // CUBBY-1BJ: the console's automatic start ignored the Run's processor choice and asked the
    // server to group a Claude/Codex handoff Run, which it refuses. The Start grouping button was
    // already hidden there; both now read the one gate.
    @Test @MainActor func onlyARunWithoutAProcessorChoiceStartsGroupingHere() throws {
        let snapshot = try RunSnapshot([
            "runId": "RUN-2345", "purpose": "photo_inventory", "status": "running", "operations": [],
        ])
        func session(_ processor: PhotoRunProcessor?) -> RunConsoleSession {
            RunConsoleSession(
                snapshot: snapshot,
                review: PhotoRunReviewResponse(
                    review: PhotoGroupProposalList(
                        runId: "RUN-2345", runStatus: .running, proposals: [], unassignedImageIds: []),
                    images: [image("IMG-2345", .ready)],
                    lifecycle: PhotoRunLifecycle(
                        processor: processor, phase: .readyForHandoff, plannedImageCount: 1,
                        openBatchCount: 0, finalizedImageCount: 1, describedImageCount: 1,
                        failedImageIds: [], skippedImageCount: 0, proposedGroupCount: 0,
                        committedGroupCount: 0, dispatchError: nil)))
        }
        #expect(session(nil).groupingReadiness == .readyToStart)
        #expect(session(.external).groupingReadiness == nil)
        #expect(session(.cubby).groupingReadiness == nil)
    }

    @Test func groupingReadinessHoldsForSkippedAndFailedDescriptions() {
        let ready = image("IMG-2345", .ready)
        let skipped = image("IMG-2346", .skipped)
        let failed = image("IMG-2347", .failed)

        #expect(
            PhotoGroupingReadiness(images: [ready, skipped], runStatus: .running)
                == .descriptionsMissing([skipped.id]))
        #expect(
            PhotoGroupingReadiness(
                images: [ready, skipped, failed], runStatus: .needsReview)
                == .descriptionsMissing([skipped.id, failed.id]))
        // Still processing elsewhere: no answer is asked for yet.
        #expect(
            PhotoGroupingReadiness(
                images: [skipped, image("IMG-2348", .leased)], runStatus: .running) == .processing)
        // Continued without: an excluded photo no longer holds grouping.
        var excluded = skipped
        excluded.targetState = .skipped
        #expect(
            PhotoGroupingReadiness(images: [ready, excluded], runStatus: .running)
                == .readyToStart)
    }
}
