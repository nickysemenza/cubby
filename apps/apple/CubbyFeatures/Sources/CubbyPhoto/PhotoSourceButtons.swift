import CoreGraphics
import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import Photos
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

#if os(iOS)
    import AVFoundation
    import Photos
    import PhotosUI
    import UIKit
#elseif os(macOS)
    import AppKit
    import UniformTypeIdentifiers
#endif

/// Shared camera and library selection. Sources retain their original bytes; only the bounded
/// 256px preview is decoded for the UI. Callers decide whether to upload, match, or attach them.
package struct PhotoSourceButtons: View {
    package let onSelection: ([PhotoSelectionItem]) -> Void
    package let maxSelectionCount: Int
    package let reviewsUploads: Bool
    @Environment(AppModel.self) private var appModel
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase
    @State private var matchingSession = UUID()
    @State private var showingLibrary = false
    @State private var review: PhotoMatchReviewBatch?

    package init(onImage: @escaping (CGImage) -> Void) {
        maxSelectionCount = 1
        reviewsUploads = false
        onSelection = { selections in
            if let first = selections.first { onImage(first.preview) }
        }
    }

    package init(
        maxSelectionCount: Int, reviewsUploads: Bool = true,
        onSelection: @escaping ([PhotoSelectionItem]) -> Void
    ) {
        self.reviewsUploads = reviewsUploads
        self.maxSelectionCount = maxSelectionCount
        self.onSelection = onSelection
    }

    #if os(iOS) || os(macOS)
        @State private var photoItems: [PhotosPickerItem] = []
        @State private var pendingPickedItems: [PhotosPickerItem] = []
    #endif
    #if os(iOS)
        @State private var showingCamera = false
        @State private var showingCameraPermission = false
        @State private var cameraPreparation = CameraPhotoPreparation()
    #elseif os(macOS)
        @State private var showingFileImporter = false
        @State private var failedURLs: [URL] = []
        @State private var fileImportActive = false
    #endif
    @State private var pickError: String?
    @State private var preparing = false
    @State private var preparationProgress = 0.0
    @State private var pendingSelections: [PhotoSelectionItem?] = []
    @State private var failedIndexes: [Int] = []
    @State private var preparationTask: Task<Void, Never>?

    package var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            LazyVGrid(columns: cubbyTwoColumns, spacing: CubbyTokens.Space.md) { controls }
                .disabled(preparing)
            if preparing { ProgressView("Preparing photos…", value: preparationProgress, total: 1) }
            if let pickError {
                Text(pickError)
                    .font(.cubbyLabel)
                    .foregroundStyle(CubbyTokens.destructive)
                    .fixedSize(horizontal: false, vertical: true)
                Button("Retry failed photos") {
                    #if os(iOS)
                        if let data = cameraPreparation.pendingData {
                            preparationTask = Task { await receiveCameraData(data) }
                        } else {
                            preparationTask = Task { await retryPicked() }
                        }
                    #elseif os(macOS)
                        if fileImportActive {
                            handleFileImport(.success(failedURLs), retrying: true)
                        } else {
                            preparationTask = Task { await retryPicked() }
                        }
                    #endif
                }.disabled(preparing)
                Button("Continue without failed photos") { finishPending(skipFailed: true) }
                    .disabled(preparing || pendingSelections.compactMap { $0 }.isEmpty)
            }
        }
        .sheet(isPresented: $showingLibrary) {
            LibraryPickerSheet(maxSelectionCount: maxSelectionCount) { selections in
                Task { @MainActor in
                    await Task.yield()
                    deliver(selections)
                }
            }
            .nativeSheet(.picker)
        }
        .sheet(item: $review) { batch in
            PhotoMatchReviewSheet(draft: batch.draft, onContinue: onSelection)
        }
        #if os(iOS) || os(macOS)
            .onChange(of: photoItems) { _, items in
                guard !items.isEmpty else { return }
                preparationTask?.cancel()
                preparationTask = Task { await loadPicked(items) }
            }
        #endif
        #if os(iOS)
            .alert("Camera access is off", isPresented: $showingCameraPermission) {
                Button("Open Settings") {
                    if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text(
                    "Allow Camera access for Cubby in Settings to take photos. If access is restricted, check the device’s restrictions."
                )
            }
            .fullScreenCover(isPresented: $showingCamera) {
                CameraPicker { data in
                    preparationTask?.cancel()
                    preparationTask = Task { await receiveCameraData(data) }
                }
                .ignoresSafeArea()
            }
        #elseif os(macOS)
            .fileImporter(
                isPresented: $showingFileImporter, allowedContentTypes: [.image],
                allowsMultipleSelection: maxSelectionCount > 1
            ) { handleFileImport($0) }
        #endif
        .task {
            if reviewsUploads {
                appModel.photoMatches.acquire(matchingSession)
                await appModel.photoMatches.refresh(client: appModel.client)
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active && reviewsUploads {
                Task { await appModel.photoMatches.refresh(client: appModel.client) }
            }
        }
        .onDisappear {
            if reviewsUploads { appModel.photoMatches.release(matchingSession) }
            preparationTask?.cancel()
            preparationTask = nil
        }
    }

    @ViewBuilder
    private var controls: some View {
        if PHPhotoLibrary.authorizationStatus(for: .readWrite) == .authorized {
            Button {
                showingLibrary = true
            } label: {
                ActionTile(
                    title: "Browse Photos", symbol: "photo.on.rectangle.angled",
                    detail: "See what is in Cubby")
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("photo.source.browseLibrary")
        }
        #if os(iOS) || os(macOS)
            let pickerTitle = libraryPickerTitle
            PhotosPicker(
                selection: $photoItems, maxSelectionCount: maxSelectionCount, selectionBehavior: .ordered,
                matching: .images, preferredItemEncoding: .current
            ) {
                ActionTile(
                    title: pickerTitle,
                    symbol: "photo.on.rectangle", detail: "From your library")
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("photo.source.systemPicker")
            #if os(iOS)
                if UIImagePickerController.isSourceTypeAvailable(.camera) {
                    Button {
                        Task {
                            let status = AVCaptureDevice.authorizationStatus(for: .video)
                            if status == .authorized {
                                showingCamera = true
                            } else if status == .notDetermined {
                                if await AVCaptureDevice.requestAccess(for: .video) {
                                    showingCamera = true
                                } else {
                                    showingCameraPermission = true
                                }
                            } else {
                                showingCameraPermission = true
                            }
                        }
                    } label: {
                        ActionTile(title: "Take photo", symbol: "camera", detail: "Use the camera")
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("photo.source.camera")
                }
            #endif
        #endif
        #if os(macOS)
            Button {
                showingFileImporter = true
            } label: {
                ActionTile(
                    title: maxSelectionCount == 1 ? "Choose file" : "Choose files",
                    symbol: "folder", detail: "Import an image")
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("photo.source.files")
        #endif
    }

    private var libraryPickerTitle: String {
        #if os(macOS)
            "Choose from Photos"
        #else
            maxSelectionCount == 1 ? "Choose photo" : "Choose photos"
        #endif
    }

    private func deliver(_ selections: [PhotoSelectionItem]) {
        // The draft is built here, once per batch, and owned by the batch rather than seeded
        // into the sheet's own @State — see `PhotoMatchReviewBatch`'s doc comment.
        if reviewsUploads {
            review = PhotoMatchReviewBatch(items: selections, draft: PhotoReviewDraft(items: selections))
        } else {
            onSelection(selections)
        }
    }

    private func finishPending(skipFailed: Bool) {
        guard skipFailed || failedIndexes.isEmpty else { return }
        let selections = pendingSelections.compactMap { $0 }
        guard !selections.isEmpty else { return }
        pendingSelections = []
        failedIndexes = []
        pickError = nil
        #if os(macOS)
            fileImportActive = false
        #endif
        deliver(selections)
    }

    #if os(iOS) || os(macOS)
        private func loadPicked(_ items: [PhotosPickerItem]) async {
            guard !items.isEmpty else { return }
            pickError = nil
            preparing = true
            #if os(macOS)
                fileImportActive = false
            #elseif os(iOS)
                cameraPreparation.pendingData = nil
            #endif
            preparationProgress = 0
            pendingPickedItems = items
            pendingSelections = Array(repeating: nil, count: items.count)
            failedIndexes = []
            defer {
                preparing = false
                photoItems = []
            }
            for (index, item) in items.enumerated() {
                do {
                    pendingSelections[index] = try await selection(for: item) { [self] fraction in
                        Task { @MainActor in
                            preparationProgress = (Double(index) + fraction) / Double(items.count)
                        }
                    }
                    preparationProgress = Double(index + 1) / Double(items.count)
                } catch is CancellationError {
                    return
                } catch {
                    failedIndexes.append(index)
                    pickError = error.localizedDescription
                    Diagnostics.report(error, context: "photo.picker.prepare")
                }
            }
            if failedIndexes.isEmpty { finishPending(skipFailed: false) }
        }

        private func retryPicked() async {
            guard !failedIndexes.isEmpty else { return }
            preparing = true
            pickError = nil
            let retryIndexes = failedIndexes
            failedIndexes = []
            defer { preparing = false }
            for (offset, index) in retryIndexes.enumerated() {
                do {
                    pendingSelections[index] = try await selection(for: pendingPickedItems[index]) {
                        [self] fraction in
                        Task { @MainActor in
                            preparationProgress = (Double(offset) + fraction) / Double(retryIndexes.count)
                        }
                    }
                } catch is CancellationError {
                    return
                } catch {
                    failedIndexes.append(index)
                    pickError = error.localizedDescription
                    Diagnostics.report(error, context: "photo.picker.prepare.retry")
                }
                preparationProgress = Double(offset + 1) / Double(retryIndexes.count)
            }
            if failedIndexes.isEmpty { finishPending(skipFailed: false) }
        }

        private func selection(
            for item: PhotosPickerItem, progress: @escaping @Sendable (Double) -> Void
        ) async throws -> PhotoSelectionItem {
            if let identifier = item.itemIdentifier,
                let asset = await PhotoLibraryIO.shared.asset(identifier: identifier)
            {
                let preview = try await PhotoLibraryIO.shared.thumbnail(
                    for: asset, network: true, progress: progress)
                return PhotoSelectionItem(asset: asset, preview: preview)
            }
            guard let data = try await item.loadTransferable(type: Data.self) else {
                throw CocoaError(.fileReadCorruptFile)
            }
            let contentType = item.supportedContentTypes.first?.preferredMIMEType ?? "image/jpeg"
            return try await Task.detached(priority: .userInitiated) {
                let suffix = UTType(mimeType: contentType)?.preferredFilenameExtension ?? "jpg"
                let file = try PhotoFile.materialize(
                    data: data, filename: "photo.\(suffix)", contentType: contentType, capturedAt: nil)
                return PhotoSelectionItem(file: file, preview: try file.thumbnail())
            }.value
        }

    #endif
    #if os(iOS)
        private func receiveCameraData(_ data: Data) async {
            pickError = nil
            preparing = true
            pendingPickedItems = []
            pendingSelections = []
            failedIndexes = []
            defer { preparing = false }
            do {
                let selection = try await cameraPreparation.prepare(data)
                guard !Task.isCancelled else { return }
                deliver([selection])
            } catch is CancellationError {
                return
            } catch {
                pickError = error.localizedDescription
                Diagnostics.report(error, context: "photo.camera.prepare")
            }
        }
    #endif
    #if os(macOS)
        private func handleFileImport(_ result: Result<[URL], any Error>, retrying: Bool = false) {
            pickError = nil
            do {
                let urls = try result.get()
                if !retrying {
                    pendingSelections = Array(repeating: nil, count: urls.count)
                    failedIndexes = []
                    failedURLs = urls
                    fileImportActive = true
                }
                preparationTask?.cancel()
                preparationTask = Task { await prepareFiles(urls, retrying: retrying) }
            } catch {
                pickError = error.localizedDescription
                Diagnostics.report(error, context: "photo.file.prepare")
            }
        }

        private func prepareFiles(_ urls: [URL], retrying: Bool) async {
            preparing = true
            preparationProgress = 0
            let indexes = retrying ? failedIndexes : Array(urls.indices)
            failedIndexes = []
            defer { preparing = false }
            for (offset, index) in indexes.enumerated() {
                let url = urls[index]
                do {
                    let accessing = url.startAccessingSecurityScopedResource()
                    defer { if accessing { url.stopAccessingSecurityScopedResource() } }
                    pendingSelections[index] = try await Task.detached(priority: .userInitiated) {
                        let file = try PhotoFile.materialize(from: url)
                        return PhotoSelectionItem(file: file, preview: try file.thumbnail())
                    }.value
                } catch is CancellationError {
                    return
                } catch {
                    failedIndexes.append(index)
                    pickError = error.localizedDescription
                    Diagnostics.report(error, context: "photo.file.prepare")
                }
                preparationProgress = Double(offset + 1) / Double(max(1, indexes.count))
            }
            if failedIndexes.isEmpty { finishPending(skipFailed: false) }
        }
    #endif
}

/// Keep the source until preparation succeeds so a camera failure can retry the same photo.
@MainActor
@Observable
package final class CameraPhotoPreparation {
    package var pendingData: Data?

    package init() {}

    package func prepare(
        _ data: Data,
        using prepare: (Data) async throws -> PhotoSelectionItem = prepareSelection
    ) async throws -> PhotoSelectionItem {
        pendingData = data
        let selection = try await prepare(data)
        pendingData = nil
        return selection
    }

    private static func prepareSelection(_ data: Data) async throws -> PhotoSelectionItem {
        try await Task.detached(priority: .userInitiated) {
            let file = try PhotoFile.materialize(
                data: data, filename: "camera-photo.jpg", contentType: "image/jpeg", capturedAt: .now)
            return PhotoSelectionItem(file: file, preview: try file.thumbnail())
        }.value
    }
}

/// Permission recovery belongs beside the blocked photo source, on both platforms.
struct PhotoAccessSettingsButton: View {
    @Environment(\.openURL) private var openURL

    var body: some View {
        #if os(iOS)
            Button("Open Settings") {
                if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
            }
        #elseif os(macOS)
            Button("Open System Settings") {
                if let url = URL(
                    string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Photos")
                {
                    NSWorkspace.shared.open(url)
                }
            }
        #endif
    }
}
