import CubbyKit
import CubbyRecordUI
import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyRecordLists

private typealias CatalogFilterStub = StubURLProtocol<CatalogSlotFilterTests>

@Suite("Catalog list slot filters", .serialized)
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

    @Test func subcategoryListFiltersUseWireCategoryFilterParameter() async throws {
        defer { CatalogFilterStub.handler.withLock { $0 = nil } }
        let filters = CategoryCatalogView.subcategoryListFilters(categoryId: "CAT-2A01")
        #expect(filters["categoryFilter"] == ["CAT-2A01"])
        #expect(filters["includeSubProductCategories"] == ["true"])
        #expect(filters["category"] == nil)

        let captured = Mutex<JSONValue?>(nil)
        CatalogFilterStub.handler.withLock { handler in
            handler = { request in
                captured.withLock { $0 = StubNetworking.operationInput(of: request)?["filters"] }
                return (
                    200,
                    Data(
                        #"{"items":[],"meta":{"pageIndex":0,"pageSize":10,"totalCount":0,"hasNextPage":false}}"#
                            .utf8)
                )
            }
        }
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("synthetic-token"), for: "cubby.example")
        let client = CubbyClient(
            baseURL: try #require(URL(string: "https://cubby.example")),
            credentials: CredentialProvider(host: "cubby.example", store: store),
            session: CatalogFilterStub.session())

        _ = try await client.list(EntityCatalog[.product], page: 1, pageSize: 10, filters: filters)

        #expect(
            captured.withLock { $0 }
                == ["categoryFilter": ["CAT-2A01"], "includeSubProductCategories": true])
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
