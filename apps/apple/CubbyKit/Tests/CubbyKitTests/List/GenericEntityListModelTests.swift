import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyKit
@testable import CubbyKitCore

private typealias ListStub = StubURLProtocol<GenericEntityListModelTests>

@Suite("GenericEntityListModel", .timeLimit(.minutes(1)), .serialized)
@MainActor
struct GenericEntityListModelTests {
    @Test func unresolvedMembershipReplaysBaseAndSearchWithoutChangingFilters() async throws {
        defer { ListStub.handler.withLock { $0 = nil } }
        let requests = Mutex<[JSONValue]>([])
        let meta: JSONValue = [
            "pageIndex": 0, "pageSize": 50, "totalCount": 0, "hasNextPage": false, "unresolvedCount": 1,
        ]
        let body = try JSONEncoder().encode(JSONValue.object(["items": .array([]), "meta": meta]))
        ListStub.handler.withLock { handler in
            handler = { request in
                requests.withLock { $0.append(Self.body(of: request)) }
                return (200, body)
            }
        }
        let descriptor = EntityCatalog[.product]
        let search = try #require(descriptor.primarySearch)
        let filters = EntityFilterState(["ownerLedgerPartyId": ["@household"]])
        let model = GenericEntityListModel(
            descriptor: descriptor, client: try makeClient(), filters: filters,
            searchDebounceNanoseconds: 0)
        await model.loadInitial()
        #expect(model.summaryMeta?.unresolvedCount == 1)
        #expect(requests.withLock { $0.first?["resultMembership"] } == nil)
        model.setSearchQuery("synthetic")
        let searchModel = try #require(model.searchModel)
        await searchModel.settled()
        await model.apply(resultMembership: .unresolved)
        await searchModel.settled()
        #expect(model.resultMembership == .unresolved)
        #expect(model.filters == filters)
        let scoped = requests.withLock { $0.filter { $0["resultMembership"] == .string("unresolved") } }
        #expect(scoped.contains { $0["filters"]?[search.key] == .string("synthetic") })
        #expect(scoped.contains { $0["filters"]?[search.key] == nil })
        #expect(scoped.allSatisfy { $0["filters"]?["ownerLedgerPartyId"] == ["@household"] })
        await model.apply(resultMembership: .known)
        await searchModel.settled()
        #expect(model.resultMembership == .known)
        #expect(requests.withLock { $0.last?["resultMembership"] } == nil)
    }

    private func makeClient(credential: CubbyCredential = .bearer("tok")) throws -> CubbyClient {
        let store = InMemorySessionTokenStore()
        try store.save(credential, for: "localhost:3000")
        let credentials = CredentialProvider(host: "localhost:3000", store: store)
        return CubbyClient(
            baseURL: URL(string: "http://localhost:3000")!,
            credentials: credentials,
            session: ListStub.session(parking: true)
        )
    }

    /// A declared relation follows the direct reference: a parent project's Tasks section must
    /// not widen through the generated default-on "Include sub-projects" toggle.
    @Test func relationSectionsSwitchOffTheSubtreeToggle() throws {
        let sections = RelationSectionModel.pageSections(
            of: EntityCatalog[.project], recordID: "PRJ-2345", client: try makeClient())
        let tasks = try #require(sections.first { $0.id == "tasks" })
        #expect(tasks.list.filters["projectId"] == ["PRJ-2345"])
        #expect(tasks.list.filters["includeSubProjects"] == ["false"])
    }

    /// Saved views must send wire filters, including nullable presence, and replace the old
    /// scope in one request. Sending column ids or sentinel ids fails the kernel's filter schema.
    @Test func savedViewsReplaceFiltersUsingWireParameters() async throws {
        defer { ListStub.handler.withLock { $0 = nil } }
        let requests = Mutex<[JSONValue]>([])
        var empty = try #require(
            JSONSerialization.jsonObject(with: Fixtures.data(named: "products-list.json"))
                as? [String: Any])
        empty["items"] = []
        let body = try JSONSerialization.data(withJSONObject: empty)
        ListStub.handler.withLock { handler in
            handler = { request in
                requests.withLock { $0.append(Self.filters(in: request)) }
                return (200, body)
            }
        }
        let descriptor = EntityCatalog[.task]
        let mine = try #require(descriptor.presentation.savedViews.first { $0.id == "my-tasks" })
        let unassigned = try #require(descriptor.presentation.savedViews.first { $0.id == "unassigned" })
        let model = GenericEntityListModel(
            descriptor: descriptor, client: try makeClient(),
            filters: EntityFilterState(["search": ["old scope"]]))
        await model.apply(savedView: mine)
        #expect(model.activeSavedView?.id == mine.id)
        try #require(requests.withLock { $0.count } == 1)
        let mineFilters = requests.withLock { $0[0] }
        #expect(mineFilters["assigneeId"] == ["@me"])
        #expect(mineFilters["search"] == nil)
        #expect(model.filters["search"] == nil)
        await model.apply(savedView: unassigned)
        #expect(model.filters["assigneeId"] == nil)
        #expect(model.filters["assigneeIdPresenceFilter"] == ["none"])
        try #require(requests.withLock { $0.count } == 2)
        let unassignedFilters = requests.withLock { $0[1] }
        #expect(unassignedFilters["assigneeIdPresenceFilter"] == "none")
        #expect(unassignedFilters["assigneeId"] == nil)
        await model.apply(filters: EntityFilterState())
        #expect(model.activeSavedView == nil)
    }

    /// A saved view that declares a list view opens in it (wardrobe -> shelf), even when its
    /// query matches the current one; active-view matching stays filters + sort only.
    @Test func savedViewSelectsItsDeclaredListView() async throws {
        defer { ListStub.handler.withLock { $0 = nil } }
        var empty = try #require(
            JSONSerialization.jsonObject(with: Fixtures.data(named: "products-list.json"))
                as? [String: Any])
        empty["items"] = []
        let body = try JSONSerialization.data(withJSONObject: empty)
        ListStub.handler.withLock { $0 = { _ in (200, body) } }
        let descriptor = EntityCatalog[.inventory]
        let wardrobe = try #require(descriptor.presentation.savedViews.first { $0.id == "wardrobe" })
        #expect(wardrobe.listView(in: descriptor) == .shelf)
        let model = GenericEntityListModel(
            descriptor: descriptor, client: try makeClient(), view: .table)
        await model.apply(savedView: wardrobe)
        #expect(model.view == .shelf)
        #expect(model.activeSavedView?.id == wardrobe.id)
        await model.select(view: .table)
        #expect(model.activeSavedView?.id == wardrobe.id)
    }

    @Test func homePinnedViewsAreOrderedByPin() {
        let pinned = EntityCatalog.pinnedSavedViews(surface: "home")
        let orders = pinned.compactMap { $0.savedView.pin?.order }
        #expect(orders == orders.sorted())
        #expect(pinned.first?.id == "inventory/my-stuff")
        #expect(!pinned.contains { $0.id == "inventory/wardrobe" })
    }

    /// A header sort must restart server paging, retain filters, and use the same order for
    /// subsequent pages. Sorting just the loaded rows gives the wrong global order.
    @Test func sortRestartsPagingAndRetainsFilters() async throws {
        defer { ListStub.handler.withLock { $0 = nil } }
        let requests = Mutex<[JSONValue]>([])
        let first = try productPage(id: "PRD-2345", name: "First", page: 1, total: 2)
        let second = try productPage(id: "PRD-3456", name: "Second", page: 2, total: 2)
        ListStub.handler.withLock { handler in
            handler = { request in
                let body = Self.body(of: request)
                requests.withLock { $0.append(body) }
                return (200, Self.page(of: body) == 1 ? first : second)
            }
        }
        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient(), pageSize: 1,
            filters: EntityFilterState(["upcFilter": ["000000000000"]]))
        await model.loadInitial()
        await model.loadNextPage()
        await model.apply(sort: "undeclaredField")
        #expect(model.page == 2)
        #expect(requests.withLock { $0.count } == 2)
        await model.apply(sort: "-name")
        #expect(model.page == 1)
        #expect(model.rows.map(\.id) == ["PRD-2345"])
        await model.loadNextPage()
        let sortedRequests = requests.withLock { Array($0.dropFirst(2)) }
        #expect(sortedRequests.count == 2)
        #expect(
            sortedRequests.allSatisfy { body in
                body["sort"] == [["orderBy": "name", "direction": "desc"]]
                    && body["filters"] == ["upcFilter": "000000000000"]
            })
        #expect(sortedRequests.map { $0["pagination"]?["pageIndex"] } == [0, 1])
        #expect(model.rows.map(\.id) == ["PRD-2345", "PRD-3456"])
    }

    /// A pending search in the previous order must not replace the newly sorted result.
    @Test func sortReplaysPendingSearchInTheNewOrder() async throws {
        defer { ListStub.handler.withLock { $0 = nil } }
        let search = try #require(EntityCatalog[.product].primarySearch)
        let staleGate = Gate()
        let base = try productPage(id: "PRD-2345", name: "Base", page: 1, total: 1)
        let stale = try productPage(id: "PRD-3456", name: "Old order", page: 1, total: 1)
        let sorted = try productPage(id: "PRD-4567", name: "New order", page: 1, total: 1)
        ListStub.handler.withLock { handler in
            handler = { request in
                let body = Self.body(of: request)
                guard body["filters"]?[search.key] == "sample" else { return (200, base) }
                if body["sort"] == [["orderBy": "name", "direction": "desc"]] { return (200, sorted) }
                staleGate.holdBlocking()
                return (200, stale)
            }
        }
        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient(),
            searchDebounceNanoseconds: 0)
        await model.loadInitial()
        model.setSearchQuery("sample")
        await staleGate.arrivals(1)
        await model.apply(sort: "-name")
        let searchModel = try #require(model.searchModel)
        await observe { searchModel.phase == .loaded }
        staleGate.open()
        await searchModel.settled()
        #expect(searchModel.query == "sample")
        #expect(searchModel.rows.map(\.id) == ["PRD-4567"])
    }

    @Test func changingPresentationKeepsLoadedSearchResults() async throws {
        defer { ListStub.handler.withLock { $0 = nil } }
        let list = try productPage(id: "PRD-2345", name: "Sample", page: 1, total: 1)
        ListStub.handler.withLock { $0 = { _ in (200, list) } }
        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient(), view: .shelf,
            searchDebounceNanoseconds: 0)
        model.setSearchQuery("sample")
        let search = try #require(model.searchModel)
        await observe { search.phase == .loaded }

        await model.select(view: .slot(id: "sample", label: "Sample", searchKeys: []))

        #expect(search.phase == .loaded)
        #expect(search.rows.map(\.id) == ["PRD-2345"])
    }

    /// Search results are ranked by match, not grouped: while searching, Group by reports why it
    /// is unavailable instead of staying selected over flat results, and returns afterwards.
    @Test func searchSuspendsGroupingWithAReason() async throws {
        defer { ListStub.handler.withLock { $0 = nil } }
        let page = try productPage(id: "PRD-2345", name: "Base", page: 1, total: 1)
        ListStub.handler.withLock { $0 = { _ in (200, page) } }
        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient(), groupBy: "categoryId",
            searchDebounceNanoseconds: 0)
        await model.loadInitial()
        #expect(model.groupChoice?.id == "categoryId")
        #expect(model.groupByUnavailableReason == nil)

        model.setSearchQuery("sample")
        #expect(model.groupChoice == nil)
        #expect(model.sections == nil)
        #expect(model.groupByUnavailableReason == "Search results are ordered by match.")

        model.clearSearch()
        #expect(model.groupChoice?.id == "categoryId")
        #expect(model.groupByUnavailableReason == nil)
    }

    /// A level rides with its Group by choice: sent only while that choice offers it, cleared when
    /// the choice changes, and refused with the declaration's reason on a choice with no levels.
    @Test func groupLevelFollowsItsChoice() async throws {
        defer { ListStub.handler.withLock { $0 = nil } }
        let page = try productPage(id: "PRD-2345", name: "Base", page: 1, total: 1)
        let levels = Mutex<[Double?]>([])
        ListStub.handler.withLock { handler in
            handler = { request in
                levels.withLock {
                    $0.append(Self.body(of: request)["groupBy"]?.arrayValue?.first?["level"]?.doubleValue)
                }
                return (200, page)
            }
        }
        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient(), groupBy: "categoryId",
            groupLevel: 2, searchDebounceNanoseconds: 0)
        await model.loadInitial()
        #expect(model.activeGroupLevel == 2)
        #expect(model.groupLevelUnavailableReason == nil)

        await model.apply(groupLevel: 1)
        #expect(model.activeGroupLevel == 1)

        await model.apply(groupBy: "brandId")
        #expect(model.activeGroupLevel == nil)
        #expect(model.groupLevelUnavailableReason?.isEmpty == false)
        await model.apply(groupLevel: 1)
        #expect(model.activeGroupLevel == nil)
        #expect(levels.withLock { $0 } == [2, 1, nil])
    }

    /// Group by stacks up to three distinct choices the way web's Display → Group does: "Then by"
    /// appends, each dimension keeps its own level or date bucket, and moving or removing one
    /// reorders the request's grouping hierarchy.
    @Test func groupingStacksReordersAndBuckets() async throws {
        defer { ListStub.handler.withLock { $0 = nil } }
        let page = try productPage(id: "PRD-2345", name: "Base", page: 1, total: 1)
        let groupings = Mutex<[[JSONValue]]>([])
        ListStub.handler.withLock { handler in
            handler = { request in
                groupings.withLock { $0.append(Self.body(of: request)["groupBy"]?.arrayValue ?? []) }
                return (200, page)
            }
        }
        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient(), groupBy: "categoryId",
            searchDebounceNanoseconds: 0)
        await model.loadInitial()
        await model.addGroupDimension("brandId")
        await model.addGroupDimension("brandId")
        await model.addGroupDimension("createdAt")
        #expect(model.groupDimensions.map(\.key) == ["categoryId", "brandId", "createdAt"])
        #expect(model.groupDimensions.last?.bucket == "month")
        await model.addGroupDimension("updatedAt")
        #expect(model.groupDimensions.map(\.key) == ["categoryId", "brandId", "createdAt"])

        await model.apply(groupBucket: "quarter", at: 2)
        await model.apply(groupBucket: "fortnight", at: 2)
        await model.apply(groupLevel: 2, at: 0)
        await model.apply(groupLevel: 1, at: 1)
        #expect(
            model.groupDimensions == [
                .init(key: "categoryId", level: 2), .init(key: "brandId"),
                .init(key: "createdAt", bucket: "quarter"),
            ])

        await model.moveGroupDimension(at: 2, to: 0)
        #expect(model.groupDimensions.map(\.key) == ["createdAt", "categoryId", "brandId"])
        await model.removeGroupDimension(at: 1)
        #expect(model.groupDimensions.map(\.key) == ["createdAt", "brandId"])
        #expect(model.groupChoice?.id == "createdAt")
        let last = try #require(groupings.withLock { $0.last })
        #expect(last.map { $0["key"] } == ["createdAt", "brandId"])
        #expect(last.first?["bucket"] == "quarter")
    }

    @Test func groupingKeepsSavedAliasAndExcludesItsCanonicalChoice() async throws {
        defer { ListStub.handler.withLock { $0 = nil } }
        let page = try productPage(id: "PRD-2345", name: "Base", page: 1, total: 1)
        ListStub.handler.withLock { $0 = { _ in (200, page) } }
        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient(), groupBy: "ingredientId",
            searchDebounceNanoseconds: 0)

        await model.addGroupDimension("ingredient")
        #expect(model.groupDimensions.map(\.key) == ["ingredientId"])
        await model.apply(groupDimensions: [
            .init(key: "ingredientId"), .init(key: "ingredient"), .init(key: "brandId"),
        ])
        #expect(model.groupDimensions.map(\.key) == ["ingredientId", "brandId"])
        await model.apply(groupBy: "ingredient")
        #expect(model.groupDimensions.map(\.key) == ["ingredientId"])
    }

    @Test func loadsProductsIntoRows() async throws {
        defer { ListStub.handler.withLock { $0 = nil } }
        let payload = try Fixtures.data(named: "products-list.json")
        let calls = Mutex(0)
        ListStub.handler.withLock { handler in
            handler = { _ in
                calls.withLock { $0 += 1 }
                return (200, payload)
            }
        }
        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient())
        await model.loadInitial()
        await model.loadInitial()
        #expect(model.phase == .loaded)
        #expect(model.rows.count == 1)
        #expect(model.rows.first?.id == "PRD-2345")
        #expect(model.rows.first?.title == "Sample Product")
        #expect(model.meta?.totalCount == 1)
        #expect(calls.withLock { $0 } == 1)
    }

    @Test func accumulatesPagesAndCollapsesDuplicateNextPageTriggers() async throws {
        defer { ListStub.handler.withLock { $0 = nil } }
        let calls = Mutex<[Int]>([])
        let pageTwo = Gate()
        let first = try productPage(id: "PRD-2345", name: "First", page: 1, total: 2)
        let second = try productPage(id: "PRD-3456", name: "Second", page: 2, total: 2)
        ListStub.handler.withLock { handler in
            handler = { request in
                let page = Self.page(in: request)
                calls.withLock { $0.append(page) }
                if page == 2 { pageTwo.holdBlocking() }
                return (200, page == 1 ? first : second)
            }
        }
        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient(), pageSize: 1)

        await model.loadInitial()
        let firstTrigger = Task.immediate { await model.loadNextPage() }
        let duplicateTrigger = Task.immediate { await model.loadNextPage() }
        await pageTwo.arrivals(1)
        pageTwo.open()
        await firstTrigger.waitUnlessCancelled()
        await duplicateTrigger.waitUnlessCancelled()

        #expect(model.rows.map(\.id) == ["PRD-2345", "PRD-3456"])
        #expect(model.page == 2)
        #expect(model.hasMore == false)
        #expect(calls.withLock { $0.filter { $0 == 2 }.count } == 1)
    }

    @Test func failedPageCanRetryWithoutLosingAccumulatedRows() async throws {
        defer { ListStub.handler.withLock { $0 = nil } }
        let pageTwoCalls = Mutex(0)
        let first = try productPage(id: "PRD-2345", name: "First", page: 1, total: 2)
        let second = try productPage(id: "PRD-3456", name: "Second", page: 2, total: 2)
        let failure = Data(#"{"code":"TEST_FAILURE","message":"Try again"}"#.utf8)
        ListStub.handler.withLock { handler in
            handler = { request in
                guard Self.page(in: request) == 2 else { return (200, first) }
                let attempt = pageTwoCalls.withLock { value in
                    value += 1
                    return value
                }
                return attempt == 1 ? (500, failure) : (200, second)
            }
        }
        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient(), pageSize: 1)

        await model.loadInitial()
        await model.loadNextPage()
        #expect(model.rows.map(\.id) == ["PRD-2345"])
        #expect(model.page == 1)
        #expect(model.nextPageError?.contains("Try again") == true)

        await model.loadNextPage()
        #expect(model.rows.map(\.id) == ["PRD-2345", "PRD-3456"])
        #expect(model.nextPageError == nil)
    }

    @Test func overlappingFinalPageDeduplicatesAndStopsPagination() async throws {
        defer { ListStub.handler.withLock { $0 = nil } }
        let first = try productPage(id: "PRD-2345", name: "First", page: 1, total: 2)
        let overlappingFinal = try productPage(
            id: "PRD-2345", name: "First", page: 2, total: 2)
        ListStub.handler.withLock { handler in
            handler = { request in
                (200, Self.page(in: request) == 1 ? first : overlappingFinal)
            }
        }
        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient(), pageSize: 1)

        await model.loadInitial()
        #expect(model.hasMore)
        await model.loadNextPage()

        #expect(model.rows.map(\.id) == ["PRD-2345"])
        #expect(model.page == 2)
        #expect(model.hasMore == false)
    }

    @Test func refreshFailureRetainsLoadedContent() async throws {
        defer { ListStub.handler.withLock { $0 = nil } }
        let calls = Mutex(0)
        let first = try productPage(id: "PRD-2345", name: "First", page: 1, total: 1)
        let failure = Data(#"{"code":"REFRESH_FAILURE","message":"Still offline"}"#.utf8)
        ListStub.handler.withLock { handler in
            handler = { _ in
                let call = calls.withLock { value in
                    value += 1
                    return value
                }
                return call == 1 ? (200, first) : (503, failure)
            }
        }
        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient())

        await model.loadInitial()
        await model.refresh()

        #expect(model.phase == .loaded)
        #expect(model.rows.map(\.id) == ["PRD-2345"])
        #expect(model.refreshError?.contains("Still offline") == true)
        #expect(model.meta != nil)
        #expect(model.summaryMeta == nil)
    }

    @Test func changedFiltersDoNotKeepPreviousRowsOrTotalsAfterFailure() async throws {
        defer { ListStub.handler.withLock { $0 = nil } }
        let calls = Mutex(0)
        let first = try productPage(
            id: "PRD-2345", name: "First", page: 1, total: 1, sums: ["price": 25])
        let failure = Data(#"{"code":"FILTER_FAILURE","message":"Try again"}"#.utf8)
        ListStub.handler.withLock { handler in
            handler = { _ in
                let call = calls.withLock { value in
                    value += 1
                    return value
                }
                return call == 1 ? (200, first) : (503, failure)
            }
        }
        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient())
        await model.loadInitial()
        #expect(model.meta?.sums?["price"] == 25)

        let search = try #require(EntityCatalog[.product].primarySearch)
        await model.apply(filters: EntityFilterState([search.key: ["new"]]))

        #expect(model.rows.isEmpty)
        #expect(model.initialError?.contains("Try again") == true)
        #expect(model.meta == nil)
    }

    @Test func requestsTotalsOnlyOnFirstPageAndKeepsThemAcrossLaterPages() async throws {
        defer { ListStub.handler.withLock { $0 = nil } }
        let recorded = Mutex<[(page: Int, includeTotals: Bool?)]>([])
        let pageOne = try productPage(
            id: "PRD-2345", name: "First", page: 1, total: 2, sums: ["price": 25])
        let pageTwo = try productPage(
            id: "PRD-3456", name: "Second", page: 2, total: 2)
        let refreshedOne = try productPage(
            id: "PRD-2345", name: "First", page: 1, total: 2, sums: ["price": 40])
        let pageOneCalls = Mutex(0)
        ListStub.handler.withLock { handler in
            handler = { request in
                let body = Self.body(of: request)
                let page = Self.page(of: body)
                let flag = body["includeTotals"]?.boolValue
                recorded.withLock { $0.append((page, flag)) }
                if page == 2 { return (200, pageTwo) }
                let call = pageOneCalls.withLock { count in
                    count += 1
                    return count
                }
                return (200, call == 1 ? pageOne : refreshedOne)
            }
        }
        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient(), pageSize: 1)

        await model.loadInitial()
        #expect(model.meta?.sums?["price"] == 25)

        await model.loadNextPage()
        #expect(model.rows.map(\.id) == ["PRD-2345", "PRD-3456"])
        #expect(model.meta?.sums?["price"] == 25)

        await model.refresh()
        #expect(model.meta?.sums?["price"] == 40)

        let flags = recorded.withLock { $0 }
        #expect(flags.map(\.page) == [1, 2, 1, 2])
        #expect(flags.map(\.includeTotals) == [true, false, true, false])
    }

    @Test func refreshSupersedesALateNextPageResponse() async throws {
        defer { ListStub.handler.withLock { $0 = nil } }
        let pageOneCalls = Mutex(0)
        let pageTwo = Gate()
        let initial = try productPage(id: "PRD-2345", name: "Initial", page: 1, total: 2)
        let late = try productPage(id: "PRD-3456", name: "Late", page: 2, total: 2)
        let refreshed = try productPage(id: "PRD-4567", name: "Refreshed", page: 1, total: 1)
        ListStub.handler.withLock { handler in
            handler = { request in
                if Self.page(in: request) == 2 {
                    pageTwo.holdBlocking()
                    return (200, late)
                }
                let call = pageOneCalls.withLock { value in
                    value += 1
                    return value
                }
                return (200, call == 1 ? initial : refreshed)
            }
        }
        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient(), pageSize: 1)
        await model.loadInitial()

        let loadMore = Task { await model.loadNextPage() }
        await pageTwo.arrivals(1)
        await model.refresh()
        pageTwo.open()
        await loadMore.value

        #expect(model.rows.map(\.id) == ["PRD-4567"])
        #expect(model.page == 1)
        #expect(model.hasMore == false)
    }

    /// A filter change while a query's request is in flight replays the query against the new
    /// scope; the older scope's late response must never become the visible result.
    @Test func filterChangeWhileQueryIsPendingReplaysItInTheNewScope() async throws {
        defer { ListStub.handler.withLock { $0 = nil } }
        let search = try #require(EntityCatalog[.product].primarySearch)
        let staleGate = Gate()
        let base = try productPage(id: "PRD-2345", name: "Base", page: 1, total: 1)
        let stale = try productPage(id: "PRD-3456", name: "Unscoped", page: 1, total: 1)
        let scoped = try productPage(id: "PRD-4567", name: "Scoped", page: 1, total: 1)
        ListStub.handler.withLock { handler in
            handler = { request in
                let filters = Self.filters(in: request)
                guard filters[search.key] == "sample" else { return (200, base) }
                if filters["upcFilter"] != nil { return (200, scoped) }
                staleGate.holdBlocking()
                return (200, stale)
            }
        }
        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient(),
            searchDebounceNanoseconds: 0)
        await model.loadInitial()
        let searchModel = try #require(model.searchModel)

        model.setSearchQuery("sample")
        await staleGate.arrivals(1)
        await model.apply(filters: EntityFilterState(["upcFilter": ["000000000000"]]))
        await observe { searchModel.phase == .loaded }
        // The replay cancelled the unscoped request, so its answer, released now, never lands.
        staleGate.open()
        await searchModel.settled()

        #expect(searchModel.query == "sample")
        #expect(searchModel.rows.map(\.id) == ["PRD-4567"])
        #expect(model.rows.map(\.id) == ["PRD-2345"])
    }

    /// A kept list that opens on Mine returns to it once left, keeping the person's other filters
    /// and sort; a list that opens on anything else keeps a cleared filter.
    @Test func endingAVisitPutsBackOnlyTheMineFilter() async throws {
        defer { ListStub.handler.withLock { $0 = nil } }
        let requests = Mutex<[JSONValue]>([])
        let page = try productPage(id: "PRD-2345", name: "Synthetic", page: 1, total: 1)
        ListStub.handler.withLock { handler in
            handler = { request in
                requests.withLock { $0.append(Self.filters(in: request)) }
                return (200, page)
            }
        }
        let mine: [String: [String]] = [
            "purchaserId": ["@me"], "purchaserIdPresenceFilter": ["none"],
        ]
        let purchase = try Self.descriptor(.purchase, openingOn: mine)
        let model = GenericEntityListModel(
            descriptor: purchase, client: try makeClient(), sort: "-date",
            filters: purchase.openingFilters(savedView: nil, explicit: EntityFilterState()))
        #expect(model.filters == EntityFilterState(mine))
        await model.loadInitial()
        #expect(!model.endVisit())
        #expect(model.phase == .loaded)

        let vendor = ["vendorId": ["VEN-2345"]]
        await model.apply(filters: EntityFilterState(vendor))
        #expect(model.endVisit())
        #expect(model.filters == EntityFilterState(mine.merging(vendor) { $1 }))
        #expect(model.sort == "-date")
        #expect(model.rows.isEmpty)
        await model.loadInitial()
        #expect(model.rows.map(\.id) == ["PRD-2345"])
        #expect(requests.withLock { $0.last?["purchaserId"] } == ["@me"])

        let seededFilter = EntityFilterState(["locationIdFilter": ["LOC-2345"]])
        let inventory = GenericEntityListModel(
            descriptor: EntityCatalog[.inventory], client: try makeClient(), filters: seededFilter)
        #expect(!inventory.endVisit())
        #expect(inventory.filters == seededFilter)
    }

    /// `key`'s descriptor with its declared opening filters replaced by `filters`.
    private static func descriptor(
        _ key: EntityKey, openingOn filters: [String: [String]]
    ) throws -> EntityDescriptor {
        var object = try #require(
            JSONSerialization.jsonObject(with: JSONEncoder().encode(EntityCatalog[key]))
                as? [String: Any])
        var presentation = try #require(object["presentation"] as? [String: Any])
        presentation["initialFilters"] = filters.map { ["id": $0.key, "values": $0.value] }
        object["presentation"] = presentation
        return try JSONDecoder().decode(
            EntityDescriptor.self, from: JSONSerialization.data(withJSONObject: object))
    }

    /// The picker/photo-lane shape: a scoped source replaced while the old scope still shows
    /// search rows and has a request in flight. The old rows disappear the moment the scope
    /// changes, the replayed query lands in the new scope, and the old scope's late response —
    /// released only after the new one — never becomes visible.
    @Test func sourceChangeWhileQueryIsPendingReplaysItInTheNewScope() async throws {
        let oldCalls = Mutex(0)
        let oldGate = Gate()
        let newGate = Gate()
        let old = EntityListPageSource(
            id: "old",
            loadPage: { page in Self.page([Self.row("old-base")], page: page, total: 1) },
            searchPage: { query, page in
                let call = oldCalls.withLock { value in
                    value += 1
                    return value
                }
                guard call > 1 else {
                    return Self.page([Self.row("old-\(query)")], page: page, total: 1)
                }
                await oldGate.hold()
                return Self.page([Self.row("old-late")], page: page, total: 1)
            })
        let new = EntityListPageSource(
            id: "new",
            loadPage: { page in Self.page([Self.row("new-base")], page: page, total: 1) },
            searchPage: { query, page in
                await newGate.hold()
                return Self.page([Self.row("new-\(query)")], page: page, total: 1)
            })
        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient(), source: old,
            searchDebounceNanoseconds: 1)
        await model.loadInitial()
        let searchModel = try #require(model.searchModel)
        model.setSearchQuery("sample")
        await observe { searchModel.phase == .loaded }
        #expect(searchModel.rows.map(\.title) == ["old-sample"])

        let oldRefresh = Task { await searchModel.refresh() }
        await oldGate.arrivals(1)
        #expect(searchModel.rows.map(\.title) == ["old-sample"])

        await model.setSource(new)
        #expect(model.rows.map(\.title) == ["new-base"])
        #expect(searchModel.rows.isEmpty)
        await newGate.arrivals(1)
        #expect(searchModel.rows.isEmpty)
        #expect(searchModel.phase == .loading)

        newGate.open()
        await observe { searchModel.phase == .loaded }
        #expect(searchModel.rows.map(\.title) == ["new-sample"])

        oldGate.open()
        await oldRefresh.value
        #expect(model.searchModel === searchModel)
        #expect(searchModel.query == "sample")
        #expect(searchModel.rows.map(\.title) == ["new-sample"])
        #expect(searchModel.phase == .loaded)
    }

    /// Swapping in a source drops a loaded declared timeline, and a declared timeline response
    /// still in flight at the swap never populates the newly scoped model.
    @Test func sourceChangeDropsTheDeclaredTimelineAndItsLateResponse() async throws {
        defer { ListStub.handler.withLock { $0 = nil } }
        let timelineCalls = Mutex(0)
        let lateTimeline = Gate()
        let list = try productPage(id: "PRD-2345", name: "Base", page: 1, total: 1)
        let timeline = Data(
            (#"{"groups":[],"stats":[],"notes":[],"#
                + #""meta":{"totalCount":0,"pageIndex":0,"pageSize":200,"hasNextPage":false}}"#).utf8)
        ListStub.handler.withLock { handler in
            handler = { request in
                guard request.url!.path == "/api/operations/entity.timeline" else { return (200, list) }
                let call = timelineCalls.withLock { value in
                    value += 1
                    return value
                }
                if call > 1 { lateTimeline.holdBlocking() }
                return (200, timeline)
            }
        }
        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient())
        await model.loadInitial()
        await model.select(view: .timeline)
        #expect(model.timeline != nil)

        let late = Task { await model.loadTimeline() }
        await lateTimeline.arrivals(1)
        await model.setSource(
            EntityListPageSource(id: "scope") { page in
                Self.page([Self.row("scoped")], page: page, total: 1)
            })
        #expect(model.timeline == nil)
        #expect(model.isLoadingTimeline == false)

        lateTimeline.open()
        await late.value
        #expect(model.timeline == nil)
        #expect(model.timelineError == nil)
        #expect(model.isLoadingTimeline == false)
        #expect(model.rows.map(\.title) == ["scoped"])
    }

    /// Injected rows are presented as the source built them (no descriptor re-projection), and a
    /// duplicate-only page still advances paging so the next page stays reachable.
    @Test func injectedSourcePagesThroughADuplicateOnlyPage() async throws {
        let calls = Mutex<[Int]>([])
        let source = EntityListPageSource(id: "shelf") { page in
            calls.withLock { $0.append(page) }
            let title = page == 3 ? "third" : "first"
            let raw: [String: JSONValue] = ["id": .string("PRD-\(title)"), "name": .string("Declared")]
            return Self.page([Self.row(title, raw: raw)], page: page, total: 3)
        }
        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient(), source: source)

        await model.loadInitial()
        #expect(model.searchModel == nil)
        await model.loadNextPage()
        #expect(model.rows.map(\.title) == ["first"])
        #expect(model.page == 2)
        #expect(model.hasMore)
        await model.loadNextPage()

        #expect(model.rows.map(\.title) == ["first", "third"])
        #expect(model.rows.map(\.id) == ["PRD-first", "PRD-third"])
        #expect(model.hasMore == false)
        #expect(calls.withLock { $0 } == [1, 2, 3])
    }

    /// Re-setting the same source identity is a no-op (SwiftUI re-runs tasks); a new identity
    /// supersedes an in-flight next page of the old source, even one released after the swap.
    @Test func sourceIdentityGatesReloadsAndSupersedesALateNextPage() async throws {
        let calls = Mutex<[String]>([])
        let oldPageTwo = Gate()
        func source(_ scope: String) -> EntityListPageSource {
            EntityListPageSource(id: scope) { page in
                calls.withLock { $0.append("\(scope):\(page)") }
                if scope == "old", page == 2 { await oldPageTwo.hold() }
                return Self.page([Self.row("\(scope)-\(page)")], page: page, total: 2)
            }
        }
        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.product], client: try makeClient(), source: source("old"))
        await model.loadInitial()
        await model.setSource(source("old"))
        #expect(calls.withLock { $0 } == ["old:1"])

        let loadMore = Task { await model.loadNextPage() }
        await oldPageTwo.arrivals(1)
        await model.setSource(source("new"))
        #expect(model.rows.map(\.title) == ["new-1"])

        oldPageTwo.open()
        await loadMore.value
        #expect(model.rows.map(\.title) == ["new-1"])
        #expect(model.page == 1)
        #expect(model.hasMore)
        #expect(model.activity == .idle)
    }

    @Test func detailRefreshFailureRetainsTheRow() async throws {
        defer { ListStub.handler.withLock { $0 = nil } }
        let calls = Mutex(0)
        let row = try Fixtures.data(named: "product-get.json")
        let failure = Data(#"{"code":"REFRESH_FAILURE","message":"Still offline"}"#.utf8)
        ListStub.handler.withLock { handler in
            handler = { _ in
                let call = calls.withLock { value in
                    value += 1
                    return value
                }
                return call == 1 ? (200, row) : (503, failure)
            }
        }
        let model = GenericEntityDetailModel(descriptor: EntityCatalog[.product], client: try makeClient())

        await model.loadInitial(id: "PRD-2345")
        await model.loadInitial(id: "PRD-2345")
        await model.refresh(id: "PRD-2345")

        #expect(model.phase == .loaded)
        #expect(model.row?.id == "PRD-2345")
        #expect(model.refreshError?.contains("Still offline") == true)
        #expect(calls.withLock { $0 } == 2)
    }

    nonisolated private static func row(_ title: String, raw: [String: JSONValue]? = nil) -> EntityRow {
        EntityRow(
            id: "PRD-\(title)", title: title, subtitle: nil, imageURL: nil,
            raw: .object(raw ?? ["id": .string("PRD-\(title)"), "name": .string(title)]))
    }

    nonisolated private static func page(_ items: [EntityRow], page: Int, total: Int)
        -> ListPage<EntityRow>
    {
        ListPage(
            items: items,
            meta: ListPageMeta(pageIndex: page, pageSize: 1, totalCount: total, hasNextPage: page < total))
    }

    /// The 1-based native page of an `entity.list` body (its `pageIndex` is 0-based).
    /// Reads the request's one-shot body stream; a handler that also needs the body reads it
    /// once with `body(of:)` and uses `page(of:)`.
    nonisolated private static func page(in request: URLRequest) -> Int {
        page(of: body(of: request))
    }

    nonisolated private static func page(of body: JSONValue) -> Int {
        Int(body["pagination"]?["pageIndex"]?.doubleValue ?? 0) + 1
    }

    nonisolated private static func filters(in request: URLRequest) -> JSONValue {
        body(of: request)["filters"] ?? [:]
    }

    /// The JSON input of a kernel list request; `.null` for anything else, so a stub that sees a
    /// request off the kernel list route answers it as if unscoped.
    nonisolated private static func body(of request: URLRequest) -> JSONValue {
        guard request.url?.path == "/api/operations/entity.list",
            let data = try? StubNetworking.requestBody(request)
        else {
            return .null
        }
        guard let envelope = try? JSONDecoder().decode(JSONValue.self, from: data) else { return .null }
        return envelope["input"] ?? .null
    }

    private func productPage(
        id: String, name: String, page: Int, total: Int, sums: [String: Double]? = nil
    ) throws -> Data {
        var object = try #require(
            JSONSerialization.jsonObject(with: Fixtures.data(named: "products-list.json"))
                as? [String: Any])
        var items = try #require(object["items"] as? [[String: Any]])
        items[0]["id"] = id
        items[0]["name"] = name
        object["items"] = items
        var meta = try #require(object["meta"] as? [String: Any])
        meta["pageIndex"] = page - 1
        meta["pageSize"] = 1
        meta["totalCount"] = total
        meta["hasNextPage"] = page < total
        if let sums { meta["sums"] = sums }
        object["meta"] = meta
        return try JSONSerialization.data(withJSONObject: object)
    }
}
