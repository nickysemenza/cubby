import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import Observation
import SwiftUI

/// A photo-inventory Run's processing: upload and description progress, the lifecycle status,
/// per-photo recovery and the start of grouping. List content, so the Run console places it
/// among its own sections. Reviewing the proposed groups is web's: the Run's `work` section
/// leads with photo progress and a handoff row to `run/<id>#work`.
struct RunPhotoProgressSection: View {
    let runID: String
    let session: RunConsoleSession
    @State private var recovery = RunPhotoRecovery()

    var body: some View {
        if session.review != nil {
            Section {
                RunPhotoProgressContent(runID: runID, session: session, recovery: recovery)
            } header: {
                Text("Photo processing")
            }
        }
    }
}

/// Owned by the record page so folding Work cannot unlock a pending recovery.
@MainActor @Observable
final class RunPhotoRecovery {
    var isPending = false
}

/// Plain-container photo processing view used by `RecordPageSectionView` inside the shared page
/// shell and by `RunPhotoProgressSection`.
struct RunPhotoProgressContent: View {
    let runID: String
    let session: RunConsoleSession

    let recovery: RunPhotoRecovery

    @Environment(AppModel.self) private var appModel

    private var actionBusy: Bool { session.busy || recovery.isPending }

    var body: some View {
        if let review = session.review {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                photoProcessing(review.images)
                if review.lifecycle.processor != nil {
                    lifecycleStatus(review)
                } else if review.review.proposals.isEmpty, let readiness = session.groupingReadiness {
                    Text(readiness.message).foregroundStyle(.secondary)
                    switch readiness {
                    case .readyToStart:
                        Button {
                            Task {
                                guard !actionBusy, session.review?.review.runId == runID,
                                    session.groupingReadiness == .readyToStart
                                else { return }
                                await session.startGrouping(runID: runID, client: appModel.client)
                            }
                        } label: {
                            Label("Start grouping", icon: .stack)
                        }
                        .disabled(actionBusy)
                    case .descriptionsMissing(let ids):
                        continueWithoutButton(ids)
                    case .waitingForPhotos, .processing, .working, .needsReviewOnWeb:
                        EmptyView()
                    }
                } else {
                    let proposed = review.review.proposals.filter { $0.state == .proposed }.count
                    if proposed > 0 {
                        Text(
                            "\(proposed) item \(proposed == 1 ? "group is" : "groups are") ready for review.")
                    }
                }
            }
        }
    }

    @ViewBuilder private func lifecycleStatus(_ review: PhotoRunReviewResponse) -> some View {
        switch review.lifecycle.phase {
        case .waitingForUpload:
            Text("Waiting for the remaining photos to upload.").foregroundStyle(.secondary)
        case .describing:
            Text(
                "Describing photos · \(review.lifecycle.describedImageCount)/\(review.lifecycle.finalizedImageCount)"
            )
            .foregroundStyle(.secondary)
        case .grouping:
            Label("Grouping photos", icon: .stack)
        case .readyForHandoff:
            Text("Photo descriptions are ready for Claude or Codex.")
            Button("Copy agent prompt", systemImage: CubbyIcon.copy.systemName) {
                Clipboard.copy(
                    "Use Cubby MCP to inspect photo import \(runID). Read its photos and descriptions, propose item groups, and leave the groups for member review. Do not create or approve products. Optional device analysis must not delay grouping."
                )
            }
        case .needsAttention:
            Label("Some photos need attention", icon: .warning)
            if let error = review.lifecycle.dispatchError {
                Text(error).textSelection(.enabled)
            }
            if !review.lifecycle.failedImageIds.isEmpty {
                ForEach(review.images.filter { review.lifecycle.failedImageIds.contains($0.id) }, id: \.id) {
                    image in
                    HStack(alignment: .top) {
                        Thumb(url: URL(string: image.originalUrl), size: 58)
                        VStack(alignment: .leading) {
                            Text(missingDescriptionText(image)).textSelection(.enabled)
                            Button("Retry this photo") {
                                Task {
                                    await recoverPhotos([image.id], context: "photos.retryImageProcessing") {
                                        _ = try await appModel.client.retryImageProcessing(
                                            .init(id: image.id))
                                    }
                                }
                            }
                            .disabled(actionBusy)
                        }
                    }
                }
                continueWithoutButton(review.lifecycle.failedImageIds)
            }
        case .readyForReview:
            Text("Item groups are ready for review.")
        case .completed:
            Label("Import completed", icon: .approve)
        case .unrecognized:
            EmptyView()
        }
    }

    private func recoverPhotos(
        _ ids: [ImageCode], context: String, perform: () async throws -> Void
    ) async {
        guard !actionBusy, !ids.isEmpty, let review = session.review, review.review.runId == runID else {
            return
        }
        let failed: [ImageCode]
        if case .descriptionsMissing(let missing) = session.groupingReadiness {
            failed = missing
        } else {
            failed = review.lifecycle.failedImageIds
        }
        guard ids.allSatisfy(failed.contains) else { return }
        recovery.isPending = true
        defer { recovery.isPending = false }
        do {
            try await perform()
        } catch {
            appModel.handle(error, context: context)
        }
        await session.refresh(runID: runID, client: appModel.client)
    }

    /// The server lists failed and skipped descriptions alike in `failedImageIds`; a skip keeps
    /// its own reason wording.
    private func missingDescriptionText(_ image: PhotoRunImage) -> String {
        if image.describe == .skipped {
            return image.describeReason.map(imageSkipReasonText) ?? "Photo description was skipped"
        }
        return image.describeReason ?? "Photo description failed"
    }

    /// Excludes photos whose description failed or was skipped, so grouping continues without them.
    private func continueWithoutButton(_ ids: [ImageCode]) -> some View {
        Button(ids.count == 1 ? "Continue without this photo" : "Continue without these \(ids.count) photos")
        {
            Task {
                await recoverPhotos(ids, context: "photos.excludeFailedDescriptions") {
                    _ = try await appModel.client.excludeFailedPhotoDescriptions(
                        .init(runId: runID, imageIds: ids))
                }
            }
        }
        .disabled(actionBusy || ids.isEmpty)
    }

    private func photoProcessing(_ images: [PhotoRunImage]) -> some View {
        let described = images.filter { $0.describe == .ready || $0.describe == .skipped }.count
        let cutouts = images.filter { $0.cutout == .ready || $0.cutout == .skipped }.count
        let deviceDone = images.filter(\.localAnalysisReady).count
        return VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: CubbyTokens.Space.xl) {
                    processingCount("Device · optional", done: deviceDone, total: images.count)
                    processingCount("Description", done: described, total: images.count)
                    processingCount("Lift · optional", done: cutouts, total: images.count)
                }
                VStack(alignment: .leading) {
                    processingCount("Device · optional", done: deviceDone, total: images.count)
                    processingCount("Description", done: described, total: images.count)
                    processingCount("Lift · optional", done: cutouts, total: images.count)
                }
            }
            if !images.isEmpty,
                images.allSatisfy({ $0.describe == .ready }),
                let first = images.compactMap(\.describeStartedAt).min(),
                let last = images.compactMap(\.describeCompletedAt).max()
            {
                Text(
                    "Described \(images.count) photos in \(last.timeIntervalSince(first).formatted(.number.precision(.fractionLength(1)))) seconds"
                )
                .font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    private func processingCount(_ title: String, done: Int, total: Int) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(title).font(.caption2).foregroundStyle(.secondary)
            Text("\(done)/\(total)").font(.subheadline.weight(.semibold)).monospacedDigit()
        }
    }
}
