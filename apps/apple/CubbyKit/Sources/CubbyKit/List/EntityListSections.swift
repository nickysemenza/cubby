import Foundation

/// One section of a list grouped by a declared `model.grouping` choice: the server's group
/// summary (`meta.groups`) over the whole filtered set, and the loaded rows that belong to it.
public struct EntityListSection: Identifiable, Sendable, Hashable {
    /// The no-value section's key (`FILTER_NONE`); it is always the last section.
    public static let noValueKey = "__none__"

    /// The section's value: a related record's public id, an enum value, or `noValueKey`.
    public let id: String
    public let path: [String]
    public let label: String
    /// Ancestor group labels above this section in a multi-dimensional grouping (empty for roots).
    public let ancestorLabels: [String]
    /// True when this section is a parent group header whose rows live under child sections.
    public let isParentGroup: Bool
    /// The section's rows in the whole filtered set, loaded or not.
    public let count: Int
    /// The section holds rows under its key's descendants (a list grouped at a hierarchy level),
    /// so its filter keeps "Include sub-…" on.
    public let subtree: Bool
    public let rows: [EntityRow]
    /// The server's per-section sums over the whole filtered set, keyed by metric (a summed
    /// rail field's key); absent when the grouped read carried none.
    public let sums: [String: Double]

    /// Nesting depth in a multi-dimensional grouping (`0` for top-level sections).
    public var depth: Int { max(0, path.count - 1) }

    /// Full hierarchical label for accessibility or flat fallback contexts.
    public var fullLabel: String {
        ancestorLabels.isEmpty ? label : (ancestorLabels + [label]).joined(separator: " › ")
    }

    public init(
        id: String, label: String, count: Int, subtree: Bool = false, path: [String]? = nil,
        ancestorLabels: [String] = [], isParentGroup: Bool = false,
        rows: [EntityRow],
        sums: [String: Double] = [:]
    ) {
        self.id = id
        self.path = path ?? [id]
        self.label = label
        self.ancestorLabels = ancestorLabels
        self.isParentGroup = isParentGroup
        self.count = count
        self.subtree = subtree
        self.rows = rows
        self.sums = sums
    }

    /// Preserves multidimensional parent/child group headers in depth-first order rather than
    /// flattening ancestor labels with slashes. Overlapping rows appear once in each leaf section
    /// that contains their membership; parent headers appear whenever any descendant leaf is kept.
    public static func sections(
        rows: [EntityRow], keeping kept: Set<String> = [],
        groups: [(key: String, path: [String], label: String, count: Int, subtree: Bool)],
        memberships: [(id: String, path: [String])], sums: [[String]: [String: Double]] = [:]
    ) -> [EntityListSection] {
        let byID = Dictionary(rows.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let labelByPath = Dictionary(
            groups.map { ($0.path, $0.label) }, uniquingKeysWith: { first, _ in first })
        let parentPaths = Set(
            groups.flatMap { group -> [[String]] in
                guard group.path.count > 1 else { return [] }
                return (1..<group.path.count).map { Array(group.path.prefix($0)) }
            })

        let membershipsByPath = Dictionary(grouping: memberships, by: \.path)
        var loadedByLeafPath: [[String]: [EntityRow]] = [:]
        var keptLeafPaths = Set<[String]>()
        for group in groups where !parentPaths.contains(group.path) {
            var seen = Set<String>()
            let loaded = (membershipsByPath[group.path] ?? []).compactMap {
                membership -> EntityRow? in
                guard seen.insert(membership.id).inserted else { return nil }
                return byID[membership.id]
            }
            if !loaded.isEmpty || kept.contains(group.key) {
                loadedByLeafPath[group.path] = loaded
                keptLeafPaths.insert(group.path)
            }
        }

        let keptAncestorPaths = Set(
            keptLeafPaths.flatMap { path -> [[String]] in
                guard path.count > 1 else { return [] }
                return (1..<path.count).map { Array(path.prefix($0)) }
            })

        return groups.compactMap { group in
            let isParent = parentPaths.contains(group.path)
            if isParent {
                guard keptAncestorPaths.contains(group.path) || kept.contains(group.key) else {
                    return nil
                }
            } else {
                guard keptLeafPaths.contains(group.path) else { return nil }
            }
            let ancestors =
                group.path.count > 1
                ? (1..<group.path.count).compactMap { labelByPath[Array(group.path.prefix($0))] }
                : []
            return .init(
                id: group.key,
                label: group.label,
                count: group.count,
                subtree: group.subtree,
                path: group.path,
                ancestorLabels: ancestors,
                isParentGroup: isParent,
                rows: isParent ? [] : (loadedByLeafPath[group.path] ?? []),
                sums: sums[group.path] ?? [:])
        }
    }

}

extension EntityDescriptor {
    /// The choice the list can group by now: declared, and without a reason it cannot group.
    public func groupChoice(_ key: String?) -> GroupChoice? {
        guard let key else { return nil }
        return grouping.first { $0.id == key && $0.reason == nil }
    }

    /// "Filter to this" on `section`: each grouped dimension's value in its path as that choice's
    /// filter, so the filtered list keeps exactly the section's records (web's
    /// `groupPathFilters`). A value sets the include filter, with "Include sub-…" on only where its
    /// section holds the key's descendants (`subtrees`, by path; the leaf reads `section.subtree`);
    /// a date bucket sets its calendar range; a boolean or presence grouping sets its flag; the
    /// no-value section sets the No value key. Nil when any dimension's choice declares no filter,
    /// cannot express that value, or groups at a level whose descendants its filter cannot
    /// include.
    public func filtering(
        _ state: EntityFilterState, to section: EntityListSection,
        dimensions: [ListGroupDimension], subtrees: [[String]: Bool] = [:]
    ) -> EntityFilterState? {
        guard !section.path.isEmpty, section.path.count <= dimensions.count else { return nil }
        var next = state
        for (depth, key) in section.path.enumerated() {
            let prefix = Array(section.path.prefix(depth + 1))
            let subtree =
                depth == section.path.count - 1 ? section.subtree : (subtrees[prefix] ?? false)
            guard
                let filtered = filtering(
                    next, value: key, subtree: subtree, dimension: dimensions[depth])
            else { return nil }
            next = filtered
        }
        return next
    }

    /// One dimension's value as its choice's include filter; see `filtering(_:to:dimensions:subtrees:)`.
    private func filtering(
        _ state: EntityFilterState, value key: String, subtree: Bool, dimension: ListGroupDimension
    ) -> EntityFilterState? {
        guard let choice = groupChoice(dimension.key), let binding = choice.filter,
            let filter = filters.first(where: { $0.columnId == binding.columnId })
        else { return nil }
        let none = key == EntityListSection.noValueKey
        if none && !binding.noValue { return nil }
        // A level section that holds descendants needs "Include sub-…" to keep them.
        if dimension.level != nil && filter.subtreeParam == nil && subtree { return nil }
        var next = state
        if !choice.buckets.isEmpty {
            guard case .range(let from, let to, let presence) = filter.wire else { return nil }
            next.remove(from)
            next.remove(to)
            if none {
                guard let presence else { return nil }
                next.set([PresenceFilterValue.none.rawValue], for: presence)
                return next
            }
            guard let end = Self.bucketEnd(key, bucket: dimension.bucket ?? "day") else { return nil }
            if let presence { next.remove(presence) }
            next.set([key], for: from)
            next.set([end], for: to)
            return next
        }
        guard case .param(let name) = filter.wire else { return nil }
        switch filter.kind {
        case .presence:
            guard key == "true" || key == "false" else { return nil }
            next.set(
                [key == "true" ? PresenceFilterValue.has.rawValue : PresenceFilterValue.none.rawValue],
                for: name)
            return next
        case .boolean:
            if none {
                guard let presence = filter.presenceParam else { return nil }
                next.remove(name)
                next.set([PresenceFilterValue.none.rawValue], for: presence)
                return next
            }
            guard key == "true" || key == "false" else { return nil }
            next.set([key], for: name)
            if let presence = filter.presenceParam { next.remove(presence) }
            return next
        default:
            if none {
                guard let presence = filter.presenceParam else { return nil }
                next.remove(name)
                if let subtreeParam = filter.subtreeParam { next.remove(subtreeParam) }
                next.set([PresenceFilterValue.none.rawValue], for: presence)
                return next
            }
            next.set([key], for: name)
            if let presence = filter.presenceParam { next.remove(presence) }
            if let subtreeParam = filter.subtreeParam {
                next.set([subtree ? "true" : "false"], for: subtreeParam)
            }
            return next
        }
    }

    /// The last calendar day of the bucket starting `start` (`YYYY-MM-DD`), as range filters read
    /// household-local days: day, week (7 days), month, quarter or year.
    static func bucketEnd(_ start: String, bucket: String) -> String? {
        var calendar = Calendar(identifier: .gregorian)
        guard let utc = TimeZone(identifier: "UTC") else { return nil }
        calendar.timeZone = utc
        let formatter = DateFormatter()  // display-format-ok: POSIX day parse
        formatter.calendar = calendar
        formatter.timeZone = utc
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd"
        guard let date = formatter.date(from: start) else { return nil }
        let next: Date?
        switch bucket {
        case "day": next = calendar.date(byAdding: .day, value: 1, to: date)
        case "week": next = calendar.date(byAdding: .day, value: 7, to: date)
        case "month": next = calendar.date(byAdding: .month, value: 1, to: date)
        case "quarter": next = calendar.date(byAdding: .month, value: 3, to: date)
        case "year": next = calendar.date(byAdding: .year, value: 1, to: date)
        default: return nil
        }
        return next.flatMap { calendar.date(byAdding: .day, value: -1, to: $0) }.map(formatter.string)
    }

    /// "Hide" on a top-level `section` grouped by `dimension`: the list keeps its grouping and
    /// drops exactly the section's records (web's `sectionExclusion`). Its value joins the
    /// filter's excluded values (`excludeParam`), leaving include values alone; the no-value
    /// section adds `noValueKey`, which excludes the No value predicate's rows. Include and
    /// exclude share one "Include sub-…" mode, set to the section's own scope; a section whose
    /// scope differs from existing include or exclude values cannot hide without changing them. Nil for a
    /// nested section, a bucketed dimension, a filter without `excludeParam` (or, for the
    /// no-value section, without No value), and a level section its filter cannot scope.
    public func hiding(
        _ state: EntityFilterState, section: EntityListSection, dimension: ListGroupDimension
    ) -> EntityFilterState? {
        guard section.path.count == 1, let key = section.path.first, dimension.bucket == nil,
            let choice = groupChoice(dimension.key), let binding = choice.filter,
            let filter = filters.first(where: { $0.columnId == binding.columnId }),
            case .param(let name) = filter.wire, let exclude = filter.excludeParam
        else { return nil }
        if dimension.level != nil && filter.subtreeParam == nil && section.subtree { return nil }
        var next = state
        let excluded = state[exclude] ?? []
        if key == EntityListSection.noValueKey {
            guard binding.noValue, let presence = filter.presenceParam else { return nil }
            // Picking No value includes exactly the rows this hides; drop that pick.
            if state[presence] == [PresenceFilterValue.none.rawValue] { next.remove(presence) }
            if !excluded.contains(key) { next.set(excluded + [key], for: exclude) }
            return next
        }
        if let subtreeParam = filter.subtreeParam {
            let scopedValues = ((state[name] ?? []) + excluded).filter { !Self.filterSentinels.contains($0) }
            let includesSubtree = state[subtreeParam] != ["false"]
            if !scopedValues.isEmpty && includesSubtree != section.subtree { return nil }
            if section.subtree {
                next.remove(subtreeParam)
            } else {
                next.set(["false"], for: subtreeParam)
            }
        }
        if !excluded.contains(key) { next.set(excluded + [key], for: exclude) }
        return next
    }

    /// Values a filter list carries that name no record (`FILTER_ANY`, `FILTER_NONE`).
    private static let filterSentinels: Set<String> = ["__any__", EntityListSection.noValueKey]
}
