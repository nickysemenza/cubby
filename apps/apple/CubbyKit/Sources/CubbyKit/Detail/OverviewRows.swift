import Foundation

/// The one Swift rule for the rows an overview holds back, matching web's `overviewRows` and
/// `overviewReadSize` in `plan-detail-page.ts`. The planner offers **Show all** by it, and every
/// list cuts its rows and says so by it.
public enum OverviewRows {
    /// Holding back this few rows or fewer costs more than drawing them.
    static let spare = 4

    /// How many of `total` rows an overview limited to `limit` draws; nil draws them all. An
    /// unknown total holds.
    public static func limit(_ limit: Int?, total: Int?) -> Int? {
        guard let limit else { return nil }
        if let total, total <= limit + spare { return nil }
        return limit
    }

    /// Whether an overview limited to `limit` holds back some of `total` known rows.
    public static func holds(_ limit: Int?, total: Int) -> Bool {
        self.limit(limit, total: total) != nil
    }

    /// The fewest rows an overview's first read must ask for: every row the rule could draw, so a
    /// list that turns out to fit needs no second read and never grows on screen.
    public static func readSize(_ limit: Int) -> Int { limit + spare }
}

/// What a list that holds rows back says beside them, and on the control that shows the rest.
public struct HeldRows: Equatable, Sendable {
    public let shown: Int
    /// Nil when the source has more rows but never said how many.
    public let total: Int?

    /// Nil when the overview draws every row.
    public init?(limit: Int?, total: Int?) {
        guard let shown = OverviewRows.limit(limit, total: total) else { return nil }
        self.shown = shown
        self.total = total
    }

    public var label: String {
        total.map { "Showing \(ValueFormat.count(shown)) of \(ValueFormat.count($0))" }
            ?? "Showing first \(ValueFormat.count(shown))"
    }

    public var action: String {
        total.map { "Show all \(ValueFormat.count($0))" } ?? "Show all"
    }
}

extension GenericEntityListModel {
    /// Every row this list would page through, or nil while more are known to exist but not how many.
    public var listedCount: Int? {
        meta?.totalCount ?? (hasMore ? nil : rows.count)
    }
}
