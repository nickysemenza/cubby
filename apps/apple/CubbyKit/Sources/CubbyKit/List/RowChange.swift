/// A predicate naming rows whose backing data changed outside a list model, so each unit
/// (base list or search) decides for itself whether its loaded rows need an in-place reread.
public struct RowChange: Sendable {
    /// `nil` matches every projection, even when its current row list is empty.
    private var predicates: [@Sendable ([EntityRow]) -> Bool]?

    public init(_ matches: @escaping @Sendable ([EntityRow]) -> Bool) {
        predicates = [matches]
    }

    private init() { predicates = nil }

    public static let all = RowChange()

    public mutating func merge(_ other: RowChange) {
        predicates = predicates.flatMap { mine in other.predicates.map { mine + $0 } }
    }

    public func matches(_ rows: [EntityRow]) -> Bool {
        predicates?.contains { $0(rows) } ?? true
    }
}

/// Serializes live-change rereads for one projection (base side or search).
@MainActor
final class RowChangeRereader {
    private var pending: RowChange?
    private var running: Task<Void, Never>?
    private var runID = 0
    private var isReady: () -> Bool = { false }
    private var rows: () -> [EntityRow] = { [] }
    private var reload: () async -> Void = {}

    var isRunning: Bool { running != nil }

    func bind(
        isReady: @escaping () -> Bool, rows: @escaping () -> [EntityRow],
        reload: @escaping () async -> Void
    ) {
        self.isReady = isReady
        self.rows = rows
        self.reload = reload
    }

    func receive(_ change: RowChange) {
        if pending == nil { pending = change } else { pending?.merge(change) }
        settle()
    }

    func settle() {
        guard pending != nil, running == nil, isReady() else { return }
        runID += 1
        let id = runID
        running = Task { [weak self] in
            guard let self else { return }
            defer {
                if self.runID == id {
                    self.running = nil
                    self.settle()
                }
            }
            guard self.runID == id, !Task.isCancelled, self.isReady(), let change = self.pending else {
                return
            }
            self.pending = nil
            guard change.matches(self.rows()) else { return }
            await self.reload()
        }
    }

    func reset() {
        runID += 1
        running?.cancel()
        running = nil
        pending = nil
    }

    func settled() async {
        while !Task.isCancelled, let task = running { await task.waitUnlessCancelled() }
    }
}
