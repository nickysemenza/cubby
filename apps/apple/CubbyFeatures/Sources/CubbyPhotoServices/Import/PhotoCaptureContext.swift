import CubbyKit
import Foundation

/// Where and why a photo was taken, as the camera knew it: an optional Location and what the
/// member was capturing. Neutral by design — no design-system types — so the camera UI, the
/// review manifest and bulk runs can all hand it along without breaking package layering. The
/// manifest uses it only to bias suggestions; it never assigns a destination on its own.
package struct PhotoCaptureContext: Sendable, Hashable {
    package enum Hint: String, Sendable, Hashable, CaseIterable {
        case receipt
        case pantry
        case wardrobe
        case label

        /// Entity types this hint makes more likely.
        package var favoredTypes: Set<EntityKey> {
            switch self {
            case .receipt: [.purchase, .expense, .financialTransaction]
            case .pantry: [.product, .ingredient, .inventory]
            case .wardrobe: [.product, .inventory]
            case .label: [.product, .ingredient]
            }
        }
    }

    package var locationID: String?
    package var captureHint: Hint?

    package init(locationID: String? = nil, captureHint: Hint? = nil) {
        self.locationID = locationID
        self.captureHint = captureHint
    }

    package var isEmpty: Bool { locationID == nil && captureHint == nil }

    /// A small batch-family bias in `0...1` for `row` of type `entity`: the hinted types, and rows
    /// stored at or describing the capture Location.
    package func bias(for entity: EntityKey, row: EntityRow) -> Double {
        var bias = 0.0
        if let captureHint, captureHint.favoredTypes.contains(entity) { bias = max(bias, 0.2) }
        if let locationID {
            let referenced =
                row.id == locationID || row.raw["locationId"]?.stringValue == locationID
                || row.raw["location"]?["id"]?.stringValue == locationID
            if referenced { bias = max(bias, 0.35) }
        }
        return bias
    }
}
