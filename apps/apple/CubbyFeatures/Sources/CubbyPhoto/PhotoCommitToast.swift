import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import SwiftUI

extension View {
    /// The app-wide photo commit status: a quiet bar while assigned photos upload, then Undo for
    /// the newest commit still inside its Undo window, then Retry or Check status for one that
    /// needs attention. Applied once at the app root so it outlives the sheet that started it.
    package func photoCommitToast() -> some View {
        modifier(PhotoCommitToastModifier())
    }
}

private struct PhotoCommitToastModifier: ViewModifier {
    @Environment(AppModel.self) private var appModel
    @State private var detection: LocationDetectionModel?

    func body(content: Content) -> some View {
        content
            .overlay(alignment: .top) {
                PhotoCommitToast(coordinator: appModel.photoCommits) { attached in
                    guard let imageID = attached.imageID else { return }
                    detection = LocationDetectionModel(
                        client: appModel.client, locationID: LocationCode(rawValue: attached.recordID),
                        locationTitle: attached.title, imageID: imageID)
                }
            }
            .sheet(item: $detection) { model in
                NavigationStack {
                    LocationDetectionView(model: model)
                        .toolbar {
                            ToolbarItem(placement: .cancellationAction) { Button("Done") { detection = nil } }
                        }
                }
                .nativeSheet(.editor)
            }
    }
}

extension LocationDetectionModel: Identifiable {}

private struct PhotoCommitToast: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let coordinator: PhotoCommitCoordinator
    let onFindItems: (PhotoCommitCoordinator.Attached) -> Void

    private enum Content: Equatable {
        case uploading(PhotoCommitCoordinator.Upload)
        case undo(PendingPhotoCommitQueue.Job)
        case failure(PhotoCommitCoordinator.Failure)
        case attention(PendingPhotoCommitQueue.Job)
        case attached(PhotoCommitCoordinator.Attached)
    }

    private var content: Content? {
        if let failure = coordinator.failure { return .failure(failure) }
        if let job = coordinator.queue.jobsNeedingAttention.last { return .attention(job) }
        if let job = coordinator.queue.activeUndo { return .undo(job) }
        if let upload = coordinator.uploads.last { return .uploading(upload) }
        if let attached = coordinator.lastAttached, attached.entity == .location, attached.imageID != nil {
            return .attached(attached)
        }
        return nil
    }

    var body: some View {
        let content = content
        Group {
            if let content {
                bar(content)
                    .transition(reduceMotion ? .opacity : .move(edge: .top).combined(with: .opacity))
            }
        }
        .animation(reduceMotion ? nil : .snappy, value: content)
        .padding(.horizontal, CubbyTokens.Space.md)
        .padding(.top, CubbyTokens.Space.xs)
    }

    private func bar(_ content: Content) -> some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            switch content {
            case .uploading(let upload):
                if let progress = upload.progress {
                    ProgressView(value: progress).progressViewStyle(.circular).controlSize(.small)
                } else {
                    ProgressView().controlSize(.small)
                }
                Text(upload.title).lineLimit(1)
                Spacer(minLength: 0)
            case .undo(let job):
                Image(.success).foregroundStyle(CubbyTokens.positive)
                Text(job.title).lineLimit(1)
                Spacer(minLength: 0)
                Button("Undo") { coordinator.undo(jobID: job.id) }
                    .fontWeight(.semibold)
                    .accessibilityIdentifier("photos.toast.undo")
            case .failure(let failure):
                Image(.warning).foregroundStyle(CubbyTokens.destructive)
                VStack(alignment: .leading, spacing: 0) {
                    Text("Couldn't add photos").lineLimit(1)
                    Text(failure.message).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                }
                Spacer(minLength: 0)
                Button("OK") { coordinator.failure = nil }
            case .attention(let job):
                Image(.warning).foregroundStyle(CubbyTokens.warning)
                VStack(alignment: .leading, spacing: 0) {
                    Text(job.title).lineLimit(1)
                    Text(attentionDetail(job)).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                }
                Spacer(minLength: 0)
                attentionActions(job)
            case .attached(let attached):
                Image(.success).foregroundStyle(CubbyTokens.positive)
                Text(attached.title).lineLimit(1)
                Spacer(minLength: 0)
                Button("Find items") {
                    onFindItems(attached); coordinator.lastAttached = nil
                }
                .accessibilityIdentifier("photos.toast.findItems")
                Button {
                    coordinator.lastAttached = nil
                } label: {
                    Image(.close)
                }
                .accessibilityLabel("Dismiss")
            }
        }
        .font(.subheadline)
        .padding(.horizontal, CubbyTokens.Space.md)
        .frame(minHeight: CubbyTokens.touchTarget)
        .frame(maxWidth: 520)
        .glassEffect(.regular, in: .capsule)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("photos.toast")
    }

    private func attentionDetail(_ job: PendingPhotoCommitQueue.Job) -> String {
        switch job.phase {
        case .needsReconciliation(let message): "Cubby may have saved these. \(message)"
        case .failed(let message): message
        case .interrupted: "Interrupted before sending"
        default: ""
        }
    }

    @ViewBuilder private func attentionActions(_ job: PendingPhotoCommitQueue.Job) -> some View {
        switch job.phase {
        case .needsReconciliation:
            Button("Check status") { coordinator.queue.reconcile(jobID: job.id) }
        case .failed, .interrupted:
            Button("Retry") { coordinator.queue.retry(jobID: job.id) }
            Button("Discard", role: .destructive) { coordinator.queue.discard(jobID: job.id) }
        default:
            EmptyView()
        }
    }
}
