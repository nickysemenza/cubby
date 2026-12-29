import CubbyKit
import Testing

@testable import CubbyRecordLists

@Suite("Inventory full list handoff")
struct InventoryShelfFullListTests {
    @Test func carriesOwnerScopeAndCategoryWhenDroppingShelfOnlyFilters() throws {
        let books = try #require(EntityCatalog[.inventory].presentation.savedViews.first { $0.id == "books" })
        let query = InventoryShelfQuery(
            savedViewID: books.id, scope: .me, text: "sample", maker: "VND-SAMPLE", color: "Blue",
            type: "Shirt", tag: "To donate", category: "CAT-SAMPLE", includeNearbyColors: true)

        let request = query.fullList(savedView: books)

        #expect(request.filters["ownerLedgerPartyId"] == ["@me"])
        #expect(request.filters["categoryFilter"] == ["CAT-SAMPLE"])
        #expect(request.filters["categoryFeatureFilter"] == ["books"])
        #expect(request.filters["placementFilter"] == ["stock"])
        #expect(request.omitted == ["search", "maker", "color", "type", "stock tag"])
    }

    @Test func ownerScopeOverridesAndDefaultsFollowTheSavedView() throws {
        let myStuff = try #require(
            EntityCatalog[.inventory].presentation.savedViews.first { $0.id == "my-stuff" })
        let defaults = InventoryShelfQuery(savedViewID: myStuff.id).fullList(savedView: myStuff)
        let shared = InventoryShelfQuery(savedViewID: myStuff.id, scope: .mineAndShared).fullList(
            savedView: myStuff)
        let all = InventoryShelfQuery(savedViewID: myStuff.id, scope: .all).fullList(savedView: myStuff)

        #expect(defaults.filters["ownerLedgerPartyId"] == ["@me"])
        #expect(shared.filters["ownerLedgerPartyId"] == ["@me", "@household"])
        #expect(all.filters["ownerLedgerPartyId"] == nil)
        #expect(defaults.omitted.isEmpty)
        #expect(shared.omitted.isEmpty)
        #expect(all.omitted.isEmpty)
    }

    @Test func conflictingScopeRequiresConfirmationAndKeepsRequiredOwners() throws {
        let ownerUnknown = try #require(
            EntityCatalog[.inventory].presentation.savedViews.first { $0.id == "owner-unknown" })
        let query = InventoryShelfQuery(savedViewID: ownerUnknown.id, scope: .household)

        let request = query.fullList(savedView: ownerUnknown)

        #expect(request.filters["ownerLedgerPartyId"] == ["@unknown"])
        #expect(request.omitted == ["owner scope"])
    }
}
