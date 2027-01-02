import Observation

/// One declared relation section on a detail screen: the target entity's list filtered against
/// the shown record through the section's filter descriptor. Wraps a `GenericEntityListModel` so
/// the section pages, filters and refreshes exactly like the target's own list.
@MainActor
@Observable
public final class RelationSectionModel: Identifiable {
    public let id: String
    public let title: String
    public let spec: RelationSectionSpec
    public let source: EntityDescriptor
    public let recordID: String
    public let target: EntityDescriptor
    /// Overview row limit declared on the owning `RecordPageSection`, used to preserve overflow
    /// (`lastKnownHasMore`) across filter reloads while `list.meta` is temporarily nil.
    public let overviewLimit: Int?
    /// The compiler-selected create intent's writable roster.
    public var createFields: [String]? { spec.plan.seed?.fields }
    public let list: GenericEntityListModel
    /// Whether this relation currently includes descendant records via `spec.plan.subtree`.
    public private(set) var includesDescendants = false
    /// Last direct (non-widened) total count, preserved while `includesDescendants` is on so
    /// descendant rows never overwrite the host record's own count.
    private var savedDirectCount: Int?
    /// Last known overflow state (whether rows exceeded `overviewLimit` or paged past page 1),
    /// preserved across in-flight filter reloads while `list.meta` is cleared to nil.
    public private(set) var lastKnownHasMore = false
    public private(set) var connectionEvidence: [String: ConnectedRecord] = [:]
    public private(set) var connectionError: String?
    private let client: CubbyClient
    private var connectionEvidenceGeneration = 0

    /// Creates a relation section from a resolved `RecordPageSection`.
    public convenience init?(
        pageSection: RecordPageSection,
        source: EntityDescriptor,
        recordID: String,
        client: CubbyClient
    ) {
        guard case .relation(let spec) = pageSection.body else { return nil }
        self.init(
            id: pageSection.id, title: pageSection.title, spec: spec,
            overviewLimit: pageSection.limit, source: source,
            recordID: recordID, client: client)
    }

    private init(
        id: String,
        title: String,
        spec: RelationSectionSpec,
        overviewLimit: Int?,
        source: EntityDescriptor,
        recordID: String,
        client: CubbyClient
    ) {
        let plan = spec.plan
        let target = EntityCatalog[plan.target]
        self.id = id
        self.title = title
        self.spec = spec
        self.overviewLimit = overviewLimit
        self.source = source
        self.recordID = recordID
        self.client = client
        self.target = target
        let sort = plan.sort.direction == .desc ? "-\(plan.sort.field)" : plan.sort.field
        var scope = EntityFilterState([plan.filterKey: [recordID]])
        if let subtree = plan.subtree { scope.set(["false"], for: subtree) }
        self.list = GenericEntityListModel(
            descriptor: target,
            client: client,
            // The overview and the full tab page through one list, so its first page always holds
            // every row the overview could draw.
            pageSize: max(plan.pageSize, overviewLimit.map(OverviewRows.readSize) ?? 0),
            sort: sort,
            filters: scope,
            view: .table,
            groupBy: plan.groupBy
        )
    }

    private func recordHasMoreFromMeta() {
        guard list.meta != nil else { return }
        let overflows = list.listedCount.map { OverviewRows.holds(overviewLimit, total: $0) } ?? false
        lastKnownHasMore = list.hasMore || overflows
    }

    /// The host record's own row count (excluding descendants). While `includesDescendants` is
    /// active, this stays at the last direct count rather than adopting the widened total.
    public var effectiveDirectCount: Int? {
        includesDescendants ? savedDirectCount : list.meta?.totalCount
    }

    /// Loads the first page, updates overflow tracking, and loads indirect connection evidence.
    public func loadInitial() async {
        await list.loadInitial()
        recordHasMoreFromMeta()
        await loadConnectionEvidence()
    }

    /// Refreshes the relation rows, connection evidence, and (while widened with descendants)
    /// re-reads the host record's own direct count via a one-row read.
    public func refresh() async {
        recordHasMoreFromMeta()
        await list.refresh()
        recordHasMoreFromMeta()
        await withDiscardingTaskGroup { group in
            group.addTask { await self.loadConnectionEvidence() }
            if includesDescendants {
                group.addTask { await self.refreshDirectCount() }
            }
        }
    }

    /// Re-reads the host record's own direct count (`subtree = false`) via a one-row read while
    /// widened. On failure, clears `savedDirectCount` to `nil` (unknown) rather than keeping a
    /// stale count on screen.
    public func refreshDirectCount() async {
        guard includesDescendants, let subtree = spec.plan.subtree else { return }
        var directFilters = EntityFilterState([spec.plan.filterKey: [recordID]])
        directFilters.set(["false"], for: subtree)
        do {
            let page = try await client.list(
                target, page: 1, pageSize: 1, filters: directFilters, includeTotals: false)
            try Task.checkCancellation()
            savedDirectCount =
                page.meta.totalCount ?? (page.meta.hasNextPage ? nil : page.items.count)
        } catch  where Task.isCancelled || error.isCancellation {
        } catch {
            savedDirectCount = nil
        }
    }

    /// Toggles `spec.plan.subtree` ("Include descendants") and reloads the relation rows.
    public func setIncludesDescendants(_ include: Bool) async {
        guard let subtree = spec.plan.subtree, include != includesDescendants else { return }
        recordHasMoreFromMeta()
        if include {
            savedDirectCount = list.meta?.totalCount ?? savedDirectCount
        }
        includesDescendants = include
        var next = list.filters
        next.set([include ? "true" : "false"], for: subtree)
        await list.apply(filters: next)
        recordHasMoreFromMeta()
        await loadConnectionEvidence()
    }

    /// The draft the section's create button opens the editor with.
    public var createPrefill: [String: JSONValue] {
        guard let seed = spec.plan.seed else { return [:] }
        let value: JSONValue =
            spec.plan.seedMultiple
            ? .array([.string(recordID)])
            : .string(recordID)
        return [seed.field: value]
    }

    /// Target fields already supplied by the enclosing parent record, so embedded relation rows
    /// do not repeat the parent record's name on every row.
    public var suppliedContextFields: Set<String> {
        var keys: Set<String> = [spec.plan.filterKey]
        if let seed = spec.plan.seed { keys.insert(seed.field) }
        for filter in target.filters
        where filter.columnId == spec.plan.filterKey || filter.urlKey == spec.plan.filterKey
            || filter.wire.names.contains(spec.plan.filterKey)
        {
            keys.insert(filter.columnId)
            for field in target.fields where field.columnId == filter.columnId {
                keys.insert(field.key)
            }
        }
        return keys
    }

    /// Only derived relation plans can link rows through intermediate records; direct plans never
    /// request or display connection paths.
    public var hasIndirectConnections: Bool { spec.plan.derived }

    /// The server's sum for the section's first host-additive money column, or nil when widened
    public struct RelationMoneySummary: Sendable, Equatable {
        public let value: Double
        public let kind: MoneySummaryKind

        public init(value: Double, kind: MoneySummaryKind) {
            self.value = value
            self.kind = kind
        }
    }

    /// The server's sum or average for the table's first summarized money column. Nil when widened
    /// with descendants, fewer than two rows match, or no summarized money column is present.
    public var moneySummary: RelationMoneySummary? {
        guard !includesDescendants,
            let meta = list.summaryMeta,
            (meta.totalCount ?? 0) >= 2,
            let sums = meta.sums
        else { return nil }
        return Self.relationMoneySummary(
            target: target,
            columns: spec.columns,
            backReferenceColumn: spec.plan.backReferenceColumn,
            sums: sums)
    }

    /// Numeric value of `moneySummary`, retained for callers that check only the figure.
    public var moneyTotal: Double? { moneySummary?.value }

    /// Heading count label (`"2"`, `"2 · $51"`, or `"2 · avg $1,175"`).
    public var headingCountText: String? { headingCountText(rowsHeld: false) }

    /// `headingCountText` beside rows that may not be all of them. The money covers every matching
    /// row, so it says so (`"40 · $51 for all"`) when the list below it holds some back.
    public func headingCountText(rowsHeld: Bool) -> String? {
        guard let count = effectiveDirectCount, count > 0 else { return nil }
        let label = ValueFormat.count(count)
        guard let summary = moneySummary else { return label }
        let formatted = ValueFormat.currency(summary.value) + (rowsHeld ? " for all" : "")
        return summary.kind == .avg
            ? "\(label) · avg \(formatted)"
            : "\(label) · \(formatted)"
    }

    /// Picks the first money column summarized for a host-scoped relation table and present
    /// in `sums`, matching web's `relationMoneyTotal` in `entity-relation-table.tsx`.
    nonisolated public static func relationMoneySummary(
        target: EntityDescriptor,
        columns: [String]?,
        backReferenceColumn: String?,
        sums: [String: Double]
    ) -> RelationMoneySummary? {
        let candidates: [FieldDescriptor]
        if let columns {
            candidates = columns.compactMap { id in
                target.fields.first { ($0.columnId ?? $0.key) == id || $0.key == id }
            }
        } else {
            candidates = target.fields
                .enumerated()
                .filter { _, field in
                    field.showInList
                        && (backReferenceColumn == nil
                            || (field.columnId ?? field.key) != backReferenceColumn)
                }
                .sorted { lhs, rhs in
                    let lo = lhs.element.listOrder ?? Int.max
                    let ro = rhs.element.listOrder ?? Int.max
                    return lo == ro ? lhs.offset < rhs.offset : lo < ro
                }
                .map(\.element)
        }
        for field in candidates where field.isMoney && field.resolvedMoneySummary != .none {
            let value = sums[field.columnId ?? field.key] ?? sums[field.key]
            if let value, value.isFinite {
                return RelationMoneySummary(value: value, kind: field.resolvedMoneySummary)
            }
        }
        return nil
    }

    nonisolated public static func relationMoneyTotal(
        target: EntityDescriptor,
        columns: [String]?,
        backReferenceColumn: String?,
        sums: [String: Double]
    ) -> Double? {
        relationMoneySummary(
            target: target,
            columns: columns,
            backReferenceColumn: backReferenceColumn,
            sums: sums)?.value
    }

    public func loadConnectionEvidence() async {
        connectionEvidenceGeneration += 1
        let generation = connectionEvidenceGeneration
        guard hasIndirectConnections else {
            connectionEvidence = [:]
            connectionError = nil
            return
        }
        let ids = list.rows.map(\.id)
        guard !ids.isEmpty else {
            connectionEvidence = [:]
            connectionError = nil
            return
        }
        do {
            var evidence: [String: ConnectedRecord] = [:]
            for start in stride(from: 0, to: ids.count, by: 50) {
                try Task.checkCancellation()
                guard generation == connectionEvidenceGeneration else { return }
                let page = try await client.connectedRecords(
                    source: EntityRef(entity: source.key, id: recordID),
                    viewKey: "relation:\(spec.relation)", limit: 50,
                    targetIDs: Array(ids[start..<min(start + 50, ids.count)])
                )
                guard generation == connectionEvidenceGeneration else { return }
                for item in page.items { evidence[item.target.entityId] = item }
            }
            guard generation == connectionEvidenceGeneration else { return }
            connectionEvidence = evidence
            connectionError = nil
        } catch  where error.isCancellation {
        } catch {
            guard generation == connectionEvidenceGeneration else { return }
            connectionError = error.userMessage
        }
    }

    /// Relation sections from `descriptor.presentation.page`.
    public static func pageSections(
        of descriptor: EntityDescriptor, recordID: String, client: CubbyClient
    ) -> [RelationSectionModel] {
        descriptor.presentation.page.sections.compactMap {
            RelationSectionModel(
                pageSection: $0, source: descriptor, recordID: recordID, client: client
            )
        }
    }
}
