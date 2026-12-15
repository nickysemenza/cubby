import Foundation
import Photos

/// What a Photos grid draws from. The library index behind it is always the whole library; a
/// non-`.allPhotos` source is a membership filter over that index, never a separate fetch that
/// could be mistaken for the whole library.
nonisolated package enum PhotoLibrarySource: Hashable, Identifiable, Sendable {
    case allPhotos
    case favorites
    case screenshots
    case album(id: String, title: String)

    package var id: String {
        switch self {
        case .allPhotos: "all"
        case .favorites: "favorites"
        case .screenshots: "screenshots"
        case .album(let id, _): "album:\(id)"
        }
    }

    package var title: String {
        switch self {
        case .allPhotos: "All Photos"
        case .favorites: "Favorites"
        case .screenshots: "Screenshots"
        case .album(_, let title): title
        }
    }

    /// Only an unfiltered whole-library fetch may prune analysis rows for photos it did not see:
    /// pruning against an album would delete every other photo's saved hashes and matches.
    package var allowsPruneMissing: Bool { self == .allPhotos }
}

/// A non-empty user album or smart album the picker can switch to.
nonisolated package struct PhotoAlbumSummary: Identifiable, Hashable, Sendable {
    package enum Kind: Sendable, Hashable {
        case user
        case smart
    }

    package let id: String
    package let title: String
    /// Image count at load time.
    package let count: Int
    package let kind: Kind

    package init(id: String, title: String, count: Int, kind: Kind) {
        self.id = id
        self.title = title
        self.count = count
        self.kind = kind
    }

    package var source: PhotoLibrarySource { .album(id: id, title: title) }
}

/// PhotoKit reads for sources, run off the main actor.
nonisolated enum PhotoLibrarySourceResolver {
    /// Smart albums that duplicate a dedicated source or should never be browsed from here.
    private static let excludedSmartSubtypes: Set<PHAssetCollectionSubtype> = [
        .smartAlbumUserLibrary, .smartAlbumFavorites, .smartAlbumScreenshots, .smartAlbumAllHidden,
    ]

    private static func imagePredicate() -> NSPredicate {
        NSPredicate(format: "mediaType == %d", PHAssetMediaType.image.rawValue)
    }

    /// Images only, optionally narrowed by `extra`.
    private static func imageOptions(_ extra: NSPredicate? = nil) -> PHFetchOptions {
        let options = PHFetchOptions()
        options.predicate =
            extra.map { NSCompoundPredicate(andPredicateWithSubpredicates: [imagePredicate(), $0]) }
            ?? imagePredicate()
        return options
    }

    /// User albums, then smart albums, each by title; empty ones are left out.
    @concurrent
    static func albums() async -> [PhotoAlbumSummary] {
        func summaries(_ type: PHAssetCollectionType, kind: PhotoAlbumSummary.Kind) -> [PhotoAlbumSummary] {
            var found: [PhotoAlbumSummary] = []
            let collections = PHAssetCollection.fetchAssetCollections(with: type, subtype: .any, options: nil)
            collections.enumerateObjects { collection, _, stop in
                guard !Task.isCancelled else { stop.pointee = true; return }
                guard !excludedSmartSubtypes.contains(collection.assetCollectionSubtype) else { return }
                let count = PHAsset.fetchAssets(in: collection, options: imageOptions()).count
                guard count > 0 else { return }
                found.append(
                    PhotoAlbumSummary(
                        id: collection.localIdentifier, title: collection.localizedTitle ?? "Untitled album",
                        count: count, kind: kind))
            }
            return found.sorted { $0.title.localizedStandardCompare($1.title) == .orderedAscending }
        }
        return summaries(.album, kind: .user) + summaries(.smartAlbum, kind: .smart)
    }

    /// The image ids in `source`, or `nil` for `.allPhotos` (no filter).
    @concurrent
    static func memberIDs(for source: PhotoLibrarySource) async -> Set<String>? {
        let fetched: PHFetchResult<PHAsset>
        switch source {
        case .allPhotos:
            return nil
        case .favorites:
            fetched = PHAsset.fetchAssets(with: imageOptions(NSPredicate(format: "favorite == YES")))
        case .screenshots:
            let screenshot = NSPredicate(
                format: "(mediaSubtypes & %d) != 0", PHAssetMediaSubtype.photoScreenshot.rawValue)
            fetched = PHAsset.fetchAssets(with: imageOptions(screenshot))
        case .album(let id, _):
            guard
                let collection = PHAssetCollection.fetchAssetCollections(
                    withLocalIdentifiers: [id], options: nil
                ).firstObject
            else { return [] }
            fetched = PHAsset.fetchAssets(in: collection, options: imageOptions())
        }
        var ids = Set<String>(minimumCapacity: fetched.count)
        fetched.enumerateObjects { asset, _, stop in
            guard !Task.isCancelled else { stop.pointee = true; return }
            ids.insert(asset.localIdentifier)
        }
        return ids
    }
}
