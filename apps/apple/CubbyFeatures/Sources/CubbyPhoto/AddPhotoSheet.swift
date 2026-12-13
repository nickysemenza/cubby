import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

/// Picks, previews, and uploads one photo for an entity. Shows the lifted subject next to the
/// original when Vision found one, with a cutout preview and cover choice underneath.
package struct AddPhotoSheet: View {
    @Bindable package var capture: PhotoCaptureModel
    package var onDone: (ImageCode) -> Void
    @Environment(AppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss
    @State private var previewing = false
    @State private var reviewDraft: PhotoReviewDraft?
    @State private var path: [AddPhotoRoute] = []
    @State private var preparingUpload = false
    @State private var operationTask: Task<Void, Never>?
    @State private var draftDismissal = DraftDismissalState()
    @State private var deliveredResult = false
    @State private var detection: LocationDetectionModel?
    @State private var pendingPhotoID = UUID().uuidString

    package init(capture: PhotoCaptureModel, onDone: @escaping (ImageCode) -> Void) {
        self.capture = capture
        self.onDone = onDone
    }

    package var body: some View {
        NavigationStack(path: $path) {
            ScrollView {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xl) {
                    switch capture.phase {
                    case .picking:
                        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                            Text("Photo").cubbyEyebrow()
                            PhotoSourceButtons(maxSelectionCount: 1, reviewsUploads: false) { selections in
                                if let selection = selections.first {
                                    capture.receive(selection)
                                }
                            }
                        }
                    case .preparing:
                        SheetCard {
                            HStack(spacing: CubbyTokens.Space.md) {
                                if let progress = capture.preparationProgress {
                                    ProgressView(value: progress, total: 1)
                                        .frame(width: 64)
                                } else {
                                    LoadingIndicator(label: "Preparing photo").controlSize(.small)
                                }
                                Text("Preparing the full-quality photo…")
                                    .font(.cubbyBody)
                                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                            }
                        }
                    case .lifting:
                        SheetCard {
                            HStack(spacing: CubbyTokens.Space.md) {
                                LoadingIndicator(label: "Lifting subject").controlSize(.small)
                                Text("Lifting the subject…")
                                    .font(.cubbyBody)
                                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                            }
                        }
                    case .ready, .uploading, .failed:
                        preview
                        options
                        if case .uploading(let step) = capture.phase {
                            SheetCard {
                                HStack(spacing: CubbyTokens.Space.md) {
                                    LoadingIndicator(label: Self.label(for: step)).controlSize(.small)
                                    Text(Self.label(for: step))
                                        .font(.cubbyBody)
                                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                                }
                            }
                        }
                        if preparingUpload {
                            SheetCard {
                                HStack(spacing: CubbyTokens.Space.md) {
                                    LoadingIndicator(label: "Checking final photo").controlSize(.small)
                                    Text("Checking the final photo…")
                                        .font(.cubbyBody)
                                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                                }
                            }
                        }
                        if case .failed(let message) = capture.phase {
                            Text(message)
                                .font(.cubbyLabel)
                                .foregroundStyle(CubbyTokens.destructive)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    case .done(let imageID):
                        SheetCard {
                            HStack(spacing: CubbyTokens.Space.md) {
                                Image(.approve)
                                    .foregroundStyle(CubbyTokens.interaction)
                                Text("Added to \(capture.entityTitle)")
                                    .font(.cubbyTitle)
                                    .foregroundStyle(CubbyTokens.foreground)
                            }
                        }
                        if capture.entity == .location {
                            Button(
                                "Find items in this photo", systemImage: CubbyIcon.recognizeText.systemName
                            ) {
                                detection = LocationDetectionModel(
                                    client: appModel.client, locationID: LocationCode(capture.entityID),
                                    locationTitle: capture.entityTitle, imageID: imageID)
                                path.append(.detection)
                            }
                            .buttonStyle(.bordered)
                            .accessibilityIdentifier("photo.add.findItems")
                        }
                    }
                }
                .padding(CubbyTokens.Space.md)
                .frame(maxWidth: CubbyTokens.readingWidth, alignment: .leading)
                .frame(maxWidth: .infinity)
            }
            .cubbyScreen()
            .navigationTitle("Add photo")
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { requestCancel() }
                        .disabled(isUploading || preparingUpload)
                        .accessibilityIdentifier("photo.add.cancel")
                }
                ToolbarItem(placement: .confirmationAction) {
                    switch capture.phase {
                    case .done(let id):
                        Button("Done") {
                            deliverResult(id)
                            dismiss()
                        }
                        .accessibilityIdentifier("photo.add.done")
                    case .ready, .failed:
                        Button("Upload") { startPreparingUpload() }
                            .disabled(capture.chosen == nil || !capture.canUpload || preparingUpload)
                            .accessibilityIdentifier("photo.add.upload")
                    default:
                        EmptyView()
                    }
                }
            }
            .navigationDestination(for: AddPhotoRoute.self) { route in
                switch route {
                case .review:
                    if let reviewDraft {
                        PhotoMatchReviewContent(
                            draft: reviewDraft,
                            onCancel: { path.removeLast() },
                            onContinue: { reviewed in
                                guard let reviewed = reviewed.first else { return }
                                capture.acceptFinalReview(reviewed)
                                path.removeLast()
                                startUpload()
                            })
                    }
                case .detection:
                    if let detection { LocationDetectionView(model: detection) }
                }
            }
        }
        .nativeSheet(.photo)
        .photoPreviewPresentation(isPresented: $previewing) {
            if let image = capture.chosen {
                PhotoPreview(
                    photos: [
                        PhotoAttachment(id: "selection", filename: "Selected photo", source: .local(image))
                    ], selectedID: "selection")
            }
        }
        .draftDismissal(
            $draftDismissal, isDirty: capture.hasDraft,
            isSaving: isUploading || preparingUpload,
            onDiscard: { dismiss() }
        )
        .onDisappear {
            operationTask?.cancel()
            operationTask = nil
            appModel.removePendingLocalPhoto(id: pendingPhotoID)
            capture.cancelPendingWork()
        }
    }

    private var isUploading: Bool {
        if case .uploading = capture.phase { return true }
        return false
    }

    @ViewBuilder
    private var preview: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            Text(
                capture.lifted?.foundSubject == true
                    ? (capture.useLifted ? "Lifted subject" : "Original") : "Photo"
            ).cubbyEyebrow()
            if let image = capture.chosen {
                Button {
                    previewing = true
                } label: {
                    // A just-picked local image has no bucket URL to size a transform for.
                    PhotoAttachmentImage(
                        photo: PhotoAttachment(
                            id: "selection", filename: "Selected photo", source: .local(image)),
                        renderedWidth: nil
                    )
                    .frame(maxWidth: .infinity, maxHeight: 320)
                    .background(checkerboard)
                    .clipShape(RoundedRectangle(cornerRadius: CubbyTokens.radiusPanel, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: CubbyTokens.radiusPanel, style: .continuous)
                            .strokeBorder(
                                CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
                    )
                }.buttonStyle(.plain).accessibilityLabel("Preview selected photo")
                    .accessibilityIdentifier("photo.add.preview")
            }
            if capture.lifted?.foundSubject == false {
                Text("No subject found; the photo goes up as it is.")
                    .font(.cubbyLabel)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
    }

    private var checkerboard: some View {
        // A visible ground for a transparent lift; white otherwise.
        CubbyTokens.inset
    }

    @ViewBuilder
    private var options: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            Text("Options").cubbyEyebrow()
            SheetCard(padding: 0, spacing: 0) {
                if capture.lifted == nil {
                    Button {
                        capture.prepareLift()
                    } label: {
                        Label("Lift the subject", icon: .portrait)
                            .font(.cubbyBody)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(CubbyTokens.Space.md)
                    }
                    .buttonStyle(.plain)
                    .disabled(!capture.canLift)
                    .accessibilityIdentifier("photo.add.liftSubject")
                    SheetCardDivider()
                }
                if capture.lifted?.foundSubject == true {
                    Picker("Preview", selection: $capture.useLifted) {
                        Text("Cutout").tag(true)
                        Text("Original").tag(false)
                    }
                    .pickerStyle(.segmented)
                    .padding(CubbyTokens.Space.md)
                    SheetCardDivider()
                    Text("Cubby uploads the original and saves your display preference with it.")
                        .font(.cubbyLabel)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .padding(CubbyTokens.Space.md)
                    SheetCardDivider()
                }
                if capture.canMakeCover {
                    Toggle("Make it the cover", isOn: $capture.makeCover)
                        .font(.cubbyBody)
                        .padding(CubbyTokens.Space.md)
                    SheetCardDivider()
                }
                Button {
                    capture.retake()
                } label: {
                    Label("Choose another", icon: .undo)
                        .font(.cubbyBody)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(CubbyTokens.Space.md)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("photo.add.chooseAnother")
            }
            .disabled(isUploading || preparingUpload)
        }
    }

    private func prepareAndUpload() async {
        guard !preparingUpload else { return }
        preparingUpload = true
        defer {
            if !Task.isCancelled { preparingUpload = false }
        }
        do {
            guard let item = try await capture.finalSelectionForReview() else {
                await uploadAndRefreshMatches()
                return
            }
            try await appModel.photoMatches.check([item], client: appModel.client)
            let candidateIDs = Set(
                (appModel.photoMatches.candidates[item.id] ?? []).map(\.id))
            if candidateIDs.subtracting(item.approvedCandidates).isEmpty {
                capture.acceptFinalReview(item)
                await uploadAndRefreshMatches()
            } else {
                if reviewDraft?.items.first?.id != item.id {
                    reviewDraft = PhotoReviewDraft(items: [item])
                }
                path.append(.review)
            }
        } catch is CancellationError {
        } catch {
            capture.failPreparation(error)
        }
    }

    private func startPreparingUpload() {
        operationTask?.cancel()
        operationTask = Task { await prepareAndUpload() }
    }

    private func startUpload() {
        operationTask?.cancel()
        operationTask = Task { await uploadAndRefreshMatches() }
    }

    private func requestCancel() {
        draftDismissal.request(
            isDirty: capture.hasDraft, isSaving: isUploading || preparingUpload,
            dismiss: dismiss)
    }

    private func uploadAndRefreshMatches() async {
        if let localImage = capture.chosen ?? capture.original {
            appModel.addPendingLocalPhoto(
                PendingLocalPhoto(
                    id: pendingPhotoID,
                    entity: capture.entity,
                    entityID: capture.entityID,
                    image: localImage,
                    statusLabel: "Uploading…"))
        }
        defer { appModel.removePendingLocalPhoto(id: pendingPhotoID) }
        await capture.upload()
        guard !Task.isCancelled, capture.uses(client: appModel.client) else { return }
        if case .done(let id) = capture.phase {
            appModel.recordEntityMutation(keys: [capture.entity, .image])
            deliverResult(id)
            // A Location photo stays open on its done state so it can offer item detection.
            if capture.entity != .location { dismiss() }
            Task { await appModel.photoMatches.refresh(client: appModel.client) }
        }
    }

    private func deliverResult(_ id: ImageCode) {
        guard !deliveredResult else { return }
        deliveredResult = true
        onDone(id)
    }

    private static func label(for step: PhotoUploader.Step) -> String {
        switch step {
        case .encoding: "Encoding…"
        case .presigning: "Asking for an upload slot…"
        case .uploading: "Uploading…"
        case .marking: "Confirming the upload…"
        case .attaching: "Attaching…"
        case .ordering: "Making it the cover…"
        case .done: "Done"
        }
    }
}

private enum AddPhotoRoute: Hashable {
    case review
    case detection
}
