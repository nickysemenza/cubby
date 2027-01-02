import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitPhoto
@testable import CubbyKitWorkflows

private typealias NativeListStub = StubURLProtocol<NativeListAdaptersTests>

@Suite("Native list adapters", .timeLimit(.minutes(1)), .serialized)
@MainActor
struct NativeListAdaptersTests {
    @Test func resultMembershipKeepsFiltersAndOmitsTheOrdinaryDefault() throws {
        let descriptor = EntityCatalog[.product]
        let filters = EntityFilterState(["ownerLedgerPartyId": ["@household"]])
        let ordinary = try descriptor.listInput(page: 1, pageSize: 20, sort: nil, filters: filters)
        let unresolved = try descriptor.listInput(
            page: 1, pageSize: 20, sort: nil, filters: filters, resultMembership: .unresolved)
        #expect(ordinary["resultMembership"] == nil)
        #expect(unresolved["resultMembership"] == .string("unresolved"))
        #expect(ordinary["filters"] == ["ownerLedgerPartyId": ["@household"]])
        #expect(ordinary["pagination"] == ["pageIndex": 0, "pageSize": 20])
        #expect(unresolved["filters"] == ordinary["filters"])
        #expect(unresolved["pagination"] == ordinary["pagination"])
    }

    /// Regression: native cookbooks sorted a client-side copy through a hand-kept field allow-list
    /// that threw `invalidValue` for the manifest's `createdAt` sort. Cookbook now reads through
    /// the shared entity list operation, so a declared sort reaches the server.
    @Test func cookbookListSendsDeclaredSortsToTheServer() async throws {
        defer { NativeListStub.handler.withLock { $0 = nil } }
        let requests = Mutex<[(String, JSONValue?)]>([])
        NativeListStub.handler.withLock { handler in
            handler = { request in
                requests.withLock {
                    $0.append((request.url?.path ?? "", StubNetworking.operationInput(of: request)))
                }
                return (200, Self.pagePayload(Self.cookbooks))
            }
        }

        let descriptor = EntityCatalog[.cookbook]
        let page = try await Fixtures.client(session: NativeListStub.session()).list(
            descriptor, page: 2, pageSize: 1, sort: "updatedAt,-createdAt")

        #expect(page.items.map(\.id) == ["CKB-1", "CKB-2"])
        let (path, maybeInput) = try #require(requests.withLock { $0.first })
        #expect(path == "/api/operations/entity.list")
        let input = try #require(maybeInput)
        #expect(input["entity"] == "cookbook")
        #expect(input["pagination"] == ["pageIndex": 1, "pageSize": 1])
        #expect(
            input["sort"]
                == .array([
                    ["orderBy": "updatedAt", "direction": "asc"],
                    ["orderBy": "createdAt", "direction": "desc"],
                ]))
    }

    /// A flat filter name is re-nested and typed from the kernel catalog; an unknown one never
    /// reaches the server.
    @Test func kernelFiltersAreTypedFromTheCatalog() async throws {
        let descriptor = EntityCatalog[.product]
        var filters = EntityFilterState()
        filters.set(["has"], for: "imagePresenceFilter")
        filters.set(["LOC-AAAA"], for: "locationIdFilter")
        let input = try descriptor.listInput(page: 1, pageSize: 20, sort: nil, filters: filters)
        #expect(input["filters"] == ["imagePresenceFilter": "has", "locationIdFilter": ["LOC-AAAA"]])
        #expect(descriptor.filterValues(for: "imagePresenceFilter") == ["has", "none"])

        filters.set(["sometimes"], for: "imagePresenceFilter")
        #expect(throws: EntityFilterError.self) {
            _ = try descriptor.listInput(page: 1, pageSize: 20, sort: nil, filters: filters)
        }
        #expect(throws: EntityFilterError.unknownParameter(.product, "noSuchFilter")) {
            _ = try descriptor.listInput(
                page: 1, pageSize: 20, sort: nil, filters: EntityFilterState(["noSuchFilter": ["x"]]))
        }
    }

    @Test func usdaListKeepsNumericIdentityAndTypedFilters() async throws {
        defer { NativeListStub.handler.withLock { $0 = nil } }
        let capturedInput = Mutex<JSONValue?>(nil)
        NativeListStub.handler.withLock { handler in
            handler = { request in
                capturedInput.withLock { $0 = StubNetworking.operationInput(of: request) }
                return (200, Self.usdaPage)
            }
        }

        var filters = EntityFilterState()
        filters.set(["12345"], for: "nameFilter")
        filters.set(["branded_food"], for: "dataTypeFilter")
        filters.set(["false"], for: "foodsOnly")
        filters.set(["true"], for: "linkedProductsOnly")
        let page = try await Fixtures.client(session: NativeListStub.session()).list(
            EntityCatalog[.usdaFood], page: 2, pageSize: 4, sort: "-fdc_id", filters: filters)

        #expect(page.items.map(\.id) == ["12345"])
        #expect(page.items.first?.title == "Numeric food")
        let object = try #require(capturedInput.withLock { $0 }?.objectValue)
        let expectedFilters: JSONValue = [
            "nameFilter": "12345",
            "dataTypeFilter": ["branded_food"],
            "foodsOnly": false,
            "linkedProductsOnly": true,
        ]
        #expect(object["filters"] == expectedFilters)
        #expect(object["pagination"] == ["pageIndex": 1, "pageSize": 4])
    }

    @Test func usdaListPreservesTypedServerErrorsForRetryableScreens() async throws {
        defer { NativeListStub.handler.withLock { $0 = nil } }
        NativeListStub.handler.withLock { handler in
            handler = { _ in
                (
                    503,
                    Data(
                        #"{"code":"USDA_UNAVAILABLE","message":"Food service is unavailable"}"#.utf8)
                )
            }
        }

        do {
            _ = try await Fixtures.client(session: NativeListStub.session()).list(EntityCatalog[.usdaFood])
            Issue.record("Expected the USDA list request to fail")
        } catch let error as CubbyAPIError {
            #expect(error.status == 503)
            #expect(error.detail?.code == "USDA_UNAVAILABLE")
            #expect(error.errorDescription == "Food service is unavailable")
        } catch {
            Issue.record("Expected CubbyAPIError, got \(error)")
        }
    }

    @Test func cookbookAndUsdaDetailsUseOperationPostBodies() async throws {
        defer { NativeListStub.handler.withLock { $0 = nil } }
        let requests = Mutex<[(path: String, input: JSONValue?)]>([])
        NativeListStub.handler.withLock { handler in
            handler = { request in
                requests.withLock {
                    $0.append((request.url?.path ?? "", StubNetworking.operationInput(of: request)))
                }
                switch request.url?.path {
                case "/api/operations/entity.detail": return (200, Self.cookbookDetailPayload)
                case "/api/operations/usda-food.detail": return (200, Self.usdaDetailPayload)
                default: return (500, Data())
                }
            }
        }

        let client = try Fixtures.client(session: NativeListStub.session())
        let cookbook = try #require(await client.row(EntityCatalog[.cookbook], id: "CKB-1"))
        #expect(cookbook.id == "CKB-1")
        #expect(cookbook.title == "Alpha Cookbook")

        let food = try #require(await client.row(EntityCatalog[.usdaFood], id: "12345"))
        #expect(food.id == "12345")
        #expect(food.title == "Numeric food")
        #expect(food.raw["id"] == "12345")

        let captured = requests.withLock { $0 }
        try #require(captured.count == 2)
        #expect(
            captured.map(\.path) == ["/api/operations/entity.detail", "/api/operations/usda-food.detail"])
        #expect(captured[0].input?["shortcode"] == "CKB-1")
        #expect(captured[1].input?["id"] == 12345)
    }

    nonisolated private static let usdaFood: JSONValue = [
        "fdc_id": 12345,
        "description": "Numeric food",
        "brandedFoodInfo": .null,
        "foodInfo": ["data_type": "branded_food", "description": "Numeric food"],
        "legacyFoodInfo": .null,
        "nutritionInfo": ["nutrientSummary": [], "nutrientsPer100": [:]],
        "portionInfoRaw": [],
        "inferredUnitMappings": [],
        "linkedProducts": [],
    ]

    nonisolated private static let usdaPage: Data = pagePayload([
        JSONValue.object([
            "fdc_id": 12345,
            "description": "Numeric food",
            "brandedFoodInfo": .null,
            "foodInfo": ["data_type": "branded_food", "description": "Numeric food"],
            "legacyFoodInfo": .null,
            "nutritionInfo": ["nutrientsPer100": [:]],
            "portionInfoRaw": [],
            "inferredUnitMappings": [],
            "linkedProducts": [],
        ])
    ])

    nonisolated private static let usdaDetailPayload: Data = {
        try! JSONEncoder.cubby().encode(usdaFood)
    }()

    nonisolated private static func pagePayload(_ items: [JSONValue]) -> Data {
        ListPageTestFixture.encode(
            items: items, pageIndex: 0, pageSize: 20, total: items.count, hasNextPage: false)
    }

    nonisolated private static func cookbook(_ id: String, _ name: String) -> [String: JSONValue] {
        [
            "id": .string(id), "name": .string(name), "author": ["Author"], "subjects": [],
            "recipeCount": 1, "sourceRecipeCount": 1, "needsReextract": false,
            "createdAt": "1970-01-01T00:00:00.000Z", "updatedAt": "1970-01-01T00:00:00.000Z",
            "dataQuality": [
                "status": "complete", "score": 100, "facets": [], "gaps": [], "exceptions": [],
                "relatedGaps": [], "relatedExceptions": [],
            ],
            "displayImages": [],
        ]
    }

    nonisolated private static let cookbooks: [JSONValue] = [
        .object(cookbook("CKB-1", "Alpha Cookbook")), .object(cookbook("CKB-2", "Beta Cookbook")),
    ]

    /// The entity detail operation adds shared media to the cookbook summary.
    nonisolated private static let cookbookDetailPayload: Data = {
        var record = cookbook("CKB-1", "Alpha Cookbook")
        record["attachments"] = []
        record["sources"] = []
        return try! JSONEncoder.cubby().encode(JSONValue.object(record))
    }()

}

enum ListPageTestFixture {
    static func encode(
        items: [JSONValue], pageIndex: Int = 0, pageSize: Int = 50, total: Int? = nil,
        hasNextPage: Bool = false
    ) -> Data {
        let payload = JSONValue.object([
            "meta": .object([
                "pageIndex": .number(Double(pageIndex)),
                "pageSize": .number(Double(pageSize)),
                "totalCount": .number(Double(total ?? items.count)),
                "hasNextPage": .bool(hasNextPage),
            ]),
            "items": .array(items),
        ])
        return try! JSONEncoder.cubby().encode(payload)
    }
}
