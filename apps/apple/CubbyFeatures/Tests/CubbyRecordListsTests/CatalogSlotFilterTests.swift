import CubbyKit
import Testing

@testable import CubbyRecordLists

@Suite("Catalog list slot filters")
struct CatalogSlotFilterTests {
    @Test func clearingCategoryFiltersRemovesCategoryKeysAndPreservesOthers() {
        var filters = EntityFilterState()
        filters.set(["CAT-2A01"], for: "categoryId")
        filters.set(["CAT-2A02"], for: "categoryIdExclude")
        filters.set(["any"], for: "categoryIdPresenceFilter")
        filters.set(["true"], for: "includeSubProductCategories")
        filters.set(["VEN-2A01"], for: "brandId")

        let cleared = ProductCatalogListSlotView.clearingCategoryFilters(from: filters)

        #expect(cleared["categoryId"] == nil)
        #expect(cleared["categoryIdExclude"] == nil)
        #expect(cleared["categoryIdPresenceFilter"] == nil)
        #expect(cleared["includeSubProductCategories"] == nil)
        #expect(cleared["brandId"] == ["VEN-2A01"])
    }
}
