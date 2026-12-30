import Foundation

/// Surface where a display image is rendered. Determines whether transparent
/// subject-lift cutouts may be used instead of the original frame.
public enum DisplayMediaSurface: Sendable, Hashable {
    case avatar
    case strip
    case gallery
    case hero
    case viewer
    case evidence
}

/// Shared surface-aware representation and fit policy matching Web's
/// `selectImageRepresentationUrl` and `shouldContainImageFit`.
public enum DisplayMediaRepresentation {
    private static let cutoutEligibleEntities: Set<EntityKey> = [
        .product,
        .ingredient,
        .device,
        .cookbook,
        .inventory,
        .vendor,
    ]

    private static let containFitEntities: Set<EntityKey> = [
        .product,
        .ingredient,
        .device,
        .cookbook,
        .inventory,
        .vendor,
        .purchase,
        .expense,
        .shopOrder,
        .shipment,
        .financialTransaction,
        .sourceTransactionRecord,
    ]

    /// Galleries, strips, viewers, evidence rows, and scene heroes always use the
    /// original photo; compact catalog avatars and vendor logos may use the
    /// vetted transparent cutout unless overridden.
    public static func url(
        original: String?,
        preferred: String?,
        surface: DisplayMediaSurface,
        entityKind: EntityKey? = nil,
        forceOriginal: Bool = false
    ) -> String? {
        selectedURL(
            original: original, preferred: preferred, surface: surface, entityKind: entityKind,
            useOriginal: forceOriginal)
    }

    public static func url(
        original: URL?,
        transparent: URL?,
        preferred: URL?,
        surface: DisplayMediaSurface,
        entityKind: EntityKey? = nil,
        useOriginal: Bool = false
    ) -> URL? {
        selectedURL(
            original: original, preferred: preferred, surface: surface, entityKind: entityKind,
            useOriginal: useOriginal)
    }

    private static func selectedURL<Value>(
        original: Value?, preferred: Value?, surface: DisplayMediaSurface, entityKind: EntityKey?,
        useOriginal: Bool
    ) -> Value? {
        if !useOriginal, surface == .avatar || surface == .hero,
            let entityKind, cutoutEligibleEntities.contains(entityKind)
        {
            return preferred ?? original
        }
        return original ?? preferred
    }

    public static func prefersContainFit(
        entityKind: EntityKey?,
        purpose: String? = nil,
        source: String? = nil
    ) -> Bool {
        if purpose == "label" || source == "screenshot" {
            return true
        }
        guard let entityKind else { return false }
        return containFitEntities.contains(entityKind)
    }
}
