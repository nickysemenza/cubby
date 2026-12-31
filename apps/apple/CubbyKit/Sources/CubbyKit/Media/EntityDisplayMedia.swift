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

    public init(from raw: JSONValue) {
        let decodedCover = raw.recordValue("displayCover").flatMap { value -> DisplayCoverField? in
            guard value != .null else { return nil }
            return try? value.decoded(DisplayCoverField.self)
        }
        let decodedImages: [DisplayImageSummary] =
            raw.recordValue("displayImages").flatMap { value -> [DisplayImageSummary]? in
                guard value != .null else { return nil }
                if let list = try? value.decoded([DisplayImageSummary].self) {
                    return list
                }
                return value.arrayValue?.compactMap { try? $0.decoded(DisplayImageSummary.self) }
            } ?? []

        self.gallery = decodedImages
        if let decodedCover {
            self.hasExplicitCover = true
            let mode = decodedCover.coverMode ?? (decodedCover.image?.pinned == true ? .pinned : .auto)
            self.coverMode = mode
            self.cover = mode == .none ? nil : decodedCover.image
        } else if let rawCover = raw.recordValue("displayCover"), rawCover != .null {
            self.hasExplicitCover = true
            let mode = rawCover["coverMode"]?.stringValue.map(EntityImageCoverMode.init(rawValue:)) ?? .auto
            self.coverMode = mode
            if mode == .none || rawCover["image"] == .null {
                self.cover = nil
            } else {
                self.cover = rawCover["image"].flatMap { try? $0.decoded(DisplayImageSummary.self) }
            }
        } else {
            self.hasExplicitCover = false
            self.coverMode = .auto
            self.cover = decodedImages.first
        }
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
