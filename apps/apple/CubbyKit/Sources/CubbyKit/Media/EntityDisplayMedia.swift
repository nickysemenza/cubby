import CubbyAPI
import CubbyAPISupport
import Foundation

/// Typed projection of a record's server-resolved `displayCover` and `displayImages`
/// wire fields (`packages/schemas/src/display-images.ts`).
public struct EntityDisplayMedia: Hashable, Sendable {
    public let coverMode: EntityImageCoverMode
    public let cover: DisplayImageSummary?
    public let gallery: [DisplayImageSummary]
    public let hasExplicitCover: Bool

    private struct ResolvedExplicitCover {
        let mode: EntityImageCoverMode
        let image: DisplayImageSummary?
        let rawImage: JSONValue?
    }

    public init(from raw: JSONValue) {
        let decodedImages: [DisplayImageSummary] =
            raw.recordValue("displayImages").flatMap { value -> [DisplayImageSummary]? in
                guard value != .null else { return nil }
                if let list = try? value.decoded([DisplayImageSummary].self) {
                    return list
                }
                return value.arrayValue?.compactMap { try? $0.decoded(DisplayImageSummary.self) }
            } ?? []

        self.gallery = decodedImages
        if let explicit = Self.decodeExplicitCover(from: raw) {
            self.hasExplicitCover = true
            self.coverMode = explicit.mode
            self.cover = explicit.image
        } else {
            self.hasExplicitCover = false
            self.coverMode = .auto
            self.cover = decodedImages.first
        }
    }

    /// Fast-path preferred cover URL for list rows and tree nodes without decoding the full gallery.
    /// Respects explicit `displayCover` (`coverMode == .none` or `image: null`) and preserves the
    /// raw dictionary fallback (`representations.preferred ?? url`) for partial JSON fixtures.
    static func coverURL(from raw: JSONValue) -> URL? {
        if let explicit = decodeExplicitCover(from: raw) {
            if let image = explicit.image { return image.preferredURL }
            guard explicit.mode != .none, let rawImage = explicit.rawImage else { return nil }
            return rawPreferredURL(of: rawImage)
        }
        guard let first = raw.recordValue("displayImages")?.arrayValue?.first else { return nil }
        if let summary = try? first.decoded(DisplayImageSummary.self) {
            return summary.preferredURL
        }
        return rawPreferredURL(of: first)
    }

    private static func decodeExplicitCover(from raw: JSONValue) -> ResolvedExplicitCover? {
        guard let rawCover = raw.recordValue("displayCover"), rawCover != .null else { return nil }
        if let decoded = try? rawCover.decoded(DisplayCoverField.self) {
            let mode = decoded.coverMode ?? (decoded.image?.pinned == true ? .pinned : .auto)
            return ResolvedExplicitCover(
                mode: mode,
                image: mode == .none ? nil : decoded.image,
                rawImage: nil)
        }
        let mode =
            rawCover["coverMode"]?.stringValue.map(EntityImageCoverMode.init(rawValue:)) ?? .auto
        if mode == .none || rawCover["image"] == .null {
            return ResolvedExplicitCover(mode: mode, image: nil, rawImage: nil)
        }
        let rawImage = rawCover["image"]
        return ResolvedExplicitCover(
            mode: mode,
            image: rawImage.flatMap { try? $0.decoded(DisplayImageSummary.self) },
            rawImage: rawImage)
    }

    private static func rawPreferredURL(of rawImage: JSONValue) -> URL? {
        let value =
            rawImage["representations"]?["preferred"]?.stringValue
            ?? rawImage["url"]?.stringValue
        return value.flatMap(URL.init(string:))
    }

    /// True when the record explicitly disabled its cover (`coverMode == .none`).
    public var isCoverDisabled: Bool { coverMode == .none }

    /// The resolved cover image for hero and list surfaces. Never revives a gallery photo
    /// when `displayCover` explicitly disabled the cover or returned `image: null`.
    public var heroImage: DisplayImageSummary? { cover }

    public func isCover(_ item: DisplayImageSummary) -> Bool {
        guard let cover = heroImage else { return false }
        return cover.id == item.id
    }
}

extension EntityRow {
    /// Typed `displayCover` + `displayImages` projection decoded from `raw`.
    public var displayMedia: EntityDisplayMedia {
        EntityDisplayMedia(from: raw)
    }

    /// Photos taken of this record. Borrowed catalog, context and brand images (a recipe's cover
    /// standing in for its meal) are left out: they show nothing anyone photographed.
    public var photographs: [DisplayImageSummary] {
        displayMedia.gallery.filter { image in
            switch image.sourceClass {
            case .own, .subjectEvidence: true
            case .catalogReference, .context, .brandMark, .unrecognized: false
            case nil: image.isOwn(forSubjectID: id)
            }
        }
    }
}

extension DisplayImageSummary {
    /// Decoded owner reference from `ownerRef` (`entityKind` / `entityId`).
    public var owner: EntityRef? {
        if case .value(let ref) = ownerRef { return ref }
        return nil
    }

    public var resolvedOwnerLabel: String? {
        if case .value(let label) = ownerLabel { return label }
        return nil
    }

    public var resolvedObservedAt: String? {
        if case .value(let date) = observedAt { return date }
        return nil
    }

    public var resolvedCaptureDeviceLabel: String? {
        if case .value(let label) = captureDeviceLabel { return label }
        return nil
    }

    public var originalURL: URL? {
        URL(string: representations?.original ?? url)
    }

    public var transparentURL: URL? {
        representations?.transparent.flatMap(URL.init(string:))
    }

    public var preferredURL: URL? {
        URL(string: representations?.preferred ?? url)
    }

    /// Server publishes `preferredKind == .original` alongside a non-nil `transparent` URL
    /// when `Image.useOriginal` is enabled on the image record.
    public var prefersOriginalOverCutout: Bool {
        representations?.transparent != nil && representations?.preferredKind == .original
    }

    public func isOwn(forSubjectID subjectID: String) -> Bool {
        if let sourceClass {
            return sourceClass == .own
        }
        guard let ownerID = owner?.entityId else { return true }
        return ownerID == subjectID
    }

    public func resolvedURL(surface: DisplayMediaSurface, entityKind: EntityKey?) -> URL? {
        DisplayMediaRepresentation.url(
            original: originalURL,
            preferred: preferredURL,
            surface: surface,
            entityKind: entityKind,
            useOriginal: prefersOriginalOverCutout
        )
    }
}
