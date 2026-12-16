import CoreGraphics
import CubbyKit
import Foundation
import Photos
import Synchronization
import UniformTypeIdentifiers

#if os(macOS)
    import AppKit

    private typealias PhotoKitImage = NSImage
#else
    import UIKit

    private typealias PhotoKitImage = UIImage
#endif

/// PhotoKit may callback before returning its request ID, repeatedly, or during cancellation.
nonisolated private final class PhotoRequest<Value: Sendable>: Sendable {
    private struct State {
        var continuation: CheckedContinuation<Value, Error>?
        var result: Result<Value, Error>?
        var requestID: PHImageRequestID?
        var cancelled = false
    }
    private let state = Mutex(State())

    func install(_ continuation: CheckedContinuation<Value, Error>) {
        let result: Result<Value, Error>? = state.withLock { state in
            if let result = state.result { return result }
            state.continuation = continuation
            return nil
        }
        if let result { continuation.resume(with: result) }
    }

    func started(_ id: PHImageRequestID, manager: PHImageManager) {
        let cancelled = state.withLock { state in
            state.requestID = id
            return state.cancelled
        }
        if cancelled { manager.cancelImageRequest(id) }
    }

    func finish(_ result: Result<Value, Error>) {
        let continuation = state.withLock { state in
            guard state.result == nil else { return Optional<CheckedContinuation<Value, Error>>.none }
            state.result = result
            let continuation = state.continuation
            state.continuation = nil
            return continuation
        }
        continuation?.resume(with: result)
    }

    func cancel(manager: PHImageManager) {
        let id = state.withLock { state in
            state.cancelled = true
            return state.requestID
        }
        finish(.failure(CancellationError()))
        if let id { manager.cancelImageRequest(id) }
    }
}

package actor PhotoLibraryIO {
    package static let shared = PhotoLibraryIO()
    private let manager = PHCachingImageManager()
    /// The perceptual-hash source size. Every stored fingerprint was computed from a 256px
    /// `.aspectFit` frame, so `hashImage(for:)` must keep requesting exactly this or saved hashes
    /// stop comparing equal. Never use it for display.
    private static let hashTargetSize = CGSize(width: 256, height: 256)

    /// The assets currently preheated for the grid window and the pixel size they were preheated
    /// at, so `updatePreheatWindow` only starts/stops the difference.
    private var preheated: [String: PHAsset] = [:]
    private var preheatPixelSize = 0

    package func asset(identifier: String) -> PHAsset? {
        PHAsset.fetchAssets(withLocalIdentifiers: [identifier], options: nil).firstObject
    }

    /// Resolve only the Photos assets supplied by the caller. Missing mappings are expected for
    /// assets without iCloud Photos identity or assets outside the currently allowed library.
    @concurrent
    package static func cloudIdentifiers(forLocalIdentifiers localIDs: [String]) async -> [String: String] {
        var identifiers: [String: String] = [:]
        for start in stride(from: 0, to: localIDs.count, by: 200) {
            guard !Task.isCancelled else { return identifiers }
            let batch = Array(localIDs[start..<min(start + 200, localIDs.count)])
            let mappings = PHPhotoLibrary.shared().cloudIdentifierMappings(forLocalIdentifiers: batch)
            for (id, mapping) in mappings {
                if case .success(let cloudID) = mapping {
                    identifiers[id] = cloudID.archivalStringValue
                }
            }
        }
        return identifiers
    }

    // MARK: - Grid thumbnails (display only)

    /// The options every grid request and grid preheat share: PhotoKit only serves a preheated
    /// frame when the request matches the caching call's size, content mode and options.
    nonisolated private static func gridOptions(network: Bool) -> PHImageRequestOptions {
        let options = PHImageRequestOptions()
        options.version = .current
        options.deliveryMode = .opportunistic
        options.resizeMode = .fast
        options.isNetworkAccessAllowed = network
        return options
    }

    nonisolated private static func gridTargetSize(_ pixelSize: Int) -> CGSize {
        let bucket = PhotoThumbnailKey.bucket(for: pixelSize)
        return CGSize(width: bucket, height: bucket)
    }

    /// A square-cropped grid tile at the tile's real pixel size (for example ~390px for a 3-column
    /// iPhone grid at 3x). `.opportunistic` may yield a fast degraded frame before the final one;
    /// the stream finishes after the final frame. Display only: it never hashes, never touches
    /// `PhotoMatchStore`, and its frames must never become a perceptual-hash input.
    package func gridThumbnail(
        for asset: PHAsset, pixelSize: Int, network: Bool = false
    ) -> AsyncThrowingStream<CGImage, Error> {
        progressiveImage(
            for: asset, targetSize: Self.gridTargetSize(pixelSize), contentMode: .aspectFill,
            options: Self.gridOptions(network: network))
    }

    /// Preheats the grid's visible window plus lookahead instead of whole months: only assets
    /// entering the window start caching and only assets leaving it stop. A pixel-size change
    /// (rotation, column density) restarts the window at the new size.
    package func updatePreheatWindow(assets: [PHAsset], pixelSize: Int) {
        let targetSize = Self.gridTargetSize(pixelSize)
        let options = Self.gridOptions(network: false)
        let wanted = Dictionary(
            assets.map { ($0.localIdentifier, $0) }, uniquingKeysWith: { first, _ in first })
        let bucket = PhotoThumbnailKey.bucket(for: pixelSize)
        if bucket != preheatPixelSize, !preheated.isEmpty {
            manager.stopCachingImages(
                for: Array(preheated.values), targetSize: Self.gridTargetSize(preheatPixelSize),
                contentMode: .aspectFill, options: options)
            preheated = [:]
        }
        preheatPixelSize = bucket
        let diff = Self.preheatDiff(previous: Set(preheated.keys), wanted: Set(wanted.keys))
        let stopping = diff.stop.compactMap { preheated[$0] }
        let starting = diff.start.compactMap { wanted[$0] }
        if !stopping.isEmpty {
            manager.stopCachingImages(
                for: stopping, targetSize: targetSize, contentMode: .aspectFill, options: options)
        }
        if !starting.isEmpty {
            manager.startCachingImages(
                for: starting, targetSize: targetSize, contentMode: .aspectFill, options: options)
        }
        preheated = wanted
    }

    /// Stops every window preheat (the grid left the screen).
    package func stopPreheating() {
        guard !preheated.isEmpty else { return }
        manager.stopCachingImages(
            for: Array(preheated.values), targetSize: Self.gridTargetSize(preheatPixelSize),
            contentMode: .aspectFill, options: Self.gridOptions(network: false))
        preheated = [:]
    }

    /// The ids to start and stop when the preheat window moves from `previous` to `wanted`.
    nonisolated package static func preheatDiff(
        previous: Set<String>, wanted: Set<String>
    ) -> (start: Set<String>, stop: Set<String>) {
        (wanted.subtracting(previous), previous.subtracting(wanted))
    }

    // MARK: - Hash source

    /// The fixed 256px `.aspectFit`, final-quality frame used only for perceptual hashing. Kept
    /// byte-for-byte compatible with every hash already stored; never shown in the grid.
    package func hashImage(for asset: PHAsset, network: Bool = false) async throws -> CGImage {
        let options = PHImageRequestOptions()
        options.version = .current
        options.deliveryMode = .highQualityFormat
        options.resizeMode = .exact
        options.isNetworkAccessAllowed = network
        return try await finalImage(
            for: asset, targetSize: Self.hashTargetSize, contentMode: .aspectFit, options: options)
    }

    /// The 256px hash-source frame, optionally fetched from iCloud with progress. Explicit
    /// selection and import call this because their `PhotoSelectionItem.preview` doubles as the
    /// hash input; new display code should use `previewImage` or `gridThumbnail` instead.
    package func thumbnail(
        for asset: PHAsset, network: Bool = false, progress: (@Sendable (Double) -> Void)? = nil
    )
        async throws -> CGImage
    {
        let options = PHImageRequestOptions()
        options.version = .current
        options.deliveryMode = .highQualityFormat
        options.resizeMode = .exact
        options.isNetworkAccessAllowed = network
        options.progressHandler = { value, _, _, _ in progress?(value) }
        return try await finalImage(
            for: asset, targetSize: Self.hashTargetSize, contentMode: .aspectFit, options: options)
    }

    /// Progressive 256px frames, kept for call sites that have not moved to `gridThumbnail`.
    package func thumbnails(for asset: PHAsset, network: Bool = false)
        async -> AsyncThrowingStream<CGImage, Error>
    {
        let options = PHImageRequestOptions()
        options.version = .current
        options.deliveryMode = .opportunistic
        options.resizeMode = .exact
        options.isNetworkAccessAllowed = network
        return progressiveImage(
            for: asset, targetSize: Self.hashTargetSize, contentMode: .aspectFit, options: options)
    }

    // MARK: - Full-screen preview

    /// A screen-sized, uncropped, final-quality image for full-screen preview, so the preview is
    /// sharp instead of a stretched grid or hash frame. Fetches from iCloud by default because the
    /// user explicitly opened this photo.
    package func previewImage(
        for asset: PHAsset, targetPixelSize: CGSize, network: Bool = true,
        progress: (@Sendable (Double) -> Void)? = nil
    ) async throws -> CGImage {
        let options = PHImageRequestOptions()
        options.version = .current
        options.deliveryMode = .highQualityFormat
        options.resizeMode = .fast
        options.isNetworkAccessAllowed = network
        options.progressHandler = { value, _, _, _ in progress?(value) }
        let size = CGSize(width: max(1, targetPixelSize.width), height: max(1, targetPixelSize.height))
        return try await finalImage(for: asset, targetSize: size, contentMode: .aspectFit, options: options)
    }

    // MARK: - Classification

    /// A 512px, local-only (no iCloud network fetch) thumbnail for the classification sweep.
    /// Deliberately its own request rather than reusing the hash source — Vision's classifier does
    /// better on a larger frame, and this must never treat a `PHImageResultIsDegradedKey` frame as
    /// final the way the grid's progressive stream can.
    ///
    /// `PHImageRequestOptions` has no QoS/priority knob of its own — `PHImageManager` services
    /// every request on its own internal queue regardless of the calling `Task`'s priority, so
    /// the sweep's `Task(priority: .utility)` (`PhotoClassificationSweep.reconcile()`) governs
    /// only the Vision/actor work around this call, not the PhotoKit fetch itself.
    package func classificationThumbnail(for asset: PHAsset) async throws -> CGImage {
        let options = PHImageRequestOptions()
        options.version = .current
        options.deliveryMode = .highQualityFormat
        options.resizeMode = .exact
        options.isNetworkAccessAllowed = false
        return try await finalImage(
            for: asset, targetSize: CGSize(width: 512, height: 512), contentMode: .aspectFit,
            options: options)
    }

    /// Month-wide preheat at the hash-source size, kept for the current grid until it adopts
    /// `updatePreheatWindow`.
    package func startCaching(_ assets: [PHAsset]) {
        manager.startCachingImages(
            for: assets, targetSize: Self.hashTargetSize, contentMode: .aspectFit, options: nil)
    }

    package func stopCaching(_ assets: [PHAsset]) {
        manager.stopCachingImages(
            for: assets, targetSize: Self.hashTargetSize, contentMode: .aspectFit, options: nil)
    }

    // MARK: - Request plumbing

    nonisolated private static func decode(_ image: PhotoKitImage?) -> CGImage? {
        #if os(macOS)
            image?.cgImage(forProposedRect: nil, context: nil, hints: nil)
        #else
            image?.cgImage
        #endif
    }

    /// One final-quality frame; degraded frames are ignored.
    private func finalImage(
        for asset: PHAsset, targetSize: CGSize, contentMode: PHImageContentMode,
        options: PHImageRequestOptions
    ) async throws -> CGImage {
        let request = PhotoRequest<CGImage>()
        return try await withTaskCancellationHandler {
            try Task.checkCancellation()
            return try await withCheckedThrowingContinuation { continuation in
                request.install(continuation)
                let id = manager.requestImage(
                    for: asset, targetSize: targetSize, contentMode: contentMode, options: options
                ) { image, info in
                    if (info?[PHImageCancelledKey] as? Bool) == true {
                        request.finish(.failure(CancellationError()))
                    } else if let error = info?[PHImageErrorKey] as? Error {
                        request.finish(.failure(PhotoLibraryFailure.normalizing(error)))
                    } else if (info?[PHImageResultIsDegradedKey] as? Bool) != true {
                        if let decoded = Self.decode(image) {
                            request.finish(.success(decoded))
                        } else {
                            request.finish(.failure(PhotoLibraryFailure.cloudUnavailable))
                        }
                    }
                }
                request.started(id, manager: manager)
            }
        } onCancel: { [manager] in
            request.cancel(manager: manager)
        }
    }

    /// Every frame PhotoKit delivers, degraded first; finishes after the final frame.
    private func progressiveImage(
        for asset: PHAsset, targetSize: CGSize, contentMode: PHImageContentMode,
        options: PHImageRequestOptions
    ) -> AsyncThrowingStream<CGImage, Error> {
        AsyncThrowingStream { continuation in
            let id = manager.requestImage(
                for: asset, targetSize: targetSize, contentMode: contentMode, options: options
            ) { image, info in
                if (info?[PHImageCancelledKey] as? Bool) == true {
                    continuation.finish(throwing: CancellationError())
                    return
                }
                if let error = info?[PHImageErrorKey] as? Error {
                    continuation.finish(throwing: PhotoLibraryFailure.normalizing(error))
                    return
                }
                let isDegraded = (info?[PHImageResultIsDegradedKey] as? Bool) == true
                guard let decoded = Self.decode(image) else {
                    if !isDegraded { continuation.finish(throwing: PhotoLibraryFailure.cloudUnavailable) }
                    return
                }
                continuation.yield(decoded)
                if !isDegraded { continuation.finish() }
            }
            continuation.onTermination = { [manager] _ in manager.cancelImageRequest(id) }
        }
    }

    package func file(
        for asset: PHAsset, network: Bool = true,
        progress: (@Sendable (Double) -> Void)? = nil
    ) async throws -> PhotoFile {
        let asset =
            PHAsset.fetchAssets(withLocalIdentifiers: [asset.localIdentifier], options: nil)
            .firstObject ?? asset
        let options = PHImageRequestOptions()
        options.version = Self.exportVersion(
            resourceTypes: PHAssetResource.assetResources(for: asset).map(\.type))
        options.deliveryMode = .highQualityFormat
        options.isNetworkAccessAllowed = network
        options.progressHandler = { value, _, _, _ in progress?(value) }
        let request = PhotoRequest<PhotoFile>()
        return try await withTaskCancellationHandler {
            try Task.checkCancellation()
            return try await withCheckedThrowingContinuation { continuation in
                request.install(continuation)
                let id = manager.requestImageDataAndOrientation(for: asset, options: options) {
                    data, typeIdentifier, _, info in
                    if (info?[PHImageCancelledKey] as? Bool) == true {
                        request.finish(.failure(CancellationError()))
                        return
                    }
                    if let error = info?[PHImageErrorKey] as? Error {
                        request.finish(.failure(PhotoLibraryFailure.normalizing(error)))
                        return
                    }
                    guard let data, let typeIdentifier, let type = UTType(typeIdentifier),
                        let contentType = type.preferredMIMEType
                    else {
                        request.finish(.failure(PhotoLibraryFailure.cloudUnavailable))
                        return
                    }
                    do {
                        let ext = type.preferredFilenameExtension ?? "image"
                        let original = PHAssetResource.assetResources(for: asset).first?.filename
                        let stem = original.map {
                            URL(fileURLWithPath: $0).deletingPathExtension().lastPathComponent
                        }
                        request.finish(
                            .success(
                                try PhotoFile.materialize(
                                    data: data, filename: "\(stem ?? "photo").\(ext)",
                                    contentType: contentType,
                                    capturedAt: asset.creationDate)))
                    } catch { request.finish(.failure(error)) }
                }
                request.started(id, manager: manager)
            }
        } onCancel: { [manager] in
            request.cancel(manager: manager)
        }
    }

    nonisolated private static func exportVersion(
        resourceTypes: [PHAssetResourceType]
    ) -> PHImageRequestOptionsVersion {
        // `.current` can render an unedited PNG as JPEG, losing original bytes and alpha.
        // Adjusted assets must still export the user's rendered edit rather than its source.
        resourceTypes.contains(.adjustmentData) || resourceTypes.contains(.fullSizePhoto)
            ? .current : .original
    }
}

nonisolated enum PhotoLibraryFailure: LocalizedError {
    case cloudUnavailable
    /// The asset is no longer in the library index (deleted, or not loaded yet).
    case assetUnavailable

    static func normalizing(_ error: any Error) -> any Error {
        isNetworkAccessRequired(error) ? Self.cloudUnavailable : error
    }

    static func isCloudUnavailable(_ error: any Error) -> Bool {
        guard let failure = error as? Self else { return false }
        if case .cloudUnavailable = failure { return true }
        return false
    }

    private static func isNetworkAccessRequired(_ error: any Error, depth: Int = 0) -> Bool {
        guard depth < 8 else { return false }
        let nsError = error as NSError
        // PHPhotosErrorNetworkAccessRequired is stable API value 3164 on every supported OS.
        if nsError.domain == PHPhotosErrorDomain, nsError.code == 3164 { return true }
        guard let underlying = nsError.userInfo[NSUnderlyingErrorKey] as? NSError else {
            return false
        }
        return isNetworkAccessRequired(underlying, depth: depth + 1)
    }

    var errorDescription: String? {
        switch self {
        case .cloudUnavailable:
            "This photo needs to download from iCloud. Select it to download, or try again when connected."
        case .assetUnavailable:
            "This photo is no longer in your library."
        }
    }
}
