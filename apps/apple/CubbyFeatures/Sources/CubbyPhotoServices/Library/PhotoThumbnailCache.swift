import CoreGraphics
import Foundation

/// The value a grid tile renders from, built off the main actor beside month grouping so SwiftUI
/// view diffing never faults `PHAsset.creationDate`/`modificationDate` in from PhotoKit's store.
/// `modificationStamp` is `modificationDate?.timeIntervalSinceReferenceDate ?? 0`: an edit
/// changes it, which changes the tile's thumbnail cache key.
nonisolated package struct PhotoGridAssetItem: Identifiable, Hashable, Sendable, PhotoMonthAsset {
    package let id: String
    package let modificationStamp: TimeInterval
    package let creationDate: Date?

    package init(id: String, modificationStamp: TimeInterval, creationDate: Date?) {
        self.id = id
        self.modificationStamp = modificationStamp
        self.creationDate = creationDate
    }

    package init(id: String, modificationDate: Date?, creationDate: Date?) {
        self.init(
            id: id, modificationStamp: Self.stamp(for: modificationDate), creationDate: creationDate)
    }

    package var localIdentifier: String { id }

    package static func stamp(for modificationDate: Date?) -> TimeInterval {
        modificationDate?.timeIntervalSinceReferenceDate ?? 0
    }
}

/// Identifies one decoded grid thumbnail. Keyed on the asset's revision and a pixel bucket as
/// well as its identifier, so an edited photo, a display-scale change, or a column-density
/// change misses the cache instead of showing a stale or blurry frame.
nonisolated package struct PhotoThumbnailKey: Hashable, Sendable {
    package let localIdentifier: String
    package let modificationStamp: TimeInterval
    package let pixelBucket: Int

    package init(localIdentifier: String, modificationStamp: TimeInterval, pixelSize: Int) {
        self.localIdentifier = localIdentifier
        self.modificationStamp = modificationStamp
        self.pixelBucket = Self.bucket(for: pixelSize)
    }

    /// Bucket width in pixels. Small layout jitter (a split-view resize by a few points) stays in
    /// one bucket; a column-count or display-scale change crosses into another.
    package static let bucketStep = 32

    /// Rounds up so the delivered image is never smaller than the tile it fills.
    package static func bucket(for pixelSize: Int) -> Int {
        let size = max(1, pixelSize)
        return ((size + bucketStep - 1) / bucketStep) * bucketStep
    }

    /// The square request size for a tile `points` wide on a `scale`x display, before bucketing.
    package static func pixelSize(points: Double, scale: Double) -> Int {
        max(1, Int((points * scale).rounded(.up)))
    }

    var cacheKey: NSString {
        "\(localIdentifier)|\(modificationStamp.bitPattern)|\(pixelBucket)" as NSString
    }
}

/// A bounded in-memory cache of decoded grid thumbnails. Reads are synchronous so a SwiftUI cell
/// can show a cached frame in its initializer instead of flashing an empty tile. Stale revisions
/// are never removed explicitly: their keys simply stop being asked for and age out under the
/// cost limit.
package final class PhotoThumbnailCache {
    /// Large enough for several screens of 3x tiles on iPhone (a 390px tile is ~600KB decoded).
    package static let defaultCostLimit = 64 * 1024 * 1024

    private let storage = NSCache<NSString, PhotoThumbnailBox>()

    package init(costLimit: Int = PhotoThumbnailCache.defaultCostLimit) {
        storage.totalCostLimit = costLimit
    }

    package var costLimit: Int { storage.totalCostLimit }

    package func image(for key: PhotoThumbnailKey) -> CGImage? {
        storage.object(forKey: key.cacheKey)?.image
    }

    package func insert(_ image: CGImage, for key: PhotoThumbnailKey) {
        storage.setObject(
            PhotoThumbnailBox(image), forKey: key.cacheKey, cost: image.bytesPerRow * image.height)
    }

    package func removeAll() { storage.removeAllObjects() }
}

private final class PhotoThumbnailBox {
    let image: CGImage
    init(_ image: CGImage) { self.image = image }
}
