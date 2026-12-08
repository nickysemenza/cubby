import Testing

@testable import CubbyDesignSystem

@Suite("Review deck ledger")
struct ReviewDeckLedgerTests {
    /// Four synthetic cards; `b` is flagged (already in Cubby).
    private func ledger() -> ReviewDeckLedger {
        ReviewDeckLedger(order: ["a", "b", "c", "d"], flagged: ["b"])
    }

    @Test func undecidedCleanCardsAreInTheCleanBatchAndFlaggedNeverAre() {
        var deck = ledger()
        #expect(deck.cleanBatch == ["a", "c", "d"])
        deck.record(.keep, for: "b")
        #expect(!deck.cleanBatch.contains("b"))
        #expect(deck.flaggedCount == 1)
    }

    @Test func skippedAndEditedCardsLeaveTheCleanBatch() {
        var deck = ledger()
        deck.record(.skip, for: "a")
        deck.record(.edit, for: "c")
        deck.record(.keep, for: "d")
        #expect(deck.cleanBatch == ["d"])
        #expect(deck.remaining == ["b"])
    }

    @Test func individualHoldsEditedAndUnskippedFlaggedCardsInDeckOrder() {
        var deck = ledger()
        deck.record(.edit, for: "d")
        #expect(deck.individual == ["b", "d"])
        deck.record(.skip, for: "b")
        #expect(deck.individual == ["d"])
        #expect(deck.flaggedCount == 0)
    }

    @Test func undoRevertsExactlyTheLastDecision() {
        var deck = ledger()
        deck.record(.keep, for: "a")
        deck.record(.skip, for: "c")
        #expect(deck.undo() == "c")
        #expect(deck["c"] == nil)
        #expect(deck["a"] == .keep)
        #expect(deck.history == ["a"])
        #expect(deck.remaining == ["b", "c", "d"])
    }

    @Test func aDecidedCardIsNotDecidedAgain() {
        var deck = ledger()
        deck.record(.keep, for: "a")
        deck.record(.skip, for: "a")
        deck.record(.keep, for: "unknown")
        #expect(deck["a"] == .keep)
        #expect(deck.history == ["a"])
    }

    @Test func resetClearsDecisionsAndUndoHistoryTogether() {
        var deck = ledger()
        deck.record(.keep, for: "a")
        deck.record(.edit, for: "c")
        deck.reset()
        #expect(deck.decisions.isEmpty)
        #expect(deck.history.isEmpty)
        #expect(!deck.canUndo)
        #expect(deck.isPristine)
        #expect(deck.undo() == nil)
        #expect(deck.remaining == ["a", "b", "c", "d"])
    }
}
