import Observation

/// An injected page source for `GenericEntityListModel`, for surfaces whose rows come from
/// something other than the descriptor's declared list (scoped pickers, photo destination lanes,
/// relationship cursors). The model keeps one paginator — request generation,
/// cancellation, ID de-duplication, retry and error state — and the source only answers "page N".
///
/// Contract for `loadPage` / `searchPage`:
/// - `page` is 1-based. Return `ListPage.meta` with the page's `pageSize` and the source's total so
///   `hasMore` (`page * pageSize < totalCount`) is right. A cursor source (relationship pages)
///   maps page N to its offset and reports a total that keeps `hasMore` true until its cursor ends.
/// - Items already shown are dropped by `id`; a page that adds nothing still advances `page`, so a
///   lane policy above the model (photo recents skipping same-day rows) can call `loadNextPage()`
///   again while `hasMore` holds.
/// - A loader may ignore cancellation; a superseded result is discarded by generation.
/// - Eligibility, ranking and lane exclusion stay in the source or its owner, never the model.
///
/// `id` is the scope identity: `setSource(_:)` with an equal `id` is a no-op, so SwiftUI may
/// re-run a `.task` freely; a new `id` drops the old scope's rows and replays an active query.
public struct EntityListPageSource: Sendable {
    public typealias PageLoader = @Sendable (_ page: Int) async throws -> ListPage<EntityRow>

    public let id: any Hashable & Sendable
    public let loadPage: PageLoader
    /// Server-side search inside the same scope; nil when the surface has no query field.
    public let searchPage: EntityListSearchModel.PageLoader?

    public init(
        id: some Hashable & Sendable,
        loadPage: @escaping PageLoader,
        searchPage: EntityListSearchModel.PageLoader? = nil
    ) {
        self.id = id
        self.loadPage = loadPage
        self.searchPage = searchPage
    }
}

/// Unique synthetic IDs for folded Product group header and status rows so a folded header never
/// collides with its own leader's expanded member row (which keeps the real Product shortcode id).
public enum FoldedGroupRowID {
    private static let headerPrefix = "folded-group#header:"
    private static let statusPrefix = "folded-group#status:"

    public static func header(for leaderID: String) -> String {
        "\(headerPrefix)\(leaderID)"
    }

    public static func status(for leaderID: String) -> String {
        "\(statusPrefix)\(leaderID)"
    }

    public static func isRecordID(_ id: String) -> Bool {
        !id.hasPrefix(headerPrefix) && !id.hasPrefix(statusPrefix)
    }
}

/// One display line in a Product list or table when group folding is active.
/// Headers and status rows use synthetic `FoldedGroupRowID`s; expanded members and ordinary rows
/// keep their real Product shortcode `id`, guaranteeing unique identities across `List` and `Table`.
public enum FoldedProductListEntry: Identifiable, Equatable, Sendable {
    case foldedHeader(leader: EntityRow, fold: ProductGroupFold, expanded: Bool)
    case foldedStatus(leaderID: String, load: GenericEntityListModel.FoldedMembersLoad)
    case foldedMember(EntityRow)
    case row(EntityRow)

    public var id: String {
        switch self {
        case .foldedHeader(let leader, _, _): FoldedGroupRowID.header(for: leader.id)
        case .foldedStatus(let leaderID, _): FoldedGroupRowID.status(for: leaderID)
        case .foldedMember(let member): member.id
        case .row(let row): row.id
        }
    }

    /// Backing `EntityRow` for `SwiftUI.Table` (macOS) where every row carries an `EntityRow` value.
    public var tableRow: EntityRow {
        switch self {
        case .foldedHeader(let leader, _, _):
            EntityRow(
                id: id, title: leader.title, subtitle: leader.subtitle,
                imageURL: leader.imageURL, raw: leader.raw)
        case .foldedStatus:
            EntityRow(id: id, title: "", subtitle: nil, imageURL: nil, raw: .object([:]))
        case .foldedMember(let member):
            member
        case .row(let row):
            row
        }
    }
}

/// Drives a generic entity list for one `EntityDescriptor`. The model owns the complete
/// accumulated result so pagination cannot be lost when a view is recreated or adapted, the
/// active filters (keyed by wire name), the selected declared view, and — when that view is the
/// timeline — the timeline payload for the same filters. Pages come from the descriptor's
/// declared list route unless the host injects an `EntityListPageSource`.
@MainActor
@Observable
public final class GenericEntityListModel {
    public enum Phase: Equatable {
        case idle
        case loading
        case loaded
        case unavailable(String)
        case failed(String)
    }

    public enum Activity: Equatable {
        case idle
        case loadingInitial
        case refreshing
        case loadingNextPage
    }

    public enum FoldedMembersLoad: Equatable, Sendable {
        case loading
        case loaded([EntityRow])
        case failed(String)
    }

    public let descriptor: EntityDescriptor
    private var coreRows: [EntityRow] = [] {
        didSet { sectionsRevision &+= 1 }
    }
    public var rows: [EntityRow] { coreRows }
    public private(set) var meta: ListPageMeta? {
        didSet { sectionsRevision &+= 1 }
    }
    public private(set) var phase: Phase = .idle
    public private(set) var activity: Activity = .idle
    public private(set) var page = 1
    public private(set) var initialError: String?
    public private(set) var refreshError: String?
    public private(set) var nextPageError: String?
    /// The active filters; `apply(filters:)` replaces them and restarts from page 1.
    public private(set) var filters: EntityFilterState
    /// Server order for the complete result, shared by base and search pagination.
    public private(set) var sort: String?
    public private(set) var resultMembership: ListResultMembership = .known

    public var canSelectResultMembership: Bool {
        guard source == nil, view == .table || view == .shelf else { return false }
        switch descriptor.key.nativeReadKind {
        case .kernel: return true
        default: return false
        }
    }
    /// The selected declared view; `select(view:)` loads the timeline when it is `.timeline`.
    public private(set) var view: ListView {
        didSet { sectionsRevision &+= 1 }
    }
    public private(set) var groupDimensions: [ListGroupDimension] = [] {
        didSet {
            sectionsRevision &+= 1
            if groupDimensions != oldValue { collapsedSections = [] }
        }
    }
    /// Collapsed sections by `EntityListSection.path`, kept until the grouping changes.
    public private(set) var collapsedSections: Set<[String]> = []
    /// The existing native menu edits the opening dimension; supplied views retain the full path.
    public var groupBy: String? { groupDimensions.first?.key }
    public var groupLevel: Int? { groupDimensions.first?.level }
    private var memberships: [(id: String, path: [String])] = [] {
        didSet { sectionsRevision &+= 1 }
    }
    /// Whether a `list.tree` entity reads its rows nested under their parent.
    public private(set) var nested: Bool {
        didSet { sectionsRevision &+= 1 }
    }
    /// The first roots page's folded batches (`meta.batches`).
    public private(set) var rootBatches: [ListBatch] = [] {
        didSet { sectionsRevision &+= 1 }
    }
    /// Bumped by every input of `sections`. Reading it registers the observation a cached read
    /// would otherwise skip; the cache rebuilds only when it (or the search state) moves.
    private var sectionsRevision = 0
    @ObservationIgnored private var sectionsCache:
        (revision: Int, searching: Bool, sections: [EntityListSection]?)?
    /// Expanded record and batch nodes, kept across refreshes while they still exist.
    public internal(set) var expandedNodes: Set<String> = []
    var branches: [String: EntityTreeBranch] = [:]
    var treeGeneration = 0
    @ObservationIgnored var pendingBranchChanges: [String: RowChange] = [:]
    @ObservationIgnored var branchRereadTasks: [String: Task<Void, Never>] = [:]
    /// Expanded folded Product group leaders (by leader shortcode) and their lazy-loaded members.
    public private(set) var expandedFoldedGroupIDs: Set<String> = []
    public private(set) var foldedGroupMembers: [String: FoldedMembersLoad] = [:]
    private var foldedGroupGeneration = 0
    @ObservationIgnored private var pendingFoldedGroupChanges: [String: RowChange] = [:]
    @ObservationIgnored private var rereadingFoldedGroupIDs: Set<String> = []
    @ObservationIgnored private var foldedGroupRereadTasks: [String: Task<Void, Never>] = [:]
    public private(set) var timeline: EntityTimelineOut?
    public private(set) var timelineError: String?
    public private(set) var isLoadingTimeline = false

    /// Optional rich search state supplied by the host when the entity declares a primary search
    /// wire. Keeping it separate from the base list preserves loaded pages, selection, and the
    /// selected cards/timeline view while a query is active.
    public private(set) var searchModel: EntityListSearchModel?

    public var isSearching: Bool { !(searchModel?.query.isEmpty ?? true) }

    public var hasMore: Bool {
        guard let meta else { return false }
        return meta.hasNextPage
    }

    /// The last loaded totals, held through a reload of the same query so the summary row never
    /// drops out and shifts the list. A changed query or a failed refresh clears them.
    public var summaryMeta: ListPageMeta? { refreshError == nil ? meta : nil }

    public var views: [ListView] { descriptor.presentation.listViews }

    /// The grouping and filter key `presentation.state` compiles.
    public static let phaseGroupingKey = "phase"

    /// The grouping a list opens with: by phase (Needs you, Active, Recently finished) where the
    /// entity declares `presentation.state`, else none.
    public static func defaultGroupDimensions(_ descriptor: EntityDescriptor) -> [ListGroupDimension] {
        descriptor.presentation.recordState != nil && descriptor.groupChoice(phaseGroupingKey) != nil
            ? [.init(key: phaseGroupingKey)] : []
    }

    /// Whether the declared list reads the tree scope now: a `list.tree` entity, nested, on its
    /// own declared route, outside search and the timeline.
    public var nests: Bool {
        source == nil && descriptor.presentation.listTree != nil && nested && !isSearching
            && view != .timeline
    }

    /// Whether this list opts into server-side Product group folding. Injected sources (pickers,
    /// photo destination lanes, relation lists), search, non-table views, and grouped lists stay flat.
    public var foldsProductGroups: Bool {
        source == nil && descriptor.key == .product && !isSearching && view == .table
            && groupDimensions.isEmpty
    }

    /// Expands or collapses a folded Product group header row, lazily loading its members under
    /// the active filters, sort, and membership mode.
    public func toggleFoldedGroup(leaderID: String) async {
        if expandedFoldedGroupIDs.remove(leaderID) != nil { return }
        expandedFoldedGroupIDs.insert(leaderID)
        if case .loaded(let members) = foldedGroupMembers[leaderID] {
            if let pending = pendingFoldedGroupChanges.removeValue(forKey: leaderID),
                pending.matches(members), !rereadingFoldedGroupIDs.contains(leaderID)
            {
                startFoldedGroupReread(leaderID: leaderID)
            }
            return
        }
        await fetchFoldedGroupMembers(leaderID: leaderID)
    }

    /// Retries loading a folded Product group whose member read failed.
    public func retryFoldedGroup(leaderID: String) async {
        expandedFoldedGroupIDs.insert(leaderID)
        await fetchFoldedGroupMembers(leaderID: leaderID)
    }

    /// Loaded member rows for an expanded folded group leader, or empty if closed/loading/failed.
    public func expandedMembers(for leaderID: String) -> [EntityRow] {
        guard expandedFoldedGroupIDs.contains(leaderID),
            case .loaded(let members) = foldedGroupMembers[leaderID]
        else { return [] }
        return members
    }

    /// Flattens `rows` into display entries with strictly unique IDs: folded leaders become
    /// `.foldedHeader` (with synthetic `FoldedGroupRowID.header`), followed when expanded by
    /// `.foldedStatus` or `.foldedMember` (keeping the real Product shortcode id).
    public func foldedDisplayEntries(for rows: [EntityRow]) -> [FoldedProductListEntry] {
        guard foldsProductGroups else { return rows.map(FoldedProductListEntry.row) }
        var entries: [FoldedProductListEntry] = []
        for row in rows {
            if let fold = row.groupFold {
                let isExpanded = expandedFoldedGroupIDs.contains(row.id)
                entries.append(.foldedHeader(leader: row, fold: fold, expanded: isExpanded))
                if isExpanded {
                    switch foldedGroupMembers[row.id] {
                    case .loaded(let members):
                        entries.append(contentsOf: members.map(FoldedProductListEntry.foldedMember))
                    case .failed(let message):
                        entries.append(.foldedStatus(leaderID: row.id, load: .failed(message)))
                    case .loading, nil:
                        entries.append(.foldedStatus(leaderID: row.id, load: .loading))
                    }
                }
            } else {
                entries.append(.row(row))
            }
        }
        return entries
    }

    /// Selectable record rows corresponding to `rows`: folded headers are excluded, while expanded
    /// member rows are included so bulk selection, copy, context menus, and the inspector reach them.
    public func selectableRows(in rows: [EntityRow]) -> [EntityRow] {
        guard foldsProductGroups else { return rows }
        var selectable: [EntityRow] = []
        for row in rows {
            if row.groupFold != nil {
                selectable.append(contentsOf: expandedMembers(for: row.id))
            } else {
                selectable.append(row)
            }
        }
        return selectable
    }

    private func fetchFoldedGroupMembers(leaderID: String) async {
        foldedGroupMembers[leaderID] = .loading
        let generation = foldedGroupGeneration
        let client = client
        let descriptor = descriptor
        let sort = sort
        let filters = filters
        let resultMembership = resultMembership
        do {
            let result = try await client.list(
                descriptor, page: 1, pageSize: 100, sort: sort, filters: filters,
                resultMembership: resultMembership, foldGroupLeaderId: leaderID)
            guard generation == foldedGroupGeneration else { return }
            foldedGroupMembers[leaderID] = .loaded(result.items)
            drainPendingFoldedGroupChange(leaderID: leaderID)
        } catch is CancellationError {
            // Clear stuck `.loading` when cancelled under the same generation so the group can load again.
            if generation == foldedGroupGeneration {
                pendingFoldedGroupChanges.removeValue(forKey: leaderID)
                if foldedGroupMembers[leaderID] == .loading {
                    foldedGroupMembers.removeValue(forKey: leaderID)
                    expandedFoldedGroupIDs.remove(leaderID)
                }
            }
        } catch {
            guard generation == foldedGroupGeneration else { return }
            pendingFoldedGroupChanges.removeValue(forKey: leaderID)
            foldedGroupMembers[leaderID] = .failed(error.userMessage)
        }
    }

    private func rereadFoldedGroupMembers(leaderID: String, generation: Int) async -> Bool {
        rereadingFoldedGroupIDs.insert(leaderID)
        defer {
            if generation == foldedGroupGeneration {
                rereadingFoldedGroupIDs.remove(leaderID)
            }
        }
        let client = client
        let descriptor = descriptor
        let sort = sort
        let filters = filters
        let resultMembership = resultMembership
        do {
            let result = try await client.list(
                descriptor, page: 1, pageSize: 100, sort: sort, filters: filters,
                resultMembership: resultMembership, foldGroupLeaderId: leaderID)
            guard generation == foldedGroupGeneration, !Task.isCancelled else { return false }
            foldedGroupMembers[leaderID] = .loaded(result.items)
            return true
        } catch {
            if generation == foldedGroupGeneration {
                pendingFoldedGroupChanges.removeValue(forKey: leaderID)
            }
            return false
        }
    }

    private func receiveFoldedGroupChange(_ change: RowChange) {
        for (leaderID, load) in foldedGroupMembers {
            if load == .loading || rereadingFoldedGroupIDs.contains(leaderID)
                || foldedGroupRereadTasks[leaderID] != nil
            {
                mergePendingFoldedGroupChange(change, for: leaderID)
                continue
            }
            guard case .loaded(let members) = load, change.matches(members) else { continue }
            if isSearching || !expandedFoldedGroupIDs.contains(leaderID) {
                pendingFoldedGroupChanges[leaderID] = .all
                continue
            }
            startFoldedGroupReread(leaderID: leaderID)
        }
    }

    private func mergePendingFoldedGroupChange(_ change: RowChange, for leaderID: String) {
        if pendingFoldedGroupChanges[leaderID] == nil {
            pendingFoldedGroupChanges[leaderID] = change
        } else {
            pendingFoldedGroupChanges[leaderID]?.merge(change)
        }
    }

    private func drainPendingFoldedGroupChange(leaderID: String) {
        guard foldedGroupRereadTasks[leaderID] == nil, !rereadingFoldedGroupIDs.contains(leaderID),
            case .loaded(let members) = foldedGroupMembers[leaderID],
            let change = pendingFoldedGroupChanges.removeValue(forKey: leaderID)
        else { return }
        guard change.matches(members) else { return }
        if isSearching || !expandedFoldedGroupIDs.contains(leaderID) {
            pendingFoldedGroupChanges[leaderID] = .all
            return
        }
        startFoldedGroupReread(leaderID: leaderID)
    }

    private func drainPendingFoldedGroupChanges() {
        for leaderID in Array(pendingFoldedGroupChanges.keys) {
            drainPendingFoldedGroupChange(leaderID: leaderID)
        }
    }

    private func startFoldedGroupReread(leaderID: String) {
        guard foldedGroupRereadTasks[leaderID] == nil, !isSearching,
            expandedFoldedGroupIDs.contains(leaderID)
        else { return }
        let generation = foldedGroupGeneration
        foldedGroupRereadTasks[leaderID] = Task { [weak self] in
            guard let self else { return }
            defer { self.foldedGroupRereadTasks.removeValue(forKey: leaderID) }
            while !Task.isCancelled, self.foldedGroupGeneration == generation,
                !self.isSearching, self.expandedFoldedGroupIDs.contains(leaderID)
            {
                let succeeded = await self.rereadFoldedGroupMembers(
                    leaderID: leaderID, generation: generation)
                guard !Task.isCancelled, self.foldedGroupGeneration == generation else { return }
                guard succeeded else { return }
                guard let next = self.pendingFoldedGroupChanges.removeValue(forKey: leaderID),
                    case .loaded(let members) = self.foldedGroupMembers[leaderID]
                else { return }
                guard next.matches(members) else { return }
                if self.isSearching || !self.expandedFoldedGroupIDs.contains(leaderID) {
                    self.pendingFoldedGroupChanges[leaderID] = .all
                    return
                }
            }
        }
    }

    private func cancelFoldedGroupRereads() {
        for task in foldedGroupRereadTasks.values { task.cancel() }
        foldedGroupRereadTasks = [:]
        rereadingFoldedGroupIDs = []
        pendingFoldedGroupChanges = [:]
    }

    private func reloadExpandedFoldedGroups(generation: Int) async {
        let leaders = Array(expandedFoldedGroupIDs)
        guard !leaders.isEmpty else { return }
        for leaderID in leaders {
            rereadingFoldedGroupIDs.insert(leaderID)
            if case .loaded = foldedGroupMembers[leaderID] { continue }
            foldedGroupMembers[leaderID] = .loading
        }
        let foldGen = foldedGroupGeneration
        let client = client
        let descriptor = descriptor
        let sort = sort
        let filters = filters
        let resultMembership = resultMembership
        await withTaskGroup(of: (String, Result<[EntityRow], Error>).self) { group in
            for leaderID in leaders {
                group.addTask {
                    do {
                        let result = try await client.list(
                            descriptor, page: 1, pageSize: 100, sort: sort, filters: filters,
                            resultMembership: resultMembership, foldGroupLeaderId: leaderID)
                        return (leaderID, .success(result.items))
                    } catch {
                        return (leaderID, .failure(error))
                    }
                }
            }
            for await (leaderID, outcome) in group {
                guard generation == requestGeneration, foldGen == foldedGroupGeneration else { continue }
                rereadingFoldedGroupIDs.remove(leaderID)
                switch outcome {
                case .success(let items):
                    foldedGroupMembers[leaderID] = .loaded(items)
                    drainPendingFoldedGroupChange(leaderID: leaderID)
                case .failure(is CancellationError):
                    pendingFoldedGroupChanges.removeValue(forKey: leaderID)
                    if foldedGroupMembers[leaderID] == .loading {
                        foldedGroupMembers.removeValue(forKey: leaderID)
                        expandedFoldedGroupIDs.remove(leaderID)
                    }
                case .failure(let error):
                    pendingFoldedGroupChanges.removeValue(forKey: leaderID)
                    foldedGroupMembers[leaderID] = .failed(error.userMessage)
                }
            }
        }
        if foldGen == foldedGroupGeneration {
            for leaderID in leaders { rereadingFoldedGroupIDs.remove(leaderID) }
        }
    }

    private func resetFoldedGroups() {
        foldedGroupGeneration += 1
        cancelFoldedGroupRereads()
        expandedFoldedGroupIDs = []
        foldedGroupMembers = [:]
    }

    /// Whether the tree folds automatic siblings into batch rows: a declared `list.tree.batch`,
    /// ungrouped or grouped by phase or by the batch's own `by` field.
    var foldsBatches: Bool {
        guard let batchBy = descriptor.presentation.listTree?.batchBy else { return false }
        guard groupByUnavailableReason == nil, let dimension = groupDimensions.first else { return true }
        return groupDimensions.count == 1
            && (dimension.key == Self.phaseGroupingKey || dimension.key == batchBy)
    }

    /// Nests or flattens a `list.tree` list and reloads it.
    public func apply(nested newNested: Bool) async {
        guard descriptor.presentation.listTree?.toggle == true, newNested != nested else { return }
        nested = newNested
        expandedNodes = []
        await refreshQuery()
    }

    /// Why the list cannot group right now, shown on every Group by choice: Timeline is already
    /// arranged by date, and search results are ranked by match. `groupBy` is kept and returns
    /// when the reason clears.
    public var groupByUnavailableReason: String? {
        if view == .timeline { return "Timeline is already arranged by date." }
        if isSearching { return "Search results are ordered by match." }
        return nil
    }

    /// The active Group by choice, nil while `groupByUnavailableReason` applies.
    public var groupChoice: GroupChoice? {
        groupByUnavailableReason == nil ? descriptor.groupChoice(groupBy) : nil
    }

    /// The level the request groups at: `groupLevel` when the active choice offers it.
    public var activeGroupLevel: Int? {
        guard let choice = groupChoice, let groupLevel, groupLevel <= choice.levels else { return nil }
        return groupLevel
    }

    /// Why the list cannot group at a level right now, shown under the level choices: the
    /// reason Group by is unavailable, no Group by choice, or the choice's declared reason.
    public var groupLevelUnavailableReason: String? {
        if let reason = groupByUnavailableReason { return reason }
        guard let choice = groupChoice else { return "Group by a field first." }
        return choice.levelReason
    }

    /// The loaded base rows in the server's sections, or nil when the list is not grouped. Built
    /// once per loaded page (or grouping change), not once per read: a grouped list body reads
    /// it for every section header, collapse check and action.
    public var sections: [EntityListSection]? {
        let revision = sectionsRevision
        let searching = isSearching
        if let cache = sectionsCache, cache.revision == revision, cache.searching == searching {
            return cache.sections
        }
        let built = buildSections()
        sectionsCache = (revision, searching, built)
        return built
    }

    private func buildSections() -> [EntityListSection]? {
        guard groupChoice != nil, let groups = meta?.groups else { return nil }
        let batchKeys = Set(
            rootBatches(in: nil).compactMap { batch in
                groupDimensions.first.flatMap { batchSectionKey(batch, dimension: $0) }
            })
        return EntityListSection.sections(
            rows: rows, keeping: batchKeys,
            groups: groups.map {
                (key: $0.key, path: $0.path, label: $0.label, count: $0.count, subtree: $0.subtree ?? false)
            }, memberships: memberships,
            sums: Dictionary(
                groups.map { group in (group.path, (group.metrics ?? [:]).compactMapValues(\.sum)) },
                uniquingKeysWith: { first, _ in first }))
    }

    public func isCollapsed(_ section: EntityListSection) -> Bool {
        collapsedSections.contains(section.path)
    }

    /// True when any ancestor group header above `section` is collapsed.
    public func isHiddenByAncestor(_ section: EntityListSection) -> Bool {
        guard section.path.count > 1 else { return false }
        for length in 1..<section.path.count {
            if collapsedSections.contains(Array(section.path.prefix(length))) {
                return true
            }
        }
        return false
    }

    /// Sections currently visible after parent-group collapses.
    public var visibleSections: [EntityListSection]? {
        sections?.filter { !isHiddenByAncestor($0) }
    }

    /// Collapses or expands a section. Only its rows (or descendant sections) are hidden: the
    /// loaded pages, the section's count and the query stay as they are.
    public func toggle(section: EntityListSection) {
        if collapsedSections.remove(section.path) == nil { collapsedSections.insert(section.path) }
    }

    /// The loaded record ids that collapsing hides: those no expanded section also shows.
    public var collapsedRowIDs: Set<String> {
        guard !collapsedSections.isEmpty, let sections else { return [] }
        var hidden = Set<String>()
        var shown = Set<String>()
        for section in sections where !section.isParentGroup {
            let ids =
                nests
                ? treeNodes(roots: section.rows, batches: rootBatches(in: section)).map(\.id)
                : section.rows.map(\.id)
            if isCollapsed(section) || isHiddenByAncestor(section) {
                hidden.formUnion(ids)
            } else {
                shown.formUnion(ids)
            }
        }
        return hidden.subtracting(shown)
    }

    public var activeSavedView: SavedView? {
        descriptor.presentation.savedViews.first { savedView in
            filters == savedView.filterState && sort == savedView.sortParameter
        }
    }

    private let client: CubbyClient
    private let pageSize: Int
    private let searchDebounceNanoseconds: UInt64
    private var source: EntityListPageSource? {
        didSet { sectionsRevision &+= 1 }
    }
    private var requestGeneration = 0
    /// Owns both the load and response application, so joiners resume only after rows and page
    /// state have advanced. A caller's cancellation never cancels a still-wanted page.
    private var requestTask: Task<Bool, Never>?
    @ObservationIgnored private var pendingBaseChange: RowChange?
    @ObservationIgnored private var baseRereadTask: Task<Void, Never>?
    private var hasLoaded = false
    private var timelineGeneration = 0

    public init(
        descriptor: EntityDescriptor,
        client: CubbyClient,
        pageSize: Int = 50,
        sort: String? = nil,
        filters: EntityFilterState = EntityFilterState(),
        view: ListView? = nil,
        groupBy: String? = nil,
        groupLevel: Int? = nil,
        groupDimensions: [ListGroupDimension]? = nil,
        nested: Bool? = nil,
        searchLoader: EntityListSearchModel.PageLoader? = nil,
        searchDebounceNanoseconds: UInt64 = 250_000_000
    ) {
        self.descriptor = descriptor
        self.client = client
        self.pageSize = pageSize
        self.sort = sort
        self.searchDebounceNanoseconds = searchDebounceNanoseconds
        self.filters = filters
        let selectedView = view ?? descriptor.presentation.listViews.first ?? .table
        self.view = selectedView
        self.nested =
            descriptor.presentation.listTree.map { !$0.toggle || (nested ?? $0.defaultNested) } ?? false
        if let groupDimensions {
            self.groupDimensions = groupDimensions
        } else if let key = descriptor.groupChoice(groupBy)?.id {
            self.groupDimensions = [.init(key: key, level: groupLevel)]
        } else {
            self.groupDimensions = Self.defaultGroupDimensions(descriptor)
        }
        self.searchModel =
            searchLoader.map {
                EntityListSearchModel(
                    debounceNanoseconds: searchDebounceNanoseconds, loader: $0)
            }
            ?? descriptor.primarySearch.map { _ in
                EntityListSearchModel(
                    debounceNanoseconds: searchDebounceNanoseconds,
                    loader: Self.searchLoader(
                        descriptor: descriptor, client: client, filters: filters,
                        pageSize: pageSize, sort: sort, resultMembership: resultMembership))
            }
        bindSearchModel()
    }

    /// A list whose pages come from `source`; see `EntityListPageSource` for the contract. The
    /// declared filters, sort, page size and timeline do not apply to an injected source.
    public init(
        descriptor: EntityDescriptor,
        client: CubbyClient,
        source: EntityListPageSource,
        view: ListView = .table,
        searchDebounceNanoseconds: UInt64 = 250_000_000
    ) {
        self.descriptor = descriptor
        self.client = client
        self.pageSize = 50
        self.sort = nil
        self.searchDebounceNanoseconds = searchDebounceNanoseconds
        self.filters = EntityFilterState()
        self.view = view
        self.nested = false
        self.groupDimensions = []
        self.source = source
        self.searchModel = source.searchPage.map {
            EntityListSearchModel(debounceNanoseconds: searchDebounceNanoseconds, loader: $0)
        }
        bindSearchModel()
    }

    private func bindSearchModel() {
        searchModel?.onSearchCleared = { [weak self] in
            self?.handleSearchCleared()
        }
    }

    /// Replaces the injected source when its scope identity changes. The old scope's rows,
    /// totals and in-flight pages are discarded (a chooser tap must never land on a row from the
    /// previous scope); an active query is kept and replayed against the new source.
    public func setSource(_ newSource: EntityListPageSource) async {
        guard source.map({ AnyHashable($0.id) != AnyHashable(newSource.id) }) ?? true else { return }
        source = newSource
        cancelRequest()
        coreRows = []
        meta = nil
        page = 1
        hasLoaded = false
        // A timeline describes the declared filters, never an injected scope: drop a loaded one
        // and let a pending response fail its generation check.
        timelineGeneration += 1
        timeline = nil
        timelineError = nil
        isLoadingTimeline = false
        if let searchPage = newSource.searchPage, let searchModel {
            searchModel.setLoader(searchPage, discardingRows: true)
        } else {
            let query = searchModel?.query ?? ""
            searchModel?.clear()
            searchModel = newSource.searchPage.map {
                EntityListSearchModel(debounceNanoseconds: searchDebounceNanoseconds, loader: $0)
            }
            bindSearchModel()
            searchModel?.setQuery(query)
        }
        _ = await loadFirstPage(as: .loadingInitial)
    }

    /// Loads the first page once. A failed initial request can be retried, while a successfully
    /// loaded model remains stable when SwiftUI starts the same task again. An in-flight refresh
    /// is joined before returning, so callers evaluate its replacement rows rather than the cache.
    public func loadInitial() async {
        if activity == .loadingInitial || activity == .refreshing, let requestTask {
            _ = await requestTask.value
            return
        }
        guard !hasLoaded else { return }
        _ = await loadFirstPage(as: .loadingInitial)
        if view == .timeline { await loadTimeline() }
    }

    /// Kept with the rows, which can outlive the screen that shows them.
    @ObservationIgnored public let catchUp = ScreenCatchUp()

    /// Evaluates a row change independently for every projection (base list, expanded tree
    /// branches, folded product groups, and search). Projections with a read in flight keep the
    /// change pending until that read finishes; base-side projections hidden behind an active
    /// search wait until the search is cleared.
    public func receiveChange(_ change: RowChange) {
        let baseStarted = receiveBaseChange(change)
        if !baseStarted {
            receiveBranchChange(change)
            receiveFoldedGroupChange(change)
        }
        searchModel?.receiveChange(change)
    }

    /// Refreshes whichever projection is on screen. While searching, the base list waits until
    /// search is cleared so folding, grouping and nesting are not flattened.
    public func refreshVisible() async {
        if isSearching {
            if hasLoaded || activity != .idle {
                mergePendingBaseChange(.all)
            }
            await searchModel?.refresh()
        } else {
            await refresh()
        }
    }

    var hasActiveRereads: Bool {
        baseRereadTask != nil || !branchRereadTasks.isEmpty || !foldedGroupRereadTasks.isEmpty
            || searchModel?.hasActiveReread == true
    }

    func rereadsSettled() async {
        while !Task.isCancelled {
            if let baseRereadTask {
                await baseRereadTask.waitUnlessCancelled()
                continue
            }
            if let branchTask = branchRereadTasks.values.first {
                await branchTask.waitUnlessCancelled()
                continue
            }
            if let foldTask = foldedGroupRereadTasks.values.first {
                await foldTask.waitUnlessCancelled()
                continue
            }
            if let searchModel, searchModel.hasActiveReread {
                await searchModel.settled()
                continue
            }
            return
        }
    }

    /// Replaces the accumulated result with a fresh first page. Existing rows remain visible
    /// while the request is running and if it fails.
    public func refresh() async {
        cancelBaseReread()
        _ = await loadFirstPage(as: rows.isEmpty && !hasLoaded ? .loadingInitial : .refreshing)
        if view == .timeline { await loadTimeline() }
    }

    /// Replaces the filters and restarts from page 1 (and reloads the timeline when shown).
    public func apply(filters newFilters: EntityFilterState) async {
        guard newFilters != filters else { return }
        filters = newFilters
        await refreshQuery()
    }

    /// Ends a visit to a list the host keeps: one that opens on Mine goes back to it, so Everyone
    /// lasts only while the list is open. Other filters, search, sort, view and grouping stay.
    /// The other scope's rows are dropped, and `loadInitial` reads the new ones on reopening.
    /// Returns whether it went back.
    @discardableResult
    public func endVisit() -> Bool {
        guard source == nil else { return false }
        let reopened = descriptor.reopeningOnMine(filters)
        guard reopened != filters else { return false }
        filters = reopened
        cancelRequest()
        resetFoldedGroups()
        coreRows = []
        meta = nil
        page = 1
        hasLoaded = false
        phase = .idle
        refreshError = nil
        nextPageError = nil
        timelineGeneration += 1
        timeline = nil
        timelineError = nil
        isLoadingTimeline = false
        searchModel?.setLoader(
            Self.searchLoader(
                descriptor: descriptor, client: client, filters: filters,
                pageSize: pageSize, sort: sort, resultMembership: resultMembership),
            discardingRows: true)
        return true
    }

    /// Keeps filters intact while selecting known matches or unresolved candidates.
    public func apply(resultMembership newMembership: ListResultMembership) async {
        guard canSelectResultMembership, newMembership != resultMembership,
            newMembership == .known || newMembership == .unresolved
        else { return }
        resultMembership = newMembership
        await refreshQuery()
    }

    /// Apply filters, ordering and grouping together so a saved view never sends an
    /// intermediate scope. A saved view without a grouping keeps the entity's default grouping.
    public func apply(savedView: SavedView) async {
        guard source == nil else { return }
        let newFilters = savedView.filterState
        let newSort = savedView.sortParameter
        let newDimensions =
            savedView.groupBy.isEmpty ? Self.defaultGroupDimensions(descriptor) : savedView.groupBy
        // The view mode is not part of active-view matching (`activeSavedView`): switching it
        // never changes the query, so it must not depend on whether the query changed.
        if let newView = savedView.listView(in: descriptor) { await select(view: newView) }
        guard
            filters != newFilters || sort != newSort || groupDimensions != newDimensions
        else { return }
        filters = newFilters
        sort = newSort
        groupDimensions = newDimensions
        await refreshQuery()
    }

    /// The most dimensions one grouping stacks (`listGroupByDimensionsSchema`).
    public static let maxGroupDimensions = 3

    /// Groups the declared list by a `model.grouping` choice, or flattens it with nil. A choice
    /// with a reason it cannot group is ignored. A date choice opens on months, as web does.
    public func apply(groupBy newGroupBy: String?) async {
        guard source == nil else { return }
        let resolved = descriptor.groupChoice(newGroupBy)?.id
        guard resolved == newGroupBy else { return }
        if let current = groupDimensions.first,
            resolved.map(descriptor.groupMenuKey) == descriptor.groupMenuKey(current.key)
        {
            await apply(groupDimensions: [current])
            return
        }
        await apply(groupDimensions: resolved.map { [openingDimension($0)] } ?? [])
    }

    /// Replaces the whole grouping: up to `maxGroupDimensions` distinct choices the list can group
    /// by, in order, each keeping only a level or bucket its choice offers. A dimension that
    /// cannot group is dropped.
    public func apply(groupDimensions newDimensions: [ListGroupDimension]) async {
        guard source == nil else { return }
        var seen = Set<String>()
        let valid = newDimensions.compactMap { dimension -> ListGroupDimension? in
            guard let choice = descriptor.groupChoice(dimension.key),
                seen.insert(descriptor.groupMenuKey(choice.id)).inserted
            else { return nil }
            let level = dimension.level.flatMap { $0 >= 1 && $0 <= choice.levels ? $0 : nil }
            let bucket = dimension.bucket.flatMap { choice.buckets.contains($0) ? $0 : nil }
            return .init(key: choice.id, level: level, bucket: bucket)
        }
        let next = Array(valid.prefix(Self.maxGroupDimensions))
        guard next != groupDimensions else { return }
        groupDimensions = next
        await refreshQuery()
    }

    /// Stacks `key` under the current grouping ("Then by"), while fewer than
    /// `maxGroupDimensions` dimensions group and `key` is not one of them.
    public func addGroupDimension(_ key: String) async {
        let menuKey = descriptor.groupMenuKey(key)
        guard descriptor.groupChoice(key) != nil,
            groupDimensions.count < Self.maxGroupDimensions,
            !groupDimensions.contains(where: { descriptor.groupMenuKey($0.key) == menuKey })
        else { return }
        await apply(groupDimensions: groupDimensions + [openingDimension(key)])
    }

    /// Drops the dimension at `index`; the ones below it move up.
    public func removeGroupDimension(at index: Int) async {
        guard groupDimensions.indices.contains(index) else { return }
        var next = groupDimensions
        next.remove(at: index)
        await apply(groupDimensions: next)
    }

    /// Moves the dimension at `index` to `destination`, reordering the grouping hierarchy.
    public func moveGroupDimension(at index: Int, to destination: Int) async {
        guard groupDimensions.indices.contains(index), groupDimensions.indices.contains(destination),
            index != destination
        else { return }
        var next = groupDimensions
        next.insert(next.remove(at: index), at: destination)
        await apply(groupDimensions: next)
    }

    /// Groups each row under its ancestor at `level` (1 = top), or by the exact value with nil,
    /// for the dimension at `index`. A level its choice does not offer is ignored.
    public func apply(groupLevel level: Int?, at index: Int = 0) async {
        guard source == nil, groupByUnavailableReason == nil, groupDimensions.indices.contains(index),
            let choice = descriptor.groupChoice(groupDimensions[index].key),
            level != groupDimensions[index].level
        else { return }
        if let level, !(1...max(1, choice.levels)).contains(level) || choice.levels == 0 { return }
        let dimension = groupDimensions[index]
        groupDimensions[index] = .init(key: dimension.key, level: level, bucket: dimension.bucket)
        await refreshQuery()
    }

    /// Groups the date dimension at `index` by calendar `bucket` (day, week, month, quarter, year).
    /// A bucket its choice does not offer is ignored.
    public func apply(groupBucket bucket: String, at index: Int = 0) async {
        guard source == nil, groupByUnavailableReason == nil, groupDimensions.indices.contains(index),
            let choice = descriptor.groupChoice(groupDimensions[index].key),
            choice.buckets.contains(bucket), bucket != groupDimensions[index].bucket
        else { return }
        let dimension = groupDimensions[index]
        groupDimensions[index] = .init(key: dimension.key, level: dimension.level, bucket: bucket)
        await refreshQuery()
    }

    /// A newly picked dimension: a date choice by month, anything else by its exact value.
    private func openingDimension(_ key: String) -> ListGroupDimension {
        let buckets = descriptor.groupChoice(key)?.buckets ?? []
        return .init(key: key, bucket: buckets.contains("month") ? "month" : buckets.first)
    }

    /// Whether each loaded group path's section holds its key's descendants (`meta.groups`).
    private var groupSubtrees: [[String]: Bool] {
        Dictionary(
            (meta?.groups ?? []).map { ($0.path, $0.subtree ?? false) },
            uniquingKeysWith: { first, _ in first })
    }

    /// The filters "Filter to this" applies for `section`, or nil when its grouping cannot express
    /// them; see `EntityDescriptor.filtering(_:to:dimensions:subtrees:)`.
    public func filtering(to section: EntityListSection) -> EntityFilterState? {
        guard groupChoice != nil else { return nil }
        return descriptor.filtering(
            filters, to: section, dimensions: groupDimensions, subtrees: groupSubtrees)
    }

    /// "Filter to this" on a section header, at any depth of the grouping.
    public func filter(to section: EntityListSection) async {
        guard let next = filtering(to: section) else { return }
        await apply(filters: next)
    }

    /// The filters "Hide" applies for a top-level `section`, or nil when it cannot hide exactly;
    /// see `EntityDescriptor.hiding(_:section:dimension:)`.
    public func hiding(_ section: EntityListSection) -> EntityFilterState? {
        guard groupChoice != nil, let dimension = groupDimensions.first else { return nil }
        return descriptor.hiding(filters, section: section, dimension: dimension)
    }

    /// "Hide" on a top-level section header, whatever dimensions stack beneath it.
    public func hide(_ section: EntityListSection) async {
        guard let next = hiding(section) else { return }
        await apply(filters: next)
    }

    /// Sortable fields come from the same declaration the server validates. Injected page
    /// sources own their ordering and cannot be reordered through the declared list route.
    public func apply(sort newSort: String?) async {
        guard source == nil, newSort != sort else { return }
        if let newSort {
            let field = newSort.hasPrefix("-") ? String(newSort.dropFirst()) : newSort
            guard descriptor.sortFields.contains(field) else { return }
        }
        sort = newSort
        await refreshQuery()
    }

    private func refreshQuery() async {
        resetFoldedGroups()
        meta = nil
        coreRows = rows
        if source == nil {
            searchModel?.setLoader(
                Self.searchLoader(
                    descriptor: descriptor, client: client, filters: filters,
                    pageSize: pageSize, sort: sort, resultMembership: resultMembership))
        }
        await refresh()
    }

    /// Updates the optional rich-search adapter. The base list remains intact while searching;
    /// views can render `searchModel.rows` and fall back to `rows` after `clearSearch()`.
    public func setSearchQuery(_ query: String) {
        searchModel?.setQuery(query)
    }

    public func clearSearch() {
        searchModel?.clear()
    }

    /// Switches the declared view; the timeline loads on first selection and after filter changes.
    public func select(view newView: ListView) async {
        let resetsMembership = resultMembership != .known && newView != .table && newView != .shelf
        view = newView
        if resetsMembership {
            resultMembership = .known
            await refreshQuery()
            return
        }
        if source == nil {
            searchModel?.setLoader(
                Self.searchLoader(
                    descriptor: descriptor, client: client, filters: filters, pageSize: pageSize,
                    sort: sort, resultMembership: resultMembership))
        }
        if newView == .timeline, timeline == nil, !isLoadingTimeline { await loadTimeline() }
    }

    /// `resources.<entity>.timeline` for the active filters. No-op for an entity without one or
    /// a list fed by an injected source, whose scope the declared filters do not describe.
    public func loadTimeline() async {
        guard source == nil, descriptor.key.nativeActions.contains(.timeline) else {
            timelineError = "No timeline for \(descriptor.plural)"
            return
        }
        timelineGeneration += 1
        let generation = timelineGeneration
        isLoadingTimeline = true
        timelineError = nil
        do {
            let result = try await client.timeline(descriptor, filters: filters)
            guard generation == timelineGeneration else { return }
            timeline = result
        } catch {
            guard generation == timelineGeneration else { return }
            timelineError = error.userMessage
        }
        isLoadingTimeline = false
    }

    /// Appends the next page. Duplicate triggers wait for the same in-flight request to apply its
    /// rows; a failed request leaves the accumulated rows and page number unchanged for Retry.
    public func loadNextPage() async {
        if activity == .loadingNextPage, let requestTask {
            _ = await requestTask.value
            return
        }
        guard hasLoaded, hasMore, activity == .idle else { return }
        let nextPage = page + 1
        nextPageError = nil
        activity = .loadingNextPage
        _ = await beginRequest(page: nextPage, as: .loadingNextPage).value
    }

    /// Compatibility for callers migrating from page-driven ownership. New code should use the
    /// three intent-named operations above.
    public func load(page requestedPage: Int = 1) async {
        if requestedPage <= 1 {
            if hasLoaded {
                await refresh()
            } else {
                await loadInitial()
            }
        } else if requestedPage == page + 1 {
            await loadNextPage()
        }
    }

    private func loadFirstPage(as requestedActivity: Activity) async -> Bool {
        guard source != nil || descriptor.key.nativeActions.contains(.list) else {
            cancelRequest()
            let message = "No list route for \(descriptor.plural)"
            initialError = message
            phase = .unavailable(message)
            return false
        }

        initialError = nil
        refreshError = nil
        nextPageError = nil
        activity = requestedActivity
        if requestedActivity == .loadingInitial { phase = .loading }
        coreRows = rows
        return await beginRequest(page: 1, as: requestedActivity).value
    }

    private func beginRequest(page requestedPage: Int, as requestedActivity: Activity) -> Task<Bool, Never> {
        requestTask?.cancel()
        requestGeneration += 1
        let generation = requestGeneration
        let loadPage = source?.loadPage ?? declaredListLoader()
        // Reloading the same query rereads every page on screen, so a scrolled list keeps its place.
        // A changed query cleared `meta` and starts again from page 1.
        let sameQuery = requestedActivity == .refreshing && meta != nil
        let lastPage = sameQuery ? max(page, 1) : requestedPage
        let task = Task<Bool, Never> {
            var succeeded = false
            var cancelled = false
            do {
                try Task.checkCancellation()
                let pages = try await ListPage.range(
                    from: requestedPage, through: lastPage, fetch: loadPage)
                guard generation == requestGeneration, let first = pages.first, let last = pages.last
                else { return false }
                let replacing = requestedActivity != .loadingNextPage
                if replacing {
                    coreRows = pages.uniqueRows
                    hasLoaded = true
                } else {
                    var ids = Set(rows.map(\.id))
                    coreRows.append(contentsOf: first.items.filter { ids.insert($0.id).inserted })
                }
                page = requestedPage + pages.count - 1
                if replacing {
                    memberships = []
                    rootBatches = first.meta.batches ?? []
                    if foldsProductGroups {
                        foldedGroupGeneration += 1
                        cancelFoldedGroupRereads()
                        let currentFoldedIDs = Set(coreRows.filter { $0.groupFold != nil }.map(\.id))
                        expandedFoldedGroupIDs.formIntersection(currentFoldedIDs)
                        // Expanded members stay on screen until their own reload answers.
                        foldedGroupMembers = foldedGroupMembers.filter {
                            expandedFoldedGroupIDs.contains($0.key)
                        }
                    } else if !expandedFoldedGroupIDs.isEmpty || !foldedGroupMembers.isEmpty {
                        resetFoldedGroups()
                    }
                }
                memberships.append(
                    contentsOf: pages.flatMap { $0.meta.memberships ?? [] }
                        .map { (id: $0.id, path: $0.path) })
                meta = last.meta
                phase = .loaded
                succeeded = true
            } catch is CancellationError {
                cancelled = true
                // A refresh or newer request owns the state now.
            } catch {
                guard generation == requestGeneration else { return false }
                let message = error.userMessage
                if requestedActivity == .loadingNextPage {
                    nextPageError = message
                } else if rows.isEmpty && !hasLoaded {
                    initialError = message
                    phase = .failed(message)
                } else {
                    refreshError = message
                    phase = .loaded
                }
            }
            finishRequest(generation)
            if requestedActivity != .loadingNextPage, generation == requestGeneration {
                if nests, !expandedNodes.isEmpty {
                    if !sameQuery { branches = [:] }
                    await reloadExpandedBranches()
                } else {
                    treeGeneration += 1
                    cancelBranchRereads()
                    branches = [:]
                }
                if foldsProductGroups, !expandedFoldedGroupIDs.isEmpty {
                    await reloadExpandedFoldedGroups(generation: generation)
                }
            }
            if generation == requestGeneration, baseRereadTask == nil {
                if succeeded || (cancelled && requestedActivity == .loadingNextPage) {
                    drainPendingBaseChange()
                } else {
                    pendingBaseChange = nil
                }
            }
            return succeeded
        }
        requestTask = task
        return task
    }

    @discardableResult
    private func receiveBaseChange(_ change: RowChange) -> Bool {
        if activity != .idle || baseRereadTask != nil {
            mergePendingBaseChange(change)
            return false
        }
        guard hasLoaded else { return false }
        guard change.matches(coreRows) else { return false }
        if isSearching {
            pendingBaseChange = .all
            return false
        }
        startBaseReread()
        return baseRereadTask != nil
    }

    private func mergePendingBaseChange(_ change: RowChange) {
        if pendingBaseChange == nil {
            pendingBaseChange = change
        } else {
            pendingBaseChange?.merge(change)
        }
    }

    private func drainPendingBaseChange() {
        guard hasLoaded, activity == .idle, baseRereadTask == nil, let change = pendingBaseChange else {
            if !hasLoaded { pendingBaseChange = nil }
            return
        }
        pendingBaseChange = nil
        guard change.matches(coreRows) else { return }
        if isSearching {
            pendingBaseChange = .all
            return
        }
        startBaseReread()
    }

    private func handleSearchCleared() {
        guard !isSearching else { return }
        drainPendingBaseChange()
        guard baseRereadTask == nil else { return }
        drainPendingBranchChanges()
        drainPendingFoldedGroupChanges()
    }

    private func startBaseReread() {
        guard hasLoaded, baseRereadTask == nil, !isSearching else { return }
        baseRereadTask = Task { [weak self] in
            guard let self else { return }
            defer { self.baseRereadTask = nil }
            while !Task.isCancelled, !self.isSearching {
                let generation = self.requestGeneration + 1
                let succeeded = await self.performBaseReread()
                guard !Task.isCancelled, self.requestGeneration == generation else { return }
                guard succeeded else {
                    self.pendingBaseChange = nil
                    return
                }
                guard let next = self.pendingBaseChange else { return }
                self.pendingBaseChange = nil
                guard next.matches(self.coreRows) else { return }
                if self.isSearching {
                    self.pendingBaseChange = .all
                    return
                }
            }
        }
    }

    private func performBaseReread() async -> Bool {
        let succeeded = await loadFirstPage(as: .refreshing)
        if succeeded, view == .timeline { await loadTimeline() }
        return succeeded
    }

    private func cancelBaseReread() {
        baseRereadTask?.cancel()
        baseRereadTask = nil
        pendingBaseChange = nil
    }

    /// The descriptor's list route for the current filters, sort and view.
    private func declaredListLoader() -> EntityListPageSource.PageLoader {
        let client = client
        let descriptor = descriptor
        let pageSize = pageSize
        let sort = sort
        let filters = filters
        let resultMembership = resultMembership
        let dimensions = groupByUnavailableReason == nil ? groupDimensions : []
        let nesting: ListNestingRequest? = nests ? .roots(batches: foldsBatches) : nil
        let foldGroups = foldsProductGroups
        return { page in
            return try await client.list(
                descriptor, page: page, pageSize: pageSize, sort: sort, filters: filters,
                groupBy: dimensions, resultMembership: resultMembership, nesting: nesting,
                foldGroups: foldGroups)
        }
    }

    /// One tree branch's pages: the same filters and order as the roots, ungrouped, in `nesting`.
    func treeLoader(_ nesting: ListNestingRequest) -> EntityListPageSource.PageLoader {
        let client = client
        let descriptor = descriptor
        let pageSize = pageSize
        let sort = sort
        let filters = filters
        return { page in
            try await client.list(
                descriptor, page: page, pageSize: pageSize, sort: sort, filters: filters, nesting: nesting)
        }
    }

    private func finishRequest(_ generation: Int) {
        guard generation == requestGeneration else { return }
        requestTask = nil
        activity = .idle
    }

    private func cancelRequest() {
        cancelBaseReread()
        cancelBranchRereads()
        cancelFoldedGroupRereads()
        requestTask?.cancel()
        requestTask = nil
        requestGeneration += 1
        activity = .idle
    }

    private static func searchLoader(
        descriptor: EntityDescriptor, client: CubbyClient, filters: EntityFilterState, pageSize: Int,
        sort: String?, resultMembership: ListResultMembership = .known
    ) -> EntityListSearchModel.PageLoader {
        { query, page in
            guard let primarySearch = descriptor.primarySearch else {
                throw EntityOperationError.unsupported(descriptor.key, .search)
            }
            var scopedFilters = filters
            scopedFilters.set([query], for: primarySearch.key)
            return try await client.list(
                descriptor, page: page, pageSize: pageSize, sort: sort, filters: scopedFilters,
                resultMembership: resultMembership)
        }
    }
}
