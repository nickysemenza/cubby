import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyKit
@testable import CubbyKitCore

@Suite("EntityListSearchModel", .timeLimit(.minutes(1)))
@MainActor
struct EntityListSearchModelTests {
    @Test func debouncesAndLoadsOnlyTheLatestQuery() async {
        let recorder = Recorder()
        let model = EntityListSearchModel(
            debounceNanoseconds: 1,
            sleeper: { _ in },
            loader: { query, page in
                recorder.append("\(query):\(page)")
                return Self.page(Self.row(query))
            })

        model.setQuery("old")
        model.setQuery("new")
        await model.settled()
        #expect(model.phase == .loaded)

        #expect(recorder.values == ["new:1"])
        #expect(model.rows.map(\.title) == ["new"])
    }

    @Test func clearDropsSearchRowsAndRetryReissuesAFailedQuery() async {
        let recorder = Recorder()
        let model = EntityListSearchModel(
            debounceNanoseconds: 1,
            sleeper: { _ in },
            loader: { query, _ in
                let attempt = recorder.increment()
                if attempt == 1 { throw TestFailure.failed }
                return Self.page(Self.row(query))
            })

        model.setQuery("sample")
        await model.settled()
        #expect(model.phase == .failed("failed"))

        model.retry()
        await model.settled()
        #expect(model.phase == .loaded)
        #expect(model.rows.count == 1)

        model.clear()
        #expect(model.query.isEmpty)
        #expect(model.rows.isEmpty)
        #expect(model.phase == .idle)
    }

    @Test func defaultDebounceMatchesWeb120ms() {
        #expect(EntityListSearchModel.defaultDebounceNanoseconds == 120_000_000)
    }

    @Test func replacingAQueryKeepsPreviousRowsUntilNewResultsLand() async {
        let gate = Gate()
        defer { gate.open() }
        let model = EntityListSearchModel(
            debounceNanoseconds: 1,
            sleeper: { _ in },
            loader: { query, _ in
                if query == "PRD-2D6R" { await gate.hold() }
                return Self.page(Self.row(query))
            })

        model.setQuery("old")
        await model.settled()
        #expect(model.phase == .loaded)
        #expect(model.rows.map(\.title) == ["old"])
        #expect(model.loadedQuery == "old")
        #expect(!model.isShowingPreviousRows)

        model.setQuery("PRD-2D6R")

        // Previous rows remain visible (marked as previous, untotalled) while the new query loads.
        #expect(model.rows.map(\.title) == ["old"])
        #expect(model.isShowingPreviousRows)
        #expect(model.summaryMeta == nil)
        #expect(model.phase == .debouncing || model.phase == .loading)

        await gate.arrivals(1)
        #expect(model.rows.map(\.title) == ["old"])
        #expect(model.isShowingPreviousRows)
        gate.open()
        await model.settled()

        #expect(model.phase == .loaded)
        #expect(model.rows.map(\.title) == ["PRD-2D6R"])
        #expect(model.loadedQuery == "PRD-2D6R")
        #expect(!model.isShowingPreviousRows)
        #expect(model.summaryMeta != nil)
    }

    @Test func failedNewQueryClearsPreviousRowsAndStaleResponseCannotOverwriteNewerQuery() async {
        let slowGate = Gate()
        defer { slowGate.open() }
        let model = EntityListSearchModel(
            debounceNanoseconds: 1,
            sleeper: { _ in },
            loader: { query, _ in
                if query == "broken" { throw TestFailure.failed }
                if query == "slow" { await slowGate.hold() }
                return Self.page(Self.row(query))
            })

        model.setQuery("old")
        await model.settled()
        #expect(model.rows.map(\.title) == ["old"])

        // A failing new query clears the previous query's rows instead of keeping them as loaded.
        model.setQuery("broken")
        await model.settled()
        #expect(model.phase == .failed("failed"))
        #expect(model.rows.isEmpty)
        #expect(model.loadedQuery == nil)
        #expect(!model.isShowingPreviousRows)

        // Superseding an in-flight slow query never lets the slow response overwrite the newer one.
        model.setQuery("slow")
        await slowGate.arrivals(1)
        model.setQuery("fast")
        await model.settled()
        #expect(model.rows.map(\.title) == ["fast"])
        #expect(model.loadedQuery == "fast")

        slowGate.open()
        await model.settled()
        #expect(model.rows.map(\.title) == ["fast"])
        #expect(model.loadedQuery == "fast")
        #expect(!model.isShowingPreviousRows)
    }

    @Test func nextPageAppendsUniqueRowsAndKeepsPageOnFailure() async {
        let pageTwoAttempts = Recorder()
        let model = EntityListSearchModel(
            debounceNanoseconds: 1,
            sleeper: { _ in },
            loader: { query, page in
                if page == 1 {
                    return ListPage(
                        items: [Self.row("first")],
                        meta: ListPageMeta(pageIndex: 1, pageSize: 1, totalCount: 2, hasNextPage: true))
                }
                if pageTwoAttempts.increment() == 1 {
                    throw TestFailure.failed
                }
                return ListPage(
                    items: [Self.row("first"), Self.row(query)],
                    meta: ListPageMeta(pageIndex: 2, pageSize: 1, totalCount: 2, hasNextPage: false))
            })
        model.setQuery("second")
        await model.settled()
        #expect(model.phase == .loaded)

        await model.loadNextPage()
        #expect(model.phase == .loaded)
        #expect(model.page == 1)
        #expect(model.rows.map(\.title) == ["first"])
        #expect(model.nextPageError == "failed")

        await model.loadNextPage()
        #expect(model.phase == .loaded)
        #expect(model.page == 2)
        #expect(model.rows.map(\.title) == ["first", "second"])
        #expect(model.nextPageError == nil)
    }

    @Test func cancelledNextPageDoesNotRemainLoading() async {
        let pageTwoGate = Gate()
        defer { pageTwoGate.open() }
        let model = EntityListSearchModel(
            debounceNanoseconds: 1,
            sleeper: { _ in },
            loader: { query, page in
                // Page 2 ignores cancellation, so the model's own cancelled-completion guard is
                // what keeps the page from landing.
                if page == 2 {
                    await pageTwoGate.hold()
                    return Self.page(Self.row(query))
                }
                return ListPage(
                    items: [Self.row("first")],
                    meta: ListPageMeta(pageIndex: 1, pageSize: 1, totalCount: 2, hasNextPage: true))
            })
        model.setQuery("second")
        await model.settled()
        #expect(model.phase == .loaded)
        let nextPage = Task { await model.loadNextPage() }
        await pageTwoGate.arrivals(1)
        nextPage.cancel()
        pageTwoGate.open()
        await nextPage.value

        #expect(model.phase == .loaded)
        #expect(model.page == 1)
        #expect(model.rows.map(\.title) == ["first"])
    }

    @Test func failedRefreshKeepsVisibleSearchRowsAndCanRecover() async {
        let recorder = Recorder()
        let model = EntityListSearchModel(
            debounceNanoseconds: 1,
            sleeper: { _ in },
            loader: { _, _ in
                switch recorder.increment() {
                case 1: return Self.page(Self.row("original"))
                case 2: throw TestFailure.failed
                default: return Self.page(Self.row("refreshed"))
                }
            })
        model.setQuery("sample")
        await model.settled()
        #expect(model.phase == .loaded)

        await model.refresh()
        #expect(model.phase == .loaded)
        #expect(model.rows.map(\.title) == ["original"])
        #expect(model.refreshError == "failed")
        #expect(model.meta != nil)
        #expect(model.summaryMeta == nil)

        await model.refresh()
        #expect(model.rows.map(\.title) == ["refreshed"])
        #expect(model.refreshError == nil)
        #expect(model.summaryMeta != nil)
    }

    @Test func changedFilterLoaderDoesNotKeepPreviousTotals() async {
        let model = EntityListSearchModel(
            debounceNanoseconds: 1,
            sleeper: { _ in },
            loader: { _, _ in
                ListPage(
                    items: [Self.row("old")],
                    meta: ListPageMeta(
                        pageIndex: 1, pageSize: 25, totalCount: 1, hasNextPage: false,
                        sums: ["price": 25]))
            })
        model.setQuery("sample")
        await model.settled()
        #expect(model.phase == .loaded)
        #expect(model.meta?.sums?["price"] == 25)

        model.setLoader { _, _ in throw TestFailure.failed }
        await model.settled()
        #expect(model.phase == .loaded)
        #expect(model.refreshError == "failed")
        #expect(model.rows.map(\.title) == ["old"])
        #expect(model.summaryMeta == nil)
    }

    @Test func searchKeepsFirstPageTotalsAcrossLaterPagesAndRefreshesThem() async {
        let generation = Mutex(0)
        let model = EntityListSearchModel(
            debounceNanoseconds: 1,
            sleeper: { _ in },
            loader: { _, page in
                if page == 1 {
                    let count = generation.withLock { value in
                        value += 1
                        return value
                    }
                    return ListPage(
                        items: [Self.row("first")],
                        meta: ListPageMeta(
                            pageIndex: 0, pageSize: 1, totalCount: 2, hasNextPage: true,
                            sums: ["price": Double(count * 10)]))
                }
                return ListPage(
                    items: [Self.row("second")],
                    meta: ListPageMeta(
                        pageIndex: 1, pageSize: 1, totalCount: 2, hasNextPage: false))
            })

        model.setQuery("sample")
        await model.settled()
        #expect(model.meta?.sums?["price"] == 10)

        await model.loadNextPage()
        #expect(model.rows.map(\.title) == ["first", "second"])
        #expect(model.meta?.sums?["price"] == 10)

        await model.refresh()
        #expect(model.meta?.sums?["price"] == 20)
    }

    private nonisolated static func row(_ title: String) -> EntityRow {
        EntityRow(
            id: "PRD-\(title)", title: title, subtitle: nil, imageURL: nil,
            raw: ["id": .string("PRD-\(title)")])
    }

    private nonisolated static func page(_ row: EntityRow) -> ListPage<EntityRow> {
        ListPage(
            items: [row], meta: ListPageMeta(pageIndex: 1, pageSize: 25, totalCount: 1, hasNextPage: false))
    }

    private enum TestFailure: Error { case failed }

    private final class Recorder: @unchecked Sendable {
        private let lock = NSLock()
        private var storage: [String] = []
        private var count = 0

        var values: [String] {
            lock.lock(); defer { lock.unlock() }
            return storage
        }

        func append(_ value: String) {
            lock.lock(); defer { lock.unlock() }
            storage.append(value)
        }

        func increment() -> Int {
            lock.lock(); defer { lock.unlock() }
            count += 1
            return count
        }
    }
}
