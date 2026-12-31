import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitWorkflows

/// Shared with `packages/schemas/src/values/calendar-layout/*.unit.test.ts`: both clients place days,
/// break spans and stack lanes identically (`packages/schemas/golden-vectors/calendar-period.json`
/// and `calendar-layout.json`).
@Suite("Calendar period golden vectors")
struct CalendarPeriodGoldenTests {
    private struct Case: Decodable {
        let anchor: String
        let period: String
        let activeStart: String
        let activeEnd: String
        let visibleStart: String
        let visibleEnd: String
        let previous: String
        let next: String
    }
    private struct File: Decodable { let cases: [Case] }

    @Test func matchesEveryPeriodCase() throws {
        let file = try GoldenVectors.decode(File.self, named: "calendar-period")
        #expect(!file.cases.isEmpty)
        for vector in file.cases {
            let anchor = try #require(CalendarDays.epochDay(vector.anchor))
            let period = try #require(CalendarViewPeriod(rawValue: vector.period), "period \(vector.period)")
            let range = CalendarPeriodMath.range(anchor: anchor, period: period)
            let label = "\(vector.period) at \(vector.anchor)"
            #expect(CalendarDays.plainDate(range.activeStart) == vector.activeStart, "\(label)")
            #expect(CalendarDays.plainDate(range.activeEnd) == vector.activeEnd, "\(label)")
            #expect(CalendarDays.plainDate(range.visibleStart) == vector.visibleStart, "\(label)")
            #expect(CalendarDays.plainDate(range.visibleEnd) == vector.visibleEnd, "\(label)")
            #expect(
                CalendarDays.plainDate(CalendarPeriodMath.shift(anchor: anchor, period: period, by: -1))
                    == vector.previous, "\(label)")
            #expect(
                CalendarDays.plainDate(CalendarPeriodMath.shift(anchor: anchor, period: period, by: 1))
                    == vector.next, "\(label)")
            #expect(range.visibleEnd - range.visibleStart <= CalendarViewPeriod.maxRangeDays, "\(label)")
        }
    }

    @Test func daysRoundTripAcrossLeapYearsAndTheEpoch() {
        for day in -800...40_000 {
            #expect(CalendarDays.epochDay(CalendarDays.plainDate(day)) == day)
        }
        #expect(CalendarDays.plainDate(0) == "1970-01-01")
        #expect(CalendarDays.weekday(0) == 4)
        #expect(CalendarDays.epochDay("2026--02-31") == nil)
        #expect(CalendarDays.epochDay("2026-13-01") == nil)
        #expect(CalendarDays.epochDay("2026-02-31") == nil)
        #expect(CalendarDays.epochDay(year: 2026, month: 13, day: 1) == CalendarDays.epochDay("2027-01-01"))
        #expect(CalendarDays.epochDay(year: 2026, month: 0, day: 1) == CalendarDays.epochDay("2025-12-01"))
    }
}

@Suite("Calendar layout golden vectors")
struct CalendarLayoutGoldenTests {
    private struct Range: Decodable {
        let start: String
        let end: String
        func days(for vectorName: String) throws -> DayRange {
            let startDay = try #require(
                CalendarDays.epochDay(start), "\(vectorName): invalid start \(start)")
            let endDay = try #require(CalendarDays.epochDay(end), "\(vectorName): invalid end \(end)")
            return DayRange(start: startDay, end: endDay)
        }
    }
    private struct PlaceWeeks: Decodable {
        let name: String
        let range: Range
        let weeksPerRow: Int
        let cols: Int
        let rows: Int
        let grid: [[String]]
    }
    private struct PlaceMonths: Decodable {
        let name: String
        let range: Range
        let cols: Int
        let rows: Int
        let grid: [[String]]
    }
    private struct SegmentPlacement: Decodable {
        let kind: String?
        let range: Range
        let weeksPerRow: Int?
        let cols: Int?
    }
    private struct SegmentSpan: Decodable {
        let id: String
        let start: String
        let end: String
    }
    private struct SegmentRun: Decodable, Equatable {
        let id: String
        let row: Int
        let from: Int
        let to: Int
        let firstDay: String
        let lastDay: String
        let clippedStart: Bool
        let clippedEnd: Bool
    }
    private struct Segment: Decodable {
        let name: String
        let placement: SegmentPlacement
        let spans: [SegmentSpan]
        let runs: [SegmentRun]
    }
    private struct Run: Decodable {
        let id: String
        let from: Int
        let to: Int
        let priority: Double
    }
    private struct Chip: Decodable {
        let id: String
        let col: Int
        let priority: Double
        let want: Int
    }
    private struct Lane: Decodable, Equatable {
        let id: String
        let lane: Int
        var span: Int?
    }
    private struct StackExpect: Decodable {
        let used: Int
        let overflow: [Int]
        let runs: [Lane]
        let chips: [Lane]
    }
    private struct StackRow: Decodable {
        let name: String
        let cols: Int
        let cap: Int
        let runs: [Run]
        let chips: [Chip]
        let blocked: [Bool]?
        let relocate: Bool?
        let expect: StackExpect
    }
    private struct Need: Decodable {
        let lanes: Int
        let fixed: Double
    }
    private struct Available: Decodable {
        let height: Double
        let lanePitch: Double
        let minLanes: Int?
    }
    private struct FitExpect: Decodable {
        let cap: Int
        let heights: [Double]
    }
    private struct FitRows: Decodable {
        let name: String
        let needs: [Need]
        let available: Available
        let expect: FitExpect
    }
    private struct Interval: Decodable {
        let id: String
        let start: Double
        let end: Double
    }
    private struct IntervalExpect: Decodable {
        let lanes: Int
        let placed: [Lane]
    }
    private struct StackIntervals: Decodable {
        let name: String
        let intervals: [Interval]
        let expect: IntervalExpect
    }
    private struct File: Decodable {
        let placeWeeks: [PlaceWeeks]
        let placeMonths: [PlaceMonths]
        let placeContinuous: [PlaceMonths]
        let segment: [Segment]
        let segmentContinuous: [Segment]
        let stackRow: [StackRow]
        let fitRows: [FitRows]
        let stackIntervals: [StackIntervals]
    }

    private let file: File

    init() throws {
        file = try GoldenVectors.decode(File.self, named: "calendar-layout")
    }

    /// The golden `grid`: a date, `~date` for padding, or "" for a cell with no day.
    private func grid(_ placement: CalendarLayout.Placement) -> [[String]] {
        (0..<placement.rows).map { row in
            placement.cells(inRow: row).map { cell in
                guard let day = cell.day else { return "" }
                return (cell.out ? "~" : "") + CalendarDays.plainDate(day)
            }
        }
    }

    @Test func placeWeeks() throws {
        #expect(!file.placeWeeks.isEmpty)
        for vector in file.placeWeeks {
            let range = try vector.range.days(for: vector.name)
            let placement = CalendarLayout.placeWeeks(range, weeksPerRow: vector.weeksPerRow)
            #expect(placement.cols == vector.cols, "\(vector.name)")
            #expect(placement.rows == vector.rows, "\(vector.name)")
            #expect(grid(placement) == vector.grid, "\(vector.name)")
            #expect(placement.position.count == range.count, "\(vector.name)")
        }
    }

    @Test func placeMonths() throws {
        #expect(!file.placeMonths.isEmpty)
        for vector in file.placeMonths {
            let placement = CalendarLayout.placeMonths(try vector.range.days(for: vector.name))
            #expect(placement.cols == vector.cols, "\(vector.name)")
            #expect(placement.rows == vector.rows, "\(vector.name)")
            #expect(grid(placement) == vector.grid, "\(vector.name)")
        }
    }

    @Test func placeContinuous() throws {
        #expect(!file.placeContinuous.isEmpty)
        for vector in file.placeContinuous {
            let range = try vector.range.days(for: vector.name)
            let placement = CalendarLayout.placeContinuous(range, cols: vector.cols)
            #expect(placement.kind == .continuous, "\(vector.name)")
            #expect(placement.cols == vector.cols, "\(vector.name)")
            #expect(placement.rows == vector.rows, "\(vector.name)")
            #expect(grid(placement) == vector.grid, "\(vector.name)")
            #expect(placement.position.count == range.count, "\(vector.name)")
        }
    }

    @Test func segment() throws {
        #expect(!file.segment.isEmpty)
        for vector in file.segment {
            let range = try vector.placement.range.days(for: vector.name)
            switch vector.placement.kind {
            case "weeks":
                let weeks = try #require(vector.placement.weeksPerRow)
                try assertSegments(vector, placement: CalendarLayout.placeWeeks(range, weeksPerRow: weeks))
            case "months":
                try assertSegments(vector, placement: CalendarLayout.placeMonths(range))
            default:
                Issue.record("Unknown placement for \(vector.name)")
            }
        }
    }

    @Test func segmentContinuous() throws {
        #expect(!file.segmentContinuous.isEmpty)
        for vector in file.segmentContinuous {
            let cols = try #require(vector.placement.cols)
            let placement = CalendarLayout.placeContinuous(
                try vector.placement.range.days(for: vector.name), cols: cols)
            try assertSegments(vector, placement: placement)
        }
    }

    private func assertSegments(_ vector: Segment, placement: CalendarLayout.Placement) throws {
        let spans = try vector.spans.map {
            CalendarLayout.Span(
                id: $0.id,
                start: try #require(
                    CalendarDays.epochDay($0.start), "\(vector.name): invalid span start \($0.start)"),
                end: try #require(
                    CalendarDays.epochDay($0.end), "\(vector.name): invalid span end \($0.end)"))
        }
        let runs = CalendarLayout.segment(spans, placement: placement).map {
            SegmentRun(
                id: $0.id, row: $0.row, from: $0.from, to: $0.to,
                firstDay: CalendarDays.plainDate($0.firstDay),
                lastDay: CalendarDays.plainDate($0.lastDay), clippedStart: $0.clippedStart,
                clippedEnd: $0.clippedEnd)
        }
        #expect(runs == vector.runs, "\(vector.name)")
    }

    @Test func stackRow() {
        #expect(!file.stackRow.isEmpty)
        for vector in file.stackRow {
            let stacked = CalendarLayout.stackRow(
                runs: vector.runs.map { .init(id: $0.id, from: $0.from, to: $0.to, priority: $0.priority) },
                chips: vector.chips.map {
                    .init(id: $0.id, col: $0.col, priority: $0.priority, want: $0.want)
                },
                cols: vector.cols, cap: vector.cap, blocked: vector.blocked ?? [],
                relocate: vector.relocate ?? false)
            #expect(stacked.used == vector.expect.used, "\(vector.name)")
            #expect(stacked.overflow == vector.expect.overflow, "\(vector.name)")
            #expect(
                stacked.runs.map { Lane(id: $0.run.id, lane: $0.lane) } == vector.expect.runs,
                "\(vector.name)")
            #expect(
                stacked.chips.map { Lane(id: $0.chip.id, lane: $0.lane, span: $0.span) }
                    == vector.expect.chips,
                "\(vector.name)")
        }
    }

    @Test func fitRows() {
        #expect(!file.fitRows.isEmpty)
        for vector in file.fitRows {
            let fitted = CalendarLayout.fitRows(
                vector.needs.map { .init(lanes: $0.lanes, fixed: $0.fixed) }, height: vector.available.height,
                lanePitch: vector.available.lanePitch, minLanes: vector.available.minLanes ?? 0)
            #expect(fitted.cap == vector.expect.cap, "\(vector.name)")
            #expect(fitted.heights.count == vector.expect.heights.count, "\(vector.name)")
            for (actual, expected) in zip(fitted.heights, vector.expect.heights) {
                #expect(abs(actual - expected) < 1e-9, "\(vector.name)")
            }
        }
    }

    @Test func stackIntervals() {
        #expect(!file.stackIntervals.isEmpty)
        for vector in file.stackIntervals {
            let stacked = CalendarLayout.stackIntervals(
                vector.intervals.map { .init(id: $0.id, start: $0.start, end: $0.end) })
            #expect(stacked.lanes == vector.expect.lanes, "\(vector.name)")
            #expect(stacked.placed.count == vector.intervals.count, "\(vector.name)")
            #expect(
                zip(vector.intervals, stacked.placed).map { Lane(id: $0.id, lane: $1) }
                    == vector.expect.placed,
                "\(vector.name)")
        }
    }
}

@Suite("Calendar totals")
struct CalendarTotalsTests {
    private struct RangeVectors: Decodable {
        struct Day: Decodable {
            let day: String
            let actualSpend: Double
            let plannedSpend: Double
            let taskCount: Int
            let openTaskCount: Int
            let mealCount: Int
        }
        struct Case: Decodable {
            let name: String
            let today: String
            let start: String
            let end: String
            let days: [Day]
            let summary: String
        }
        let cases: [Case]
    }

    @Test func aRunOfDaysReadsAsItDoesOnWeb() throws {
        let file = try GoldenVectors.decode(RangeVectors.self, named: "calendar-range-totals")
        #expect(!file.cases.isEmpty)
        for vector in file.cases {
            let start = try #require(CalendarDays.epochDay(vector.start))
            let end = try #require(CalendarDays.epochDay(vector.end))
            let days = Dictionary(
                uniqueKeysWithValues: vector.days.map {
                    (
                        CalendarDays.epochDay($0.day),
                        CalendarDay(
                            actualSpend: $0.actualSpend, plannedSpend: $0.plannedSpend,
                            taskCount: $0.taskCount, openTaskCount: $0.openTaskCount,
                            mealCount: $0.mealCount)
                    )
                })
            let totals = CalendarRangeTotals(
                (start...end).map { days[$0] ?? .empty }, from: start,
                today: try #require(CalendarDays.epochDay(vector.today)))
            #expect(totals.summary == vector.summary, "\(vector.name)")
        }
    }

    @Test func sumsCentsAndCountsDinnerDays() {
        let days = [
            CalendarDay(
                actualSpend: 0.1, plannedSpend: 12.5, mealCount: 2, dinnerCount: 1, unslottedMealCount: 1),
            CalendarDay(actualSpend: 0.2, mealCount: 1, dinnerCount: 2),
            CalendarDay(actualSpend: -5, openTaskCount: 1, mealCount: 1, unslottedMealCount: 1),
        ]
        #expect(CalendarTotals.sum(Array(days.prefix(2))).actualSpend == 0.3)
        let total = CalendarTotals.sum(days)
        #expect(total.dayCount == 3)
        #expect(total.actualSpend == -4.7)
        #expect(total.plannedSpend == 12.5)
        #expect(total.dinnerDays == 2)
        #expect(total.unslottedMealCount == 2)
        #expect(total.mealCount == 4)
    }

    @Test func lateDaysFollowTheDueDay() {
        let today = CalendarDays.epochDay("2026-12-10")!
        let task = CalendarEntry(
            key: "task:TSK-1", kind: .task, recordID: "TSK-1", title: "Synthetic task", start: today - 10,
            end: today - 6, dueDay: today - 7)
        #expect(task.lateDays(today: today) == 7)
        #expect(task.lateDays(today: today - 7) == nil)
        let planned = CalendarEntry(
            key: "expense:EXP-1", kind: .expense, recordID: "EXP-1", title: "Synthetic bill",
            start: today - 2,
            end: today - 1, amount: 180, isPlanned: true, dueDay: today - 2)
        #expect(planned.facts(today: today).planned == .overdue)
        #expect(planned.event(today: today)?.dashed == true)
    }
}
