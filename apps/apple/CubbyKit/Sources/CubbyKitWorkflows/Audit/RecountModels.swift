import CubbyAPI
import CubbyKitCore
import Foundation

/// One expected inventory row in a bin, from `inventory.locationSnapshot`, with the product
/// reduced to what the walk matches and shows.
public struct RecountRow: Sendable, Hashable, Identifiable {
    public struct Product: Sendable, Hashable {
        public let id: ProductCode
        public let name: String
        public let brandName: String?
        public let primaryGtin: String?
        /// Every GTIN-14 the product answers to: `primaryGtin` plus `gtin_14` external ids.
        public let barcodes: Set<String>
        public let coverImageURL: URL?

        public init(
            id: ProductCode,
            name: String,
            brandName: String? = nil,
            primaryGtin: String? = nil,
            barcodes: Set<String> = [],
            coverImageURL: URL? = nil
        ) {
            self.id = id
            self.name = name
            self.brandName = brandName
            self.primaryGtin = primaryGtin
            self.barcodes = barcodes.union(primaryGtin.map { [$0] } ?? [])
            self.coverImageURL = coverImageURL
        }
    }

    public let id: InventoryEntryCode
    public let amount: Amount
    /// The server's row timestamp, retained for display and diagnostics. Reconcile concurrency is
    /// guarded by `RecountSnapshot.token`, which also covers membership and ownership changes.
    public let updatedAt: Date
    public let placement: String
    public let product: Product
    public let locationID: LocationCode
    public let locationName: String

    public init(
        id: InventoryEntryCode,
        amount: Amount,
        updatedAt: Date,
        placement: String = "stock",
        product: Product,
        locationID: LocationCode,
        locationName: String
    ) {
        self.id = id
        self.amount = amount
        self.updatedAt = updatedAt
        self.placement = placement
        self.product = product
        self.locationID = locationID
        self.locationName = locationName
    }

    public init(_ out: InventoryDetail) throws {
        guard let value = FieldEnvelope(out.fields.amount)?.result.value else {
            throw Self.missingAmount()
        }
        let amount = try value.decoded(Amount.self)
        var barcodes: Set<String> = []
        for external in out.product.externalIds where external.kind == .gtin14 {
            barcodes.insert(external.externalId)
        }
        // Only the envelopes the walk reads, so path reads resolve without re-encoding the product.
        let product: JSONValue = [
            "fields": [
                "brandName": out.product.fields.brandName,
                "primaryGtin": out.product.fields.primaryGtin,
                "displayImages": out.product.fields.displayImages,
            ]
        ]
        self.init(
            id: out.id,
            amount: amount,
            updatedAt: out.updatedAt,
            placement: out.placement.rawValue,
            product: Product(
                id: out.product.id,
                name: out.product.name,
                brandName: product.pathText("brandName"),
                primaryGtin: product.pathText("primaryGtin"),
                barcodes: barcodes,
                coverImageURL: product.displayCoverURL
            ),
            locationID: out.location.id,
            locationName: out.location.name
        )
    }

    private static func missingAmount() -> DecodingError {
        .valueNotFound(
            Amount.self,
            .init(codingPath: [], debugDescription: "Inventory recount requires an available amount result"))
    }

}

/// One atomic server view of a bin. The opaque token covers row membership and ownership state,
/// including facts that are not represented by the visible recount rows.
public struct RecountSnapshot: Sendable, Hashable {
    public let rows: [RecountRow]
    public let token: String
    /// Stock these products also hold at other locations. Empty from a server that omits it.
    public let elsewhere: [ProductCode: [ScanStrayOut]]

    public init(
        rows: [RecountRow], token: String, elsewhere: [ProductCode: [ScanStrayOut]] = [:]
    ) {
        self.rows = rows
        self.token = token
        self.elsewhere = elsewhere
    }
}

/// One staged, uncommitted decision about an expected row. Nothing is written until the bin
/// commits the whole resolved set at once.
public enum RecountResolution: Sendable, Hashable {
    case verify
    case adjust(Amount)
    case remove
    case relocate(LocationCode, name: String)

    /// The wire arm for `inventory.reconcileSession`; each carries only its own keys, since an
    /// unexpected key fails validation.
    public func resolution(for id: InventoryEntryCode) -> InventorySessionResolution {
        switch self {
        case .verify: .verify(.init(inventoryEntryId: id))
        case .adjust(let amount):
            .adjust(
                .init(
                    inventoryEntryId: id,
                    amount: .init(value: amount.value, unit: amount.unit, upperValue: amount.upperValue)))
        case .remove: .remove(.init(inventoryEntryId: id))
        case .relocate(let target, _):
            .relocate(.init(inventoryEntryId: id, targetLocationId: target))
        }
    }
}

public struct RecountSummary: Sendable, Hashable, Codable {
    public var verified = 0
    public var adjusted = 0
    public var removed = 0
    public var relocated = 0
    /// Unexpected products scanned in a bin that the server created rows for.
    public var added = 0
    /// Bins adopted into the bin being counted.
    public var adopted = 0
    public var binsDone = 0
    public var binsSkipped = 0

    public init() {}

    public var changed: Int { adjusted + removed + relocated }

    mutating func tally(_ resolutions: [RecountResolution]) {
        for resolution in resolutions {
            switch resolution {
            case .verify: verified += 1
            case .adjust: adjusted += 1
            case .remove: removed += 1
            case .relocate: relocated += 1
            }
        }
    }
}
