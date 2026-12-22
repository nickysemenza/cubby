import CubbyAPI
import CubbyKitCore
import Foundation

/// Products scanned at one location that are also stocked elsewhere, waiting for "move it here".
/// Keyed by product: scanning two copies of the same book must not queue the same decision twice.
/// A dismissed product stays dismissed until the owner starts another location.
struct StrayQueue: Sendable, Hashable {
    private(set) var items: [ScanSession.QueuedStray] = []
    private var dismissed: Set<ProductCode> = []

    mutating func queue(_ productID: ProductCode, name: String, rows: [ScanStrayOut]) {
        guard !rows.isEmpty, !dismissed.contains(productID),
            !items.contains(where: { $0.productID == productID })
        else { return }
        items.append(.init(productID: productID, productName: name, rows: rows))
    }

    mutating func queue(_ result: ScanAtLocationOut) {
        queue(result.product.id, name: result.product.name, rows: result.strays)
    }

    mutating func dismiss(_ productID: ProductCode) {
        dismissed.insert(productID)
        items.removeAll { $0.productID == productID }
    }

    /// Drops what a move settled. A stray queued while that move was in flight stays.
    mutating func remove(_ moved: [ScanSession.QueuedStray]) {
        items.removeAll(where: moved.contains)
    }

    /// Rows flagged `ambiguousQuantity` move one unit, because a scan proves one object is here;
    /// the rest move whole.
    static func moves(for strays: [ScanSession.QueuedStray]) -> [StrayMove] {
        strays.flatMap(\.rows).map {
            StrayMove(entryId: $0.entryId, quantity: $0.ambiguousQuantity ? 1 : nil)
        }
    }
}

extension ScanAtLocationOut {
    /// How the chip for this scan reads. An outcome this build does not know is a failure.
    var chipStatus: ScanSession.ChipStatus {
        switch outcome {
        case .added: .added
        case .confirmed: .confirmed
        case .queued: .queued
        case .unrecognized(let raw):
            .failed(
                UnsupportedNativeResponse(context: "scan outcome", raw: .string(raw)).localizedDescription)
        }
    }
}
