import CubbyAPI

/// One page of rows. Every list endpoint declares its own generated page type — one per entity,
/// all with the same `{items, meta}` shape — so CubbyKit exposes one generic page instead.
public struct ListPage<T: Sendable>: Sendable {
    public let items: [T]
    public let meta: ListPageMeta
    /// The server's `meta` exactly as sent, for raw JSON output (`cubby entity list --with-meta`).
    /// `nil` for a page assembled on device.
    public let rawMeta: JSONValue?

    public init(items: [T], meta: ListPageMeta, rawMeta: JSONValue? = nil) {
        self.items = items
        self.meta = meta
        self.rawMeta = rawMeta
    }

    /// A page read off the wire: decodes `meta` and keeps it verbatim.
    init(items: [T], wireMeta: JSONValue) throws {
        self.init(items: items, meta: try wireMeta.decoded(), rawMeta: wireMeta)
    }

    /// Pages through `fetch(page, pageSize)` until a short page, the server total, or `limit`
    /// items. The one paging loop; callers never hand-roll `while true { page += 1 }`.
    public static func collectAll(
        limit: Int = .max,
        pageSize: Int = 200,
        fetch: @Sendable (_ page: Int, _ pageSize: Int) async throws -> ListPage<T>
    ) async throws -> [T] {
        var items: [T] = []
        var page = 1
        while items.count < limit {
            let result = try await fetch(page, pageSize)
            items += result.items
            let slots = result.meta.memberships?.count ?? result.items.count
            if slots < pageSize || !result.meta.hasNextPage { break }
            page += 1
        }
        return Array(items.prefix(limit))
    }

    /// Pages `first` through `last`, stopping early when the list has become shorter.
    static func range(
        from first: Int, through last: Int, fetch: @Sendable (_ page: Int) async throws -> ListPage<T>
    ) async throws -> [ListPage<T>] {
        var pages = [try await fetch(first)]
        while first + pages.count <= last, pages[pages.count - 1].meta.hasNextPage {
            pages.append(try await fetch(first + pages.count))
        }
        return pages
    }
}

extension ListPageMeta {
    /// Carries whole-set totals from an earlier page (typically page 1) when a later page was
    /// fetched with `includeTotals: false`.
    func preservingTotals(from source: ListPageMeta?) -> ListPageMeta {
        guard sums == nil, totalLabels == nil, incompleteSums == nil, let source,
            source.sums != nil || source.totalLabels != nil || source.incompleteSums != nil
        else { return self }
        return ListPageMeta(
            pageIndex: pageIndex,
            pageSize: pageSize,
            totalCount: totalCount,
            hasNextPage: hasNextPage,
            unresolvedCount: unresolvedCount,
            incompleteSums: source.incompleteSums,
            sums: source.sums,
            totalLabels: source.totalLabels,
            groups: groups,
            margins: margins,
            metrics: metrics,
            memberships: memberships,
            membershipCount: membershipCount,
            batches: batches
        )
    }
}

extension [ListPage<EntityRow>] {
    /// The rows in order. A row that moved between two page reads appears once.
    var uniqueRows: [EntityRow] {
        var ids: Set<String> = []
        return flatMap(\.items).filter { ids.insert($0.id).inserted }
    }
}

extension CubbyClient {
    /// Every row id of `descriptor` matching `filters`.
    public func listAllIDs(
        _ descriptor: EntityDescriptor, filters: EntityFilterState = EntityFilterState()
    ) async throws -> Set<String> {
        Set(
            try await ListPage.collectAll { page, size in
                try await list(descriptor, page: page, pageSize: size, filters: filters)
            }.map(\.id))
    }
}
