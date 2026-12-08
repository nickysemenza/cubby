/// One sorting decision in the review deck.
nonisolated package enum ReviewDeckDecision: Hashable, Sendable {
    case keep, skip, edit
}

/// The review deck's sorting state as a pure value: which cards were kept, skipped or sent to
/// Edit, in what order (for Undo), and the batches that fall out of those decisions. Decisions and
/// undo history live together so Reset clears both at once and Undo can never pop a decision that
/// Reset already discarded.
nonisolated package struct ReviewDeckLedger: Hashable, Sendable {
    /// Card ids in deck order.
    package private(set) var order: [String]
    /// Cards with a conflict or low confidence; never part of the clean batch.
    package private(set) var flagged: Set<String>
    package private(set) var decisions: [String: ReviewDeckDecision] = [:]
    /// Decided card ids, oldest first; Undo pops the last.
    package private(set) var history: [String] = []

    package init(order: [String], flagged: Set<String> = []) {
        self.order = order
        self.flagged = flagged
    }

    package subscript(id: String) -> ReviewDeckDecision? { decisions[id] }

    /// Undecided cards, in deck order. The first is the top card.
    package var remaining: [String] { order.filter { decisions[$0] == nil } }

    /// Cards accepted by `Accept all N clean`: unflagged and either kept or still undecided.
    package var cleanBatch: [String] {
        order.filter { id in
            !flagged.contains(id) && (decisions[id] == nil || decisions[id] == .keep)
        }
    }

    /// Flagged cards that were not skipped: they stay for individual review.
    package var flaggedCount: Int {
        order.count(where: { flagged.contains($0) && decisions[$0] != .skip })
    }

    /// Cards routed one at a time: every card sent to Edit, and every flagged card not skipped.
    package var individual: [String] {
        order.filter { id in
            let decision = decisions[id]
            return decision == .edit || (flagged.contains(id) && decision != .skip)
        }
    }

    package var canUndo: Bool { !history.isEmpty }
    package var isPristine: Bool { decisions.isEmpty && history.isEmpty }

    /// Records a decision for an undecided card; a card already decided is left as it is.
    package mutating func record(_ decision: ReviewDeckDecision, for id: String) {
        guard order.contains(id), decisions[id] == nil else { return }
        decisions[id] = decision
        history.append(id)
    }

    /// Reverts the most recent decision and returns that card's id.
    @discardableResult
    package mutating func undo() -> String? {
        guard let last = history.popLast() else { return nil }
        decisions[last] = nil
        return last
    }

    /// Clears every decision and the undo history together.
    package mutating func reset() {
        decisions = [:]
        history = []
    }

}
