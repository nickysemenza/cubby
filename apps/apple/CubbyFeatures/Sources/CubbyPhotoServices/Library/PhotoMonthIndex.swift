import Foundation

/// A minimal PHAsset shape so `PhotoMonthIndex` can be exercised with a fake in tests — PHAsset
/// cannot be constructed outside PhotoKit. `PHAsset`'s own conformance lives beside
/// `PhotoLibraryStore` (`PhotoLibraryStore.swift`), the only production caller.
protocol PhotoMonthAsset {
    var localIdentifier: String { get }
    var creationDate: Date? { get }
}

/// The month-grouped photo index `PhotoLibraryStore` keeps in memory for the app's lifetime.
/// `append` is O(batch size) and `apply` (a PhotoKit change) is O(changed assets): rebuilding
/// `assetsByID` and the month grouping from every loaded asset per 200-asset batch is quadratic
/// in library size.
///
/// `months` is kept sorted as the index changes, never sorted on read: re-grouping and re-sorting
/// every asset on each access (reading `PHAsset.creationDate` per comparison) was a main-thread
/// watchdog kill on a large library (CUBBY-APPLE-96).
struct PhotoMonthIndex<Asset: PhotoMonthAsset> {
    /// One asset with the creation date it was filed under, read once on insert.
    private struct Entry {
        let asset: Asset
        let creationDate: Date?
    }

    private(set) var assetsByID: [String: Asset] = [:]
    /// Each month's entries, newest first (undated assets last).
    private var grouped: [Date: [Entry]] = [:]
    /// The month each indexed asset was filed under, so removal never re-reads the asset.
    private var monthByID: [String: Date] = [:]
    /// Newest month first; assets within a month newest first. Updated only for the months a
    /// mutation touched.
    private(set) var months: [(id: Date, assets: [Asset])] = []
    private var calendar: Calendar

    init(
        calendar: Calendar = {
            var calendar = Calendar(identifier: .gregorian)
            calendar.timeZone = .current
            return calendar
        }()
    ) {
        self.calendar = calendar
    }

    var count: Int { assetsByID.count }

    func asset(for localIdentifier: String) -> Asset? { assetsByID[localIdentifier] }

    /// O(batch size): adds a freshly-fetched batch without touching any asset already indexed.
    mutating func append(_ batch: some Sequence<Asset>) {
        var touched: Set<Date> = []
        for asset in batch { insert(asset, touched: &touched) }
        publish(touched)
    }

    /// Applies a PhotoKit `PHFetchResultChangeDetails` delta. `changed` assets are removed and
    /// reinserted rather than updated in place — their `creationDate` may have moved them to a
    /// different month, and removing the stale copy first means a changed asset that becomes the
    /// last one in its old month correctly drops that month.
    mutating func apply(
        removed: some Sequence<Asset>, inserted: some Sequence<Asset>, changed: some Sequence<Asset>
    ) {
        var touched: Set<Date> = []
        for asset in removed { remove(id: asset.localIdentifier, touched: &touched) }
        for asset in changed { remove(id: asset.localIdentifier, touched: &touched) }
        for asset in changed { insert(asset, touched: &touched) }
        for asset in inserted { insert(asset, touched: &touched) }
        publish(touched)
    }

    /// Newer first; undated last; equal dates keep arrival order.
    private static func isNewer(_ lhs: Date?, than rhs: Date?) -> Bool {
        switch (lhs, rhs) {
        case let (lhsDate?, rhsDate?): lhsDate > rhsDate
        case (_?, nil): true
        case (nil, _): false
        }
    }

    /// Files `asset` at its sorted position, replacing any copy already indexed. PhotoKit
    /// delivers batches newest first, so the binary search almost always lands at the month's end.
    private mutating func insert(_ asset: Asset, touched: inout Set<Date>) {
        let id = asset.localIdentifier
        remove(id: id, touched: &touched)
        let date = asset.creationDate
        let key = monthKey(for: date)
        let position = Self.insertionIndex(for: date, in: grouped[key] ?? [])
        // Mutated in place through the dictionary: a local copy would copy the month per insert.
        grouped[key, default: []].insert(Entry(asset: asset, creationDate: date), at: position)
        assetsByID[id] = asset
        monthByID[id] = key
        touched.insert(key)
    }

    private mutating func remove(id: String, touched: inout Set<Date>) {
        guard assetsByID.removeValue(forKey: id) != nil, let key = monthByID.removeValue(forKey: id)
        else { return }
        grouped[key]?.removeAll { $0.asset.localIdentifier == id }
        if grouped[key]?.isEmpty == true { grouped.removeValue(forKey: key) }
        touched.insert(key)
    }

    /// After every entry at least as new as `date`, so equal dates keep arrival order.
    private static func insertionIndex(for date: Date?, in entries: [Entry]) -> Int {
        var low = 0
        var high = entries.count
        while low < high {
            let mid = (low + high) / 2
            if isNewer(date, than: entries[mid].creationDate) { high = mid } else { low = mid + 1 }
        }
        return low
    }

    /// Rebuilds only the touched months' entries in `months`, keeping it newest month first.
    private mutating func publish(_ touched: Set<Date>) {
        for key in touched {
            var low = 0
            var high = months.count
            while low < high {
                let mid = (low + high) / 2
                if months[mid].id > key { low = mid + 1 } else { high = mid }
            }
            let exists = low < months.count && months[low].id == key
            if let entries = grouped[key] {
                let month = (id: key, assets: entries.map(\.asset))
                if exists { months[low] = month } else { months.insert(month, at: low) }
            } else if exists {
                months.remove(at: low)
            }
        }
    }

    private func monthKey(for date: Date?) -> Date {
        date.flatMap { date in
            calendar.date(from: calendar.dateComponents([.year, .month], from: date))
        } ?? .distantPast
    }
}
