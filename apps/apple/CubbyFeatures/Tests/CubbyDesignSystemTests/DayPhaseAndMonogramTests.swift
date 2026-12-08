import Foundation
import Testing

@testable import CubbyDesignSystem

@Suite("Day phase")
struct DayPhaseTests {
    private static let calendar: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "America/Los_Angeles")!
        return calendar
    }()

    private func date(hour: Int, minute: Int = 0, day: Int = 15) -> Date {
        Self.calendar.date(from: DateComponents(year: 2026, month: 3, day: day, hour: hour, minute: minute))!
    }

    @Test(arguments: [
        (4, DayPhase.night), (5, .dawn), (9, .dawn), (10, .day),
        (16, .day), (17, .dusk), (20, .dusk), (21, .night),
    ])
    func phaseBoundaries(hour: Int, phase: DayPhase) {
        #expect(DayPhase(date: date(hour: hour), calendar: Self.calendar) == phase)
        #expect(DayPhase(date: date(hour: hour, minute: 59), calendar: Self.calendar) == phase)
    }

    @Test func boundariesStartNowThenFollowEachPhaseStart() {
        let now = date(hour: 9, minute: 30)
        let boundaries = DayPhase.boundaries(after: now, calendar: Self.calendar)
        #expect(boundaries.first == now)
        #expect(
            Array(boundaries.dropFirst().prefix(4)) == [
                date(hour: 10), date(hour: 17), date(hour: 21), date(hour: 5, day: 16),
            ])
        #expect(boundaries.dropFirst().allSatisfy { $0 > now })
        #expect(boundaries == boundaries.sorted())
    }
}

@Suite("Monogram letters")
struct MonogramTileTests {
    @Test(arguments: [
        ("Olive oil", "OO"),
        ("   ", "·"),
        ("", "·"),
        ("3M tape", "3T"),
        ("co-op", "CO"),
        ("東京 タワー", "東タ"),
        ("Flour", "F"),
        ("  leading space", "LS"),
        ("— Dash first word", "DF"),
    ])
    func letters(title: String, expected: String) {
        #expect(MonogramTile.letters(title) == expected)
    }
}
