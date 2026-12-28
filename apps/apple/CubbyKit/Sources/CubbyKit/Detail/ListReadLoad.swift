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
}
