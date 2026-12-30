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
    private func imageJSON(_ id: String, _ describe: ImageProcessingJobState) -> JSONValue {
        .object([
            "id": .string(id), "position": .null, "capturedAt": .null, "capturedAtOffsetMinutes": .null,
            "targetState": "pending", "skipReason": .null, "originalUrl": .string("synthetic://\(id)"),
            "cutoutUrl": .null, "cutout": .null, "describe": .string(describe.rawValue),
            "describeStartedAt": .null, "describeCompletedAt": .null,
            "describeAttemptMs": .null, "describeWaitingMs": .null, "localAnalysisReady": true,
            "cutoutReason": .null, "describeReason": .null, "description": .null, "recognizedText": .null,
            "deviceWorkState": .null, "deviceWorkError": .null, "deviceWorkAttempts": 0,
        ])
    }

    private func image(_ id: String, _ describe: ImageProcessingJobState) throws -> PhotoRunImage {
        try imageJSON(id, describe).decoded()
    }

    // CUBBY-1BJ: the console's automatic start ignored the Run's processor choice and asked the
    // server to group a Claude/Codex handoff Run, which it refuses. The Start grouping button was
    // already hidden there; both now read the one gate.
    @Test @MainActor func onlyARunWithoutAProcessorChoiceStartsGroupingHere() throws {
        let snapshot = try RunSnapshot([
            "runId": "RUN-2345", "purpose": "photo_inventory", "status": "running", "operations": [],
        ])
        func session(_ processor: PhotoRunProcessor?) throws -> RunConsoleSession {
            let review: PhotoRunReviewResponse = try JSONValue.object([
                "review": [
                    "runId": "RUN-2345", "runStatus": "running", "proposals": [], "unassignedImageIds": [],
                ],
                "images": [imageJSON("IMG-2345", .ready)],
                "lifecycle": [
                    "processor": processor.map { JSONValue.string($0.rawValue) } ?? .null,
                    "phase": "ready_for_handoff", "plannedImageCount": 1,
                    "openBatchCount": 0, "finalizedImageCount": 1, "describedImageCount": 1,
                    "failedImageIds": [], "skippedImageCount": 0, "proposedGroupCount": 0,
                    "committedGroupCount": 0, "dispatchError": .null,
                ],
            ]).decoded()
            return RunConsoleSession(snapshot: snapshot, review: review)
        }
        #expect(try session(nil).groupingReadiness == .readyToStart)
        #expect(try session(.external).groupingReadiness == nil)
        #expect(try session(.cubby).groupingReadiness == nil)
    }

    @Test func groupingReadinessHoldsForSkippedAndFailedDescriptions() throws {
        let ready = try image("IMG-2345", .ready)
        let skipped = try image("IMG-2346", .skipped)
        let failed = try image("IMG-2347", .failed)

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
                images: [skipped, try image("IMG-2348", .leased)], runStatus: .running) == .processing)
        // Continued without: an excluded photo no longer holds grouping.
        var excluded = skipped
        excluded.targetState = .skipped
        #expect(
            PhotoGroupingReadiness(images: [ready, excluded], runStatus: .running)
                == .readyToStart)
    }
}
