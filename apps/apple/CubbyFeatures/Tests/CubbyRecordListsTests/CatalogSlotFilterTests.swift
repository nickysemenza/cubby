import CubbyKit
import CubbyRecordUI
import Testing

@testable import CubbyRecordLists

@Suite("Catalog list slot filters")
struct CatalogSlotFilterTests {
    @Test func clearingCategoryFiltersRemovesCategoryKeysAndPreservesOthers() {
        var filters = EntityFilterState()
        filters.set(["CAT-2A01"], for: "categoryFilter")
        filters.set(["CAT-2A02"], for: "categoryExclude")
        filters.set(["any"], for: "categoryPresenceFilter")
        filters.set(["true"], for: "includeSubProductCategories")
        filters.set(["VEN-2A01"], for: "brandId")

        let cleared = ProductCatalogListSlotView.clearingCategoryFilters(from: filters)

        #expect(cleared["categoryFilter"] == nil)
        #expect(cleared["categoryExclude"] == nil)
        #expect(cleared["categoryPresenceFilter"] == nil)
        #expect(cleared["includeSubProductCategories"] == nil)
        #expect(cleared["brandId"] == ["VEN-2A01"])
    }

    @Test func manifestDrivesViewSwitcherAndInventoryPresentation() {
        let productViews = NativePresentationCoverage.viewSwitcherViews(for: EntityCatalog[.product])
        #expect(productViews.map(\.id) == ["table", "product.catalog"])
        #expect(NativePresentationCoverage.viewSwitcherViews(for: EntityCatalog[.location]).isEmpty)

        #expect(EntityCatalog[.inventory].presentation.usesInventoryShelfPresentation)
        #expect(!EntityCatalog[.product].presentation.usesInventoryShelfPresentation)
        let wardrobe = EntityCatalog[.inventory].presentation.savedViews.first { $0.id == "wardrobe" }
        let books = EntityCatalog[.inventory].presentation.savedViews.first { $0.id == "books" }
        #expect(wardrobe?.opensWardrobe == true)
        #expect(books?.opensWardrobe == false)
    }
}
