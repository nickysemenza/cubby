import Testing

@testable import CubbyKit

@Suite("Overview rows held back")
struct OverviewRowsTests {
    @Test("A handful past the limit is drawn; more than that, or an unknown total, holds")
    func handfulIsDrawn() {
        #expect(OverviewRows.limit(6, total: 6) == nil)
        #expect(OverviewRows.limit(6, total: 10) == nil)
        #expect(OverviewRows.limit(6, total: 11) == 6)
        #expect(OverviewRows.limit(6, total: nil) == 6)
        #expect(OverviewRows.limit(nil, total: 500) == nil)
    }

    @Test("A first read covers every row the rule could draw")
    func readSizeCoversTheRule() {
        let size = OverviewRows.readSize(6)
        #expect(OverviewRows.limit(6, total: size) == nil)
        #expect(OverviewRows.limit(6, total: size + 1) == 6)
    }

    @Test("Held rows say how many are shown and what the control reveals")
    func heldRowsWording() throws {
        let known = try #require(HeldRows(limit: 6, total: 1_240))
        #expect(known.label == "Showing 6 of 1,240")
        #expect(known.action == "Show all 1,240")
        let unknown = try #require(HeldRows(limit: 6, total: nil))
        #expect(unknown.label == "Showing first 6")
        #expect(unknown.action == "Show all")
        #expect(HeldRows(limit: 6, total: 10) == nil)
    }
}
