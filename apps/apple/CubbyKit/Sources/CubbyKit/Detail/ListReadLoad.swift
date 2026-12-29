extension DetailPagePlanner.ReadLoad {
    /// How far a paged list has got, for the record page that owns it.
    @MainActor
    public static func of(_ list: GenericEntityListModel) -> Self {
        switch list.phase {
        case .idle, .loading: return .pending
        case .failed, .unavailable: return .error
        case .loaded:
            let failed = list.refreshError != nil || list.nextPageError != nil
            // A changed query keeps the rows it had, without a total, until it answers.
            guard let meta = list.meta else {
                return resolved(list.rows.isEmpty ? nil : .ready(), failed: failed)
            }
            return resolved(
                .ready(
                    count: meta.totalCount ?? (list.hasMore ? nil : list.rows.count),
                    hasMore: list.hasMore),
                failed: failed)
        }
    }

    /// How far a declared relation section has got, keeping `View all` and the section visible
    /// when a record's own count is 0 while `Include descendants` reveals descendant rows
    /// (matching web's `useRelationSectionReport` and `listedCount`).
    @MainActor
    public static func of(
        _ section: RelationSectionModel,
        overviewLimit: Int? = nil
    ) -> Self {
        let list = section.list
        switch list.phase {
        case .loading where section.lastKnownHasMore:
            // Scope changes clear the rows. Keep the existing overflow tab mounted while they reload.
            return .ready(count: section.effectiveDirectCount, kept: true, hasMore: true)
        case .idle, .loading: return .pending
        case .failed, .unavailable: return .error
        case .loaded:
            let failed = list.refreshError != nil || list.nextPageError != nil
            guard let meta = list.meta else {
                // Keep the last known overflow state while a filter toggle (e.g. Include
                // descendants) is reloading so the full tab does not vanish mid-request.
                let kept = section.lastKnownHasMore
                return resolved(
                    list.rows.isEmpty && !kept
                        ? nil
                        : .ready(
                            count: section.includesDescendants
                                ? section.effectiveDirectCount : nil,
                            kept: kept,
                            hasMore: kept),
                    failed: failed)
            }
            let listed = meta.totalCount ?? (list.hasMore ? nil : list.rows.count)
            let count = section.includesDescendants ? section.effectiveDirectCount : listed
            let overflowsOverview =
                overviewLimit.flatMap { limit in listed.map { $0 > limit } } ?? false
            let hasMore = list.hasMore || overflowsOverview
            if listed == 0 && !failed { return .empty }
            // Descendant rows under a record with 0 direct rows keep the section (and View all)
            // visible without joining the host record's own count.
            let kept =
                section.includesDescendants && (count ?? 0) == 0 && ((listed ?? 0) > 0 || hasMore)
            return resolved(
                .ready(count: count, kept: kept, hasMore: hasMore),
                failed: failed)
        }
    }
}
