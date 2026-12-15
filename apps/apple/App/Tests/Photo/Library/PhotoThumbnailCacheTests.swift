import CoreGraphics
import Foundation
import Testing

@testable import Cubby
@testable import CubbyPhotoServices

/// Grid thumbnail cache keys (`PhotoThumbnailCache.swift`): an edit, a display-scale change or a
/// column-density change must miss the cache instead of serving a stale or blurry frame.
@Suite("PhotoThumbnailCache")
struct PhotoThumbnailCacheTests {
    private func image(side: Int) throws -> CGImage {
        let context = try #require(
            CGContext(
                data: nil, width: side, height: side, bitsPerComponent: 8, bytesPerRow: 0,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        return try #require(context.makeImage())
    }

    @Test func keyIncludesRevisionAndPixelBucket() {
        let base = PhotoThumbnailKey(localIdentifier: "photo-1", modificationStamp: 100, pixelSize: 390)
        #expect(base == PhotoThumbnailKey(localIdentifier: "photo-1", modificationStamp: 100, pixelSize: 390))
        // Layout jitter inside one bucket shares the entry.
        #expect(base == PhotoThumbnailKey(localIdentifier: "photo-1", modificationStamp: 100, pixelSize: 400))
        // An edit, or a density/scale change, is a different key.
        #expect(base != PhotoThumbnailKey(localIdentifier: "photo-1", modificationStamp: 101, pixelSize: 390))
        #expect(base != PhotoThumbnailKey(localIdentifier: "photo-1", modificationStamp: 100, pixelSize: 230))
        #expect(base != PhotoThumbnailKey(localIdentifier: "photo-2", modificationStamp: 100, pixelSize: 390))
    }

    @Test func bucketsRoundUpSoTilesAreNeverUpscaled() {
        #expect(PhotoThumbnailKey.bucket(for: 390) == 416)
        #expect(PhotoThumbnailKey.bucket(for: 230) == 256)
        #expect(PhotoThumbnailKey.bucket(for: 256) == 256)
        #expect(PhotoThumbnailKey.bucket(for: 0) == 32)
        // A 130pt tile (3 columns on a 390pt phone) at 3x.
        #expect(PhotoThumbnailKey.pixelSize(points: 130, scale: 3) == 390)
    }

    @Test func editedOrResizedTileMissesAndOriginalStillHits() throws {
        let cache = PhotoThumbnailCache()
        let key = PhotoThumbnailKey(localIdentifier: "photo-1", modificationStamp: 100, pixelSize: 390)
        cache.insert(try image(side: 8), for: key)
        #expect(cache.image(for: key) != nil)
        #expect(
            cache.image(
                for: PhotoThumbnailKey(localIdentifier: "photo-1", modificationStamp: 200, pixelSize: 390))
                == nil)
        #expect(
            cache.image(
                for: PhotoThumbnailKey(localIdentifier: "photo-1", modificationStamp: 100, pixelSize: 230))
                == nil)
        cache.removeAll()
        #expect(cache.image(for: key) == nil)
    }

    @Test func defaultBudgetIsSixtyFourMegabytes() {
        #expect(PhotoThumbnailCache().costLimit == 64 * 1024 * 1024)
    }

    @Test func modificationStampTracksTheEditDate() {
        let edited = Date(timeIntervalSinceReferenceDate: 1_000)
        let item = PhotoGridAssetItem(id: "photo-1", modificationDate: edited, creationDate: nil)
        #expect(item.modificationStamp == 1_000)
        #expect(
            PhotoGridAssetItem(id: "photo-1", modificationDate: nil, creationDate: nil).modificationStamp == 0
        )
    }

    @Test func preheatWindowOnlyStartsAndStopsTheDifference() {
        let diff = PhotoLibraryIO.preheatDiff(previous: ["a", "b", "c"], wanted: ["b", "c", "d"])
        #expect(diff.start == ["d"])
        #expect(diff.stop == ["a"])
        let unchanged = PhotoLibraryIO.preheatDiff(previous: ["a"], wanted: ["a"])
        #expect(unchanged.start.isEmpty && unchanged.stop.isEmpty)
    }
}
