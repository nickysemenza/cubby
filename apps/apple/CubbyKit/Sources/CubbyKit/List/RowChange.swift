/// A predicate naming rows whose backing data changed outside a list model, so each projection
/// can decide for itself whether its loaded rows need an in-place reread.
public struct RowChange: Sendable {
    private var matchesAll: Bool
    private var predicates: [@Sendable ([EntityRow]) -> Bool]

    public init(_ matches: @escaping @Sendable ([EntityRow]) -> Bool) {
        matchesAll = false
        predicates = [matches]
    }

    private init(matchesAll: Bool) {
        self.matchesAll = matchesAll
        predicates = []
    }

    /// Matches every projection, even when its current row list is empty.
    public static let all = RowChange(matchesAll: true)

    public mutating func merge(_ other: RowChange) {
        if matchesAll || other.matchesAll {
            matchesAll = true
            predicates = []
        } else {
            predicates.append(contentsOf: other.predicates)
        }
    }

    public func matches(_ rows: [EntityRow]) -> Bool {
        matchesAll || predicates.contains { $0(rows) }
    }
}
