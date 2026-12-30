import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitPhoto
@testable import CubbyKitWorkflows

@Suite("Reconcile wire shapes")
struct ReconcileBodyTests {
    @Test func rowsCarryBarcodesAndTheCanonicalCover() throws {
        let rows = try Fixtures.decode(
            [InventoryDetail].self, from: "inventory-by-location.json"
        )
        .map(RecountRow.init)
        try #require(rows.count == 2)
        let first = rows[0]
        #expect(first.id == InventoryEntryCode("INV-2345"))
        #expect(first.amount == Amount(value: 3, unit: "each"))
        #expect(first.product.barcodes == ["00012345678905", "04006381333931"])
        // Identity comes from the server-selected canonical cover, independently of the raw gallery.
        #expect(first.product.coverImageURL?.absoluteString == "https://images.example/brand-logo.jpg")
        #expect(first.locationID == LocationCode("LOC-5678"))
        #expect(rows[1].product.barcodes.isEmpty)
        #expect(rows[1].product.coverImageURL == nil)
    }

    @Test func missingAmountCannotBecomeARecountQuantity() throws {
        let rows = try Fixtures.decode([JSONValue].self, from: "inventory-by-location.json")
        var row = try #require(rows.first?.objectValue)
        var fields = try #require(row["fields"]?.objectValue)
        var amount = try #require(fields["amount"]?.objectValue)
        amount["result"] = ["kind": "missing"]
        fields["amount"] = .object(amount)
        row["fields"] = .object(fields)
        let detail = try JSONValue.object(row).decoded(InventoryDetail.self)
        #expect(throws: DecodingError.self) {
            try RecountRow(detail)
        }
    }

    @Test func bodyEncodesEachArmAndPreservesCompleteSnapshotToken() throws {
        let body = ReconcileSessionPayload(
            locationId: LocationCode("LOC-5678"),
            expectedInventoryEntryIds: [InventoryEntryCode("INV-2345"), InventoryEntryCode("INV-3456")],
            snapshotUpdatedAt: .absent,
            snapshotToken: "complete-server-snapshot",
            resolutions: [
                RecountResolution.verify.resolution(for: InventoryEntryCode("INV-2345")),
                RecountResolution.adjust(Amount(value: 2, unit: "each")).resolution(
                    for: InventoryEntryCode("INV-3456")),
                RecountResolution.remove.resolution(for: InventoryEntryCode("INV-4567")),
                RecountResolution.relocate(LocationCode("LOC-9ABC"), name: "Unknown")
                    .resolution(for: InventoryEntryCode("INV-5678")),
            ]
        )
        let json = try JSONDecoder().decode(JSONValue.self, from: JSONEncoder.cubby().encode(body))
        #expect(json["locationId"] == "LOC-5678")
        #expect(json["expectedInventoryEntryIds"]?.arrayValue?.count == 2)
        #expect(json["snapshotToken"] == "complete-server-snapshot")
        // An absent snapshot stays omitted; explicit null remains a separate wire state.
        #expect(json.objectValue?.keys.contains("snapshotUpdatedAt") == false)
        let resolutions = try #require(json["resolutions"]?.arrayValue)
        try #require(resolutions.count == 4)
        #expect(resolutions.map { $0["kind"] } == ["verify", "adjust", "remove", "relocate"])
        #expect(resolutions[0].objectValue?.keys.sorted() == ["inventoryEntryId", "kind"])
        #expect(resolutions[1]["amount"]?["value"] == 2)
        #expect(resolutions[1]["amount"]?["unit"] == "each")
        #expect(resolutions[1].objectValue?.keys.contains("targetLocationId") == false)
        #expect(resolutions[3]["targetLocationId"] == "LOC-9ABC")
        #expect(resolutions[3].objectValue?.keys.contains("amount") == false)

        // The snapshot goes back with the millisecond the server sent, whatever fraction the
        // source string carried: the reconcile guard compares to the millisecond.
        for (raw, expected) in [
            ("2026-03-03T10:00:00.000Z", "2026-03-03T10:00:00.000Z"),
            ("2026-03-03T10:00:00.5Z", "2026-03-03T10:00:00.500Z"),
            ("2026-03-03T10:00:00Z", "2026-03-03T10:00:00.000Z"),
        ] {
            let stamped = ReconcileSessionPayload(
                locationId: LocationCode("LOC-5678"), expectedInventoryEntryIds: [],
                snapshotUpdatedAt: .value(try LenientISO8601DateTranscoder().decode(raw)), resolutions: []
            )
            let stampedJSON = try JSONDecoder().decode(
                JSONValue.self, from: JSONEncoder.cubby().encode(stamped))
            #expect(stampedJSON["snapshotUpdatedAt"] == .string(expected))
        }
    }

    @Test func staleConflictIsRecognised() throws {
        let error = CubbyAPIError.decode(
            status: 409, operationID: "inventory.reconcileSession",
            body: try Fixtures.data(named: "reconcile-stale.json"))
        #expect(error.isStaleInventory)
        #expect(error.reason == "INVENTORY_STALE")
        #expect(error.detail?.code == "CONFLICT")
        let other = CubbyAPIError(status: 409, operationID: "x", detail: nil)
        #expect(!other.isStaleInventory)
    }
}
