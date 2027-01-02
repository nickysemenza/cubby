import CoreGraphics
import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import Photos
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

#if os(iOS)
    import AVFoundation
    import UIKit
#elseif os(macOS)
    import AppKit
#endif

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
        try Task.checkCancellation()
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

/// Reads chosen image files (Files on iOS, Finder or a drop on macOS) into selections, keeping
/// their original bytes. Security-scoped URLs are opened only for the copy.
enum PhotoFileImport {
    static func selections(from urls: [URL]) async throws -> [PhotoSelectionItem] {
        var items: [PhotoSelectionItem] = []
        for url in urls {
            try Task.checkCancellation()
            let accessing = url.startAccessingSecurityScopedResource()
            defer { if accessing { url.stopAccessingSecurityScopedResource() } }
            let item = try await Task.detached(priority: .userInitiated) {
                let file = try PhotoFile.materialize(from: url)
                return PhotoSelectionItem(file: file, preview: try file.thumbnail())
            }.value
            items.append(item)
        }
        return items
    }
}

/// The system picker can share individual photos without full library access.
enum PhotoSystemPickerImport {
    static func selections(from chosen: [PhotosPickerItem]) async throws -> [PhotoSelectionItem] {
        var selections: [PhotoSelectionItem] = []
        for item in chosen {
            try Task.checkCancellation()
            if let id = item.itemIdentifier, let asset = await PhotoLibraryIO.shared.asset(identifier: id),
                let preview = try? await PhotoLibraryIO.shared.thumbnail(for: asset, network: true)
            {
                selections.append(PhotoSelectionItem(asset: asset, preview: preview))
                continue
            }
            try Task.checkCancellation()
            guard let data = try await item.loadTransferable(type: Data.self) else {
                throw PhotoFile.Failure.unreadable
            }
            let identifier = item.itemIdentifier
            let selected = try await Task.detached(priority: .userInitiated) {
                let file = try PhotoFile.materialize(data: data, filename: "Photo")
                return PhotoSelectionItem(
                    file: file, preview: try file.thumbnail(),
                    id: PhotoSelectionItem.pickerID(identifier: identifier, data: data))
            }.value
            if !selections.contains(where: { $0.id == selected.id }) { selections.append(selected) }
        }
        try Task.checkCancellation()
        return selections
    }
}

/// Camera availability and permission, asked only when the member taps the camera.
enum PhotoCameraAccess {
    static var isAvailable: Bool {
        #if os(iOS)
            UIImagePickerController.isSourceTypeAvailable(.camera)
        #else
            false
        #endif
    }

    /// `true` once the camera may open; asks the system the first time.
    static func request() async -> Bool {
        #if os(iOS)
            switch AVCaptureDevice.authorizationStatus(for: .video) {
            case .authorized: return true
            case .notDetermined: return await AVCaptureDevice.requestAccess(for: .video)
            default: return false
            }
        #else
            return false
        #endif
    }
}

/// Permission recovery belongs beside the blocked photo source, on both platforms.
struct PhotoAccessSettingsButton: View {
    var title: String = "Open Settings"
    @Environment(\.openURL) private var openURL

    var body: some View {
        Button(title) {
            #if os(iOS)
                if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
            #elseif os(macOS)
                if let url = URL(
                    string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Photos")
                {
                    NSWorkspace.shared.open(url)
                }
            #endif
        }
    }
}

/// Shown in place of the grid without full Photos access. Attach mode can use the system picker
/// for selected photos, and the camera and image files also need no library access.
struct PhotoAccessEmptyState: View {
    @Environment(AppModel.self) private var appModel
    let onTakePhoto: (() -> Void)?
    let onChooseFiles: () -> Void
    var onChoosePhotos: (() -> Void)?

    private var library: PhotoLibraryStore { appModel.photoLibrary }

    var body: some View {
        ContentUnavailableView {
            Label("See what's already in Cubby", icon: .photos)
        } description: {
            if onChoosePhotos != nil {
                Text("Choose individual photos without granting access to your whole library.")
            } else {
                Text(
                    library.authorization == .notDetermined
                        ? "With full Photos access, Cubby marks photos it already has so you never add one twice. Photos you pick start uploading while you choose where they go, and are only added once you choose."
                        : "Cubby needs full Photos access to browse your library. You can still take a photo or choose image files."
                )
            }
        } actions: {
            VStack(spacing: CubbyTokens.Space.sm) {
                if let onChoosePhotos {
                    Button("Choose Photos", systemImage: CubbyIcon.photos.systemName, action: onChoosePhotos)
                        .buttonStyle(.borderedProminent)
                        .accessibilityIdentifier("photos.access.choose")
                } else if library.authorization == .notDetermined {
                    Button("Grant Photos Access") {
                        Task {
                            await library.requestAccess(
                                matches: appModel.photoMatches, client: appModel.client)
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .accessibilityIdentifier("photos.access.grant")
                } else {
                    PhotoAccessSettingsButton()
                        .buttonStyle(.borderedProminent)
                        .accessibilityIdentifier("photos.access.settings")
                }
                if let onTakePhoto {
                    Button("Take Photo", systemImage: CubbyIcon.camera.systemName, action: onTakePhoto)
                        .accessibilityIdentifier("photos.access.camera")
                }
                Button(
                    "Choose from Files", systemImage: CubbyIcon.fileImport.systemName, action: onChooseFiles
                )
                .accessibilityIdentifier("photos.access.files")
            }
        }
    }
}

/// The camera's way into the library, after Apple Camera: the newest photo as a rounded
/// thumbnail, or the Photos glyph before access is granted or while the library is empty.
package struct PhotoLibraryThumbnailButton: View {
    @Environment(AppModel.self) private var appModel
    @Environment(\.displayScale) private var displayScale
    let action: () -> Void
    @State private var image: CGImage?

    private static let side: CGFloat = 44

    package init(action: @escaping () -> Void) {
        self.action = action
    }

    package var body: some View {
        let library = appModel.photoLibrary
        Button(action: action) {
            ZStack {
                if let image {
                    Image(decorative: image, scale: 1).resizable().scaledToFill()
                } else {
                    Image(.photos).font(.title3).foregroundStyle(.white)
                }
            }
            .frame(width: Self.side, height: Self.side)
            .background(.black.opacity(0.35))
            .clipShape(.rect(cornerRadius: CubbyTokens.Radius.well))
            .overlay(
                RoundedRectangle(cornerRadius: CubbyTokens.Radius.well).strokeBorder(
                    .white.opacity(0.9), lineWidth: 1.5)
            )
            .contentShape(.rect(cornerRadius: CubbyTokens.Radius.well))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Photo library")
        .accessibilityHint("Choose photos from your library")
        .accessibilityIdentifier("camera.library")
        .task(id: library.hasFullAccess) { await loadNewest(library) }
    }

    private nonisolated struct FetchedAsset: @unchecked Sendable {
        let asset: PHAsset
    }

    @concurrent
    private static func fetchNewestImageAsset() async -> FetchedAsset? {
        let options = PHFetchOptions()
        options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
        options.fetchLimit = 1
        return PHAsset.fetchAssets(with: .image, options: options).firstObject.map(FetchedAsset.init)
    }

    private func loadNewest(_ library: PhotoLibraryStore) async {
        guard library.hasFullAccess else {
            image = nil
            return
        }
        guard let newest = await Self.fetchNewestImageAsset()?.asset, !Task.isCancelled else { return }
        image = try? await library.gridThumbnail(for: newest, pixelSize: Int(Self.side * displayScale))
    }
}
