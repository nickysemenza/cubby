/// The calendar's layout engine, mirroring `packages/schemas/src/values/calendar-layout/layout.ts`: where
/// each day sits, how a multi-day span breaks across rows, which lane each bar and chip takes, and
/// how many lanes each row can afford. Pure functions over day integers and column indexes; text
/// widths come in as a number of columns (`want`). Pinned by `calendar-layout.json`.
import CubbyKitCore

public enum CalendarLayout {
    /// No row stacks deeper than this: a `cap` at or above it is no cap.
    public static let unboundedLanes = 64
    /// Columns in a month row: one per day of the longest month.
    public static let monthRowColumns = 31

    public struct Cell: Hashable, Sendable {
        /// Nil in unused month or continuous row cells.
        public let day: EpochDay?
        public let row: Int
        public let col: Int
        /// Render-only padding: outside the range, never read from the server.
        public let out: Bool
    }

    public struct Placement: Hashable, Sendable {
        public enum Kind: Hashable, Sendable { case weeks, months, continuous }
        public let kind: Kind
        public let range: DayRange
        public let cols: Int
        public let rows: Int
        /// Row-major, `rows * cols` long.
        public let cells: [Cell]
        /// In-range days only.
        public let position: [EpochDay: Cell]

        public func cells(inRow row: Int) -> ArraySlice<Cell> {
            cells[(row * cols)..<((row + 1) * cols)]
        }
    }

    /// Weeks-aligned rows of `7 * weeksPerRow` columns, Sunday first. The grid starts on the
    /// Sunday on or before the range and runs to the end of the last row, so the leading and
    /// trailing cells outside the range are `out`.
    public static func placeWeeks(_ range: DayRange, weeksPerRow: Int) -> Placement {
        let cols = 7 * weeksPerRow
        let first = CalendarDays.startOfWeek(range.start)
        let span = range.end - first
        let rows = max(0, (span + cols - 1) / cols)
        var cells: [Cell] = []
        cells.reserveCapacity(rows * cols)
        var position: [EpochDay: Cell] = [:]
        for index in 0..<(rows * cols) {
            let day = first + index
            let out = day < range.start || day >= range.end
            let cell = Cell(day: day, row: index / cols, col: index % cols, out: out)
            cells.append(cell)
            if !out { position[day] = cell }
        }
        return Placement(kind: .weeks, range: range, cols: cols, rows: rows, cells: cells, position: position)
    }

    /// One row per calendar month the range touches, 31 columns, a day in the column of its day of
    /// month. Cells the range or the month does not reach are `out` with no day.
    public static func placeMonths(_ range: DayRange) -> Placement {
        var cells: [Cell] = []
        var position: [EpochDay: Cell] = [:]
        var row = 0
        var day = range.start
        while day < range.end {
            let month = CalendarDays.civil(day)
            for col in 0..<monthRowColumns {
                let civil = day < range.end ? CalendarDays.civil(day) : nil
                let placed =
                    civil.map { $0.year == month.year && $0.month == month.month && $0.day == col + 1 }
                    ?? false
                let cell = Cell(day: placed ? day : nil, row: row, col: col, out: !placed)
                cells.append(cell)
                if placed {
                    position[day] = cell
                    day += 1
                }
            }
            row += 1
        }
        return Placement(
            kind: .months, range: range, cols: monthRowColumns, rows: row, cells: cells, position: position)
    }

    /// Consecutive days starting at the range's first day, with empty cells completing the last row.
    public static func placeContinuous(_ range: DayRange, cols: Int) -> Placement {
        let rows = cols > 0 ? (range.count + cols - 1) / cols : 0
        var cells: [Cell] = []
        var position: [EpochDay: Cell] = [:]
        for index in 0..<(rows * cols) {
            let day = range.start + index
            let placed = day < range.end
            let cell = Cell(day: placed ? day : nil, row: index / cols, col: index % cols, out: !placed)
            cells.append(cell)
            if placed { position[day] = cell }
        }
        return Placement(
            kind: .continuous, range: range, cols: cols, rows: rows, cells: cells, position: position)
    }

    public struct Span: Hashable, Sendable {
        public let id: String
        public let start: EpochDay
        public let end: EpochDay

        public init(id: String, start: EpochDay, end: EpochDay) {
            self.id = id
            self.start = start
            self.end = end
        }
    }

    /// One row's worth of a span: columns `from` up to but not including `to`.
    public struct SpanRun: Hashable, Sendable {
        public let id: String
        public let row: Int
        public let from: Int
        public var to: Int
        public let firstDay: EpochDay
        public var lastDay: EpochDay
        /// The span began before this run: it continues from an earlier row or before the range.
        public let clippedStart: Bool
        /// The span carries on after this run.
        public var clippedEnd: Bool
    }

    /// Breaks each span into runs of adjacent cells, one per row it crosses, in span order then
    /// day order. Days outside the placement's range are dropped.
    public static func segment(_ spans: [Span], placement: Placement) -> [SpanRun] {
        var runs: [SpanRun] = []
        for span in spans {
            let first = runs.count
            var open: Int?
            let from = max(span.start, placement.range.start)
            let to = min(span.end, placement.range.end)
            var day = from
            while day < to {
                defer { day += 1 }
                guard let cell = placement.position[day] else { continue }
                if let index = open, runs[index].row == cell.row, runs[index].to == cell.col {
                    runs[index].to += 1
                    runs[index].lastDay = day
                    continue
                }
                runs.append(
                    SpanRun(
                        id: span.id, row: cell.row, from: cell.col, to: cell.col + 1, firstDay: day,
                        lastDay: day, clippedStart: day != span.start, clippedEnd: false))
                open = runs.count - 1
            }
            for index in first..<runs.count {
                runs[index].clippedEnd = runs[index].lastDay + 1 != span.end
            }
        }
        return runs
    }

    /// A bar to stack in one row. Higher `priority` takes a lane first.
    public struct RowRun: Hashable, Sendable {
        public let id: String
        public let from: Int
        public let to: Int
        public let priority: Double

        public init(id: String, from: Int, to: Int, priority: Double) {
            self.id = id
            self.from = from
            self.to = to
            self.priority = priority
        }
    }

    /// A single-day chip. `want` is its label's width in columns, at least 1.
    public struct RowChip: Hashable, Sendable {
        public let id: String
        public let col: Int
        public let priority: Double
        public let want: Int

        public init(id: String, col: Int, priority: Double, want: Int) {
            self.id = id
            self.col = col
            self.priority = priority
            self.want = want
        }
    }

    public struct PlacedRun: Hashable, Sendable {
        public let run: RowRun
        /// -1 for an overflowed run.
        public var lane: Int
    }

    public struct PlacedChip: Hashable, Sendable {
        public let chip: RowChip
        /// -1 for an overflowed chip.
        public var lane: Int
        /// The columns its label covers.
        public var span: Int
    }

    public struct StackedRow: Hashable, Sendable {
        /// Lanes in use, counting from the top.
        public let used: Int
        /// Items that found no lane under the cap, counted on their first column.
        public let overflow: [Int]
        /// Input order.
        public let runs: [PlacedRun]
        /// Input order.
        public let chips: [PlacedChip]
    }

    /// Stacks one row. Runs go first, then chips, each in priority order into the first lane with
    /// room (first fit). Ties keep runs left to right with the longer run first, and chips left to
    /// right; a remaining tie keeps input order. A placed chip then spills its label into the free
    /// cells that follow it in its lane. What finds no lane under `cap` is counted in `overflow`.
    /// `blocked` marks columns a label may not spill into; `relocate` moves a chip whose label is
    /// still cut short to a deeper lane with room for more of it.
    public static func stackRow(
        runs: [RowRun], chips: [RowChip], cols: Int, cap: Int, blocked: [Bool] = [], relocate: Bool = false
    ) -> StackedRow {
        let limit = max(0, min(cap, unboundedLanes))
        var lanes: [[Bool]] = []
        var overflow = Array(repeating: 0, count: max(0, cols))

        func ensure(_ index: Int) {
            while lanes.count <= index { lanes.append(Array(repeating: false, count: max(0, cols))) }
        }
        func free(_ index: Int, _ from: Int, _ to: Int) -> Bool {
            ensure(index)
            for col in from..<max(from, to) where col >= 0 && col < cols && lanes[index][col] {
                return false
            }
            return true
        }
        func mark(_ index: Int, _ from: Int, _ to: Int, _ value: Bool) {
            ensure(index)
            for col in from..<max(from, to) where col >= 0 && col < cols { lanes[index][col] = value }
        }
        func firstFit(_ from: Int, _ to: Int, start: Int = 0) -> Int {
            var index = start
            while index < limit {
                if free(index, from, to) { return index }
                index += 1
            }
            return -1
        }
        func bump(_ col: Int) {
            if col >= 0 && col < cols { overflow[col] += 1 }
        }

        var placedRuns = runs.map { PlacedRun(run: $0, lane: -1) }
        let runOrder = placedRuns.indices.sorted { a, b in
            let x = placedRuns[a].run
            let y = placedRuns[b].run
            if x.priority != y.priority { return x.priority > y.priority }
            if x.from != y.from { return x.from < y.from }
            if x.to - x.from != y.to - y.from { return x.to - x.from > y.to - y.from }
            return a < b
        }
        for index in runOrder {
            let run = placedRuns[index].run
            let lane = firstFit(run.from, run.to)
            placedRuns[index].lane = lane
            if lane < 0 { bump(run.from) } else { mark(lane, run.from, run.to, true) }
        }

        var placedChips = chips.map { PlacedChip(chip: $0, lane: -1, span: 1) }
        let chipOrder = placedChips.indices.sorted { a, b in
            let x = placedChips[a].chip
            let y = placedChips[b].chip
            if x.priority != y.priority { return x.priority > y.priority }
            if x.col != y.col { return x.col < y.col }
            return a < b
        }
        for index in chipOrder {
            let chip = placedChips[index].chip
            let lane = firstFit(chip.col, chip.col + 1)
            placedChips[index].lane = lane
            if lane < 0 { bump(chip.col) } else { mark(lane, chip.col, chip.col + 1, true) }
        }
        // The widest a chip's label may grow from its own column: inside the row and short of the
        // first blocked column.
        func reach(_ chip: RowChip) -> Int {
            var width = 1
            while width < chip.want && chip.col + width < cols
                && !(blocked.indices.contains(chip.col + width) && blocked[chip.col + width])
            {
                width += 1
            }
            return width
        }
        for index in chipOrder where placedChips[index].lane >= 0 {
            let chip = placedChips[index].chip
            let widest = reach(chip)
            let lane = placedChips[index].lane
            while placedChips[index].span < widest {
                let next = chip.col + placedChips[index].span
                guard free(lane, next, next + 1) else { break }
                mark(lane, next, next + 1, true)
                placedChips[index].span += 1
            }
        }
        if relocate {
            for index in chipOrder where placedChips[index].lane >= 0 {
                let chip = placedChips[index].chip
                let widest = reach(chip)
                guard placedChips[index].span < widest else { continue }
                let deeper = firstFit(chip.col, chip.col + widest, start: placedChips[index].lane + 1)
                guard deeper >= 0 else { continue }
                mark(placedChips[index].lane, chip.col, chip.col + placedChips[index].span, false)
                mark(deeper, chip.col, chip.col + widest, true)
                placedChips[index].lane = deeper
                placedChips[index].span = widest
            }
        }

        var used = 0
        for (index, taken) in lanes.enumerated() where taken.contains(true) { used = index + 1 }
        return StackedRow(used: used, overflow: overflow, runs: placedRuns, chips: placedChips)
    }

    /// What one row asks for: `lanes` it would use uncapped, over a `fixed` height for its header.
    public struct RowNeed: Hashable, Sendable {
        public let lanes: Int
        public let fixed: Double

        public init(lanes: Int, fixed: Double) {
            self.lanes = lanes
            self.fixed = fixed
        }
    }

    public struct FittedRows: Hashable, Sendable {
        /// Lanes every row may use.
        public let cap: Int
        /// One per row; spare height is shared equally.
        public let heights: [Double]
    }

    /// Finds the deepest lane cap at which every row fits `height`, then shares any height left
    /// over equally between the rows. The cap never drops below `minLanes`.
    public static func fitRows(_ needs: [RowNeed], height: Double, lanePitch: Double, minLanes: Int = 0)
        -> FittedRows
    {
        func heightAt(_ need: RowNeed, _ lanes: Int) -> Double {
            need.fixed + Double(min(need.lanes, lanes)) * lanePitch
        }
        func total(_ lanes: Int) -> Double { needs.reduce(0) { $0 + heightAt($1, lanes) } }
        var cap = needs.reduce(minLanes) { max($0, $1.lanes) }
        while cap > minLanes && total(cap) > height { cap -= 1 }
        let spare = needs.isEmpty ? 0 : max(0, height - total(cap)) / Double(needs.count)
        return FittedRows(cap: cap, heights: needs.map { heightAt($0, cap) + spare })
    }

    /// An interval on a continuous axis: `start` up to but not including `end`.
    public struct LaneInterval: Hashable, Sendable {
        public let id: String
        public let start: Double
        public let end: Double

        public init(id: String, start: Double, end: Double) {
            self.id = id
            self.start = start
            self.end = end
        }
    }

    /// First-fit lanes for intervals on one axis. Earlier starts go first, the longer of two that
    /// start together first; a remaining tie keeps input order. Returns lanes in input order.
    public static func stackIntervals(_ intervals: [LaneInterval]) -> (lanes: Int, placed: [Int]) {
        var ends: [Double] = []
        var placed = Array(repeating: 0, count: intervals.count)
        let order = intervals.indices.sorted { a, b in
            let x = intervals[a]
            let y = intervals[b]
            if x.start != y.start { return x.start < y.start }
            if x.end != y.end { return x.end > y.end }
            return a < b
        }
        for index in order {
            let interval = intervals[index]
            var lane = ends.firstIndex { $0 <= interval.start } ?? -1
            if lane < 0 {
                lane = ends.count
                ends.append(interval.end)
            } else {
                ends[lane] = interval.end
            }
            placed[index] = lane
        }
        return (ends.count, placed)
    }
}
