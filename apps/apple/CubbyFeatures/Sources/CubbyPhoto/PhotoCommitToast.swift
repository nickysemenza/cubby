import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import SwiftUI

extension View {
    /// The app-wide photo commit status, one bar that follows a hand-off through uploading, its
    /// Undo window and saving, with Undo in the same place until the save starts, and says
    /// "Added" only once the server confirms it. A failure or a job that needs attention (Retry,
    /// Continue, Check status) shows as soon as no Undo is running. Mount it at the app root and inside every
    /// full-screen cover or sheet that hands photos off: only the frontmost mounted host draws
    /// it, so Undo is never hidden behind a presentation and never shows twice.
    ///
    /// `belowBar` keeps it off the toolbar of a sheet that stays open after handing photos off.
    package func photoCommitToast(belowBar: Bool = false) -> some View {
        modifier(PhotoCommitToastModifier(belowBar: belowBar))
    }
}

private struct PhotoCommitToastModifier: ViewModifier {
    let belowBar: Bool
    @Environment(AppModel.self) private var appModel
    @State private var detection: LocationDetectionModel?
    @State private var hostID = UUID()

    func body(content: Content) -> some View {
        let coordinator = appModel.photoCommits
        content
            .onAppear { coordinator.registerToastHost(hostID) }
            .onDisappear { coordinator.unregisterToastHost(hostID) }
            .onChange(of: ObjectIdentifier(coordinator)) { _, _ in
                coordinator.registerToastHost(hostID)
            }
            .overlay(alignment: .top) {
                if coordinator.toastHosts.last == hostID {
                    toast(coordinator)
                        .padding(.top, belowBar ? CubbyTokens.touchTarget + CubbyTokens.Space.lg : 0)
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

    private func toast(_ coordinator: PhotoCommitCoordinator) -> some View {
        PhotoCommitToast(coordinator: coordinator) { attached in
            guard let imageID = attached.imageID else { return }
            detection = LocationDetectionModel(
                client: appModel.client, locationID: LocationCode(rawValue: attached.recordID),
                locationTitle: attached.title, imageID: imageID)
        }
    }
}

extension LocationDetectionModel: Identifiable {}

private struct ToastDiagnostic: Identifiable {
    let id = UUID()
    let diagnostic: ErrorDiagnostic
}

private struct PhotoCommitToast: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let coordinator: PhotoCommitCoordinator
    let onFindItems: (PhotoCommitCoordinator.Attached) -> Void
    @State private var expandedDiagnostic: ToastDiagnostic?

    private enum Content: Equatable {
        case uploading(PhotoCommitCoordinator.Upload)
        case undo(PendingPhotoCommitQueue.Job)
        case linkUndo(PhotoCommitCoordinator.LinkUndo)
        case linkFailure
        case failure(PhotoCommitCoordinator.Failure)
        case attention(PendingPhotoCommitQueue.Job)
        case saving(PendingPhotoCommitQueue.Job)
        case added(PhotoCommitCoordinator.Added)
        case attached(PhotoCommitCoordinator.Attached)
    }

    /// An expiring Undo always wins: older failures and attention notices wait until its window
    /// closes, and a second hand-off adds its own bar, so no Undo is ever masked.
    private var contents: [Content] {
        let undoable =
            coordinator.queue.undoableJobs.map(Content.undo)
            + coordinator.linkUndos.reversed().map(Content.linkUndo)
        guard undoable.isEmpty else {
            return coordinator.uploads.reversed().map(Content.uploading) + undoable
        }
        return notice.map { [$0] } ?? []
    }

    private var notice: Content? {
        if coordinator.linkFailure { return .linkFailure }
        if let failure = coordinator.failure { return .failure(failure) }
        if let job = coordinator.queue.jobsNeedingAttention.last { return .attention(job) }
        if let upload = coordinator.uploads.last { return .uploading(upload) }
        if let job = coordinator.queue.jobs.last(where: { $0.phase == .committing }) { return .saving(job) }
        if let attached = coordinator.lastAttached, attached.entity == .location, attached.imageID != nil {
            return .attached(attached)
        }
        return coordinator.added.map(Content.added)
    }

    /// Bars keep their position as identity, so one hand-off moving from uploading to saved
    /// updates in place rather than sliding out and in again.
    private struct Slot: Identifiable {
        let id: Int
        let content: Content
    }

    var body: some View {
        let slots = contents.enumerated().map { Slot(id: $0.offset, content: $0.element) }
        VStack(spacing: CubbyTokens.Space.xs) {
            ForEach(slots) { slot in
                bar(slot.content)
                    .transition(reduceMotion ? .opacity : .move(edge: .top).combined(with: .opacity))
            }
        }
        .animation(reduceMotion ? nil : .snappy, value: slots.count)
        .padding(.horizontal, CubbyTokens.Space.md)
        .padding(.top, CubbyTokens.Space.xs)
        .sheet(item: $expandedDiagnostic) { item in
            ErrorReportSheet(diagnostic: item.diagnostic).nativeSheet(.errorReport)
        }
    }

    private func toastButton(
        _ title: String, role: ButtonRole? = nil, semibold: Bool = false,
        identifier: String? = nil, action: @escaping () -> Void
    ) -> some View {
        Button(role: role, action: action) {
            Text(title)
                .fontWeight(semibold ? .semibold : .regular)
                .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .accessibilityIdentifier(identifier ?? "")
    }

    private func bar(_ content: Content) -> some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            switch content {
            case .uploading(let upload):
                PhotoUploadStatus(title: upload.title, progress: coordinator.progress(of: upload))
                Spacer(minLength: 0)
                toastButton("Undo", semibold: true, identifier: "photos.toast.cancelUpload") {
                    coordinator.cancelUpload(upload.id)
                }
            case .undo(let job):
                Image(.upload).foregroundStyle(CubbyTokens.interaction).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 0) {
                    Text("Adding to \(job.title)").lineLimit(1)
                    if case .undoWindow(let deadline) = job.phase {
                        Text(
                            "Saves in \(Text(timerInterval: Date.now...max(.now, deadline), showsHours: false))"
                        )
                        .font(.caption)
                        .monospacedDigit()
                        .foregroundStyle(.secondary)
                        .accessibilityLabel("Uploaded, saving soon")
                    }
                }
                Spacer(minLength: 0)
                toastButton("Undo", semibold: true, identifier: "photos.toast.undo") {
                    coordinator.undo(jobID: job.id)
                }
            case .linkUndo(let link):
                VStack(alignment: .leading, spacing: 0) {
                    Text("Saving meal details")
                    Text(
                        "Saves in \(Text(timerInterval: Date.now...max(.now, link.deadline), showsHours: false))"
                    )
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
                toastButton("Undo", semibold: true, identifier: "photos.toast.undoLink") {
                    coordinator.undoLink(link.id)
                }
            case .linkFailure:
                Text("Couldn’t save meal details")
                Spacer(minLength: 0)
                toastButton("Retry") { coordinator.retryLink() }
                toastButton("Dismiss") { coordinator.dismissLinkFailure() }
            case .saving(let job):
                LoadingIndicator.spinner(label: "Saving", hiddenFromAccessibility: true)
                Text("Adding to \(job.title)").lineLimit(1)
                Spacer(minLength: 0)
            case .added(let added):
                Image(.success).foregroundStyle(CubbyTokens.positive).accessibilityHidden(true)
                Text("Added to \(added.title)").lineLimit(1)
                Spacer(minLength: 0)
            case .failure(let failure):
                Button {
                    expandedDiagnostic = ToastDiagnostic(diagnostic: .from(message: failure.message))
                } label: {
                    HStack(spacing: CubbyTokens.Space.sm) {
                        Image(.warning).foregroundStyle(CubbyTokens.destructive)
                        VStack(alignment: .leading, spacing: 0) {
                            Text("Couldn’t add photos").lineLimit(1)
                            Text(failure.message).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                        }
                    }
                    .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityHint("Shows full error details")
                Spacer(minLength: 0)
                toastButton("OK") { coordinator.failure = nil }
            case .attention(let job):
                let detail = attentionDetail(job)
                Button {
                    expandedDiagnostic = ToastDiagnostic(diagnostic: .from(message: detail))
                } label: {
                    HStack(spacing: CubbyTokens.Space.sm) {
                        Image(.warning).foregroundStyle(CubbyTokens.warningInk)
                        VStack(alignment: .leading, spacing: 0) {
                            Text(job.title).lineLimit(1)
                            Text(detail).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                        }
                    }
                    .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityHint("Shows full error details")
                Spacer(minLength: 0)
                attentionActions(job)
            case .attached(let attached):
                Image(.success).foregroundStyle(CubbyTokens.positive)
                Text("Added to \(attached.title)").lineLimit(1)
                Spacer(minLength: 0)
                toastButton("Find items", identifier: "photos.toast.findItems") {
                    onFindItems(attached)
                    coordinator.lastAttached = nil
                }
                Button {
                    coordinator.lastAttached = nil
                } label: {
                    Image(.close)
                        .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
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
        case .partiallyCommitted(let committed, let total):
            "\(committed) of \(total) added. The rest weren’t sent yet."
        default: ""
        }
    }

    @ViewBuilder private func attentionActions(_ job: PendingPhotoCommitQueue.Job) -> some View {
        switch job.phase {
        case .needsReconciliation:
            toastButton("Check status") { coordinator.queue.reconcile(jobID: job.id) }
        case .failed, .interrupted, .partiallyCommitted:
            let retryLabel = if case .partiallyCommitted = job.phase { "Continue" } else { "Retry" }
            toastButton(retryLabel) { coordinator.queue.retry(jobID: job.id) }
            toastButton("Discard", role: .destructive) { coordinator.discard(jobID: job.id) }
        default:
            EmptyView()
        }
    }
}

/// "Adding to …" with the upload's share under it. Its own view, so only it redraws per event.
private struct PhotoUploadStatus: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let title: String
    let progress: Double?

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text("Adding to \(title)").lineLimit(1)
            ProgressView(value: progress ?? 0)
                .progressViewStyle(.linear)
                .tint(CubbyTokens.interaction)
                .animation(reduceMotion ? nil : .linear(duration: 0.2), value: progress)
                .accessibilityLabel(progress == nil ? "Preparing photos" : "Uploading")
        }
    }
}
