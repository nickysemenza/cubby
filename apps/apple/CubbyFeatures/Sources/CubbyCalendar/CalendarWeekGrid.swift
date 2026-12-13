import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Where every bar, chip and "+N more" sits in a week-row grid, from the shared layout engine:
/// spans break across rows (`segment`), each row stacks spans then single-day items by kind
/// priority (`stackRow`), and the rows share the height (`fitRows`). Pure; the view only draws it.
struct CalendarGridLayout {
    struct Bar: Identifiable {
        let id: String
        let entry: CalendarEntry?
        let title: String
        let color: Color
        let dashed: Bool
        let from: Int
        let to: Int
        let lane: Int
        let clippedStart: Bool
        let clippedEnd: Bool
    }

    struct Chip: Identifiable {
        var id: String { "\(entry.key)@\(col)" }
        let entry: CalendarEntry
        let col: Int
        let lane: Int
        let late: Int?
    }

    struct Row: Identifiable {
        let id: Int
        let days: [CalendarLayout.Cell]
        let bars: [Bar]
        let chips: [Chip]
        /// Per column: items left out under the cap.
        let overflow: [Int]
        let lanes: Int
        let height: Double
        /// Spans left out of the bars under `maxSpanLanes`; the gutter counts them, the day card lists them.
        let hiddenSpans: Int
    }

    /// Ongoing spans never take more than three lanes, so a busy household's projects can't push a
    /// day's own items out of the cell. Web keeps the same cap.
    static let maxSpanLanes = 3

    let placement: CalendarLayout.Placement
    let rows: [Row]

    init(
        window: CalendarWindow, model: CalendarModel, range: DayRange, weeksPerRow: Int, height: Double,
        header: Double, lanePitch: Double, spanKinds: Set<CalendarEntryKind>? = nil,
        includesChips: Bool = true
    ) {
        let today = model.today
        let placement = CalendarLayout.placeWeeks(range, weeksPerRow: weeksPerRow)
        self.placement = placement
        let visible = window.entries.values.filter(model.isVisible)
        // A late item rolled onto today draws there as a chip, never as a bar across its true dates.
        let spanEntries = visible.filter {
            $0.isMultiDay && !window.rolledKeys.contains($0.key) && (spanKinds?.contains($0.kind) ?? true)
        }
        let spanKeys = Set(spanEntries.map(\.key))
        var spans = spanEntries.map { CalendarLayout.Span(id: $0.key, start: $0.start, end: $0.end) }
        let showsSeasons = model.visibleKinds.contains(.planting) && (spanKinds?.contains(.planting) ?? true)
        if showsSeasons {
            spans += window.seasons.map {
                CalendarLayout.Span(id: "season:\($0.id)", start: $0.start, end: $0.end)
            }
        }
        let seasons = Dictionary(
            window.seasons.map { ("season:\($0.id)", $0) }, uniquingKeysWith: { a, _ in a })
        let runs = CalendarLayout.segment(spans, placement: placement)
        let runsByRow = Dictionary(grouping: runs, by: \.row)

        func priority(_ id: String) -> Double {
            if let entry = window.entries[id] { return entry.event(today: today)?.priority ?? 0 }
            return CalendarEntryKind.planting.spec?.event(.init()).priority ?? 0
        }

        struct Stack {
            let row: Int
            let cells: [CalendarLayout.Cell]
            let runs: [CalendarLayout.RowRun]
            let chips: [CalendarLayout.RowChip]
            let entries: [String: CalendarEntry]
            let hiddenSpans: Int
        }
        var stacks: [Stack] = []
        for row in 0..<placement.rows {
            let cells = Array(placement.cells(inRow: row))
            let allRuns = (runsByRow[row] ?? []).map {
                CalendarLayout.RowRun(id: $0.id, from: $0.from, to: $0.to, priority: priority($0.id))
            }
            let spanFit = CalendarLayout.stackRow(
                runs: allRuns, chips: [], cols: placement.cols, cap: Self.maxSpanLanes)
            let kept = Set(spanFit.runs.filter { $0.lane >= 0 }.map { "\($0.run.id)@\($0.run.from)" })
            let rowRuns = allRuns.filter { kept.contains("\($0.id)@\($0.from)") }
            let hiddenSpans = Set(allRuns.map(\.id)).subtracting(rowRuns.map(\.id)).count
            var chips: [CalendarLayout.RowChip] = []
            var entries: [String: CalendarEntry] = [:]
            for cell in cells where includesChips && !cell.out {
                guard let day = cell.day else { continue }
                for entry in window.entries(on: day, where: model.isVisible)
                where !spanKeys.contains(entry.key) {
                    chips.append(
                        .init(
                            id: "\(entry.key)@\(cell.col)", col: cell.col,
                            priority: entry.event(today: today)?.priority ?? 0, want: 1))
                    entries["\(entry.key)@\(cell.col)"] = entry
                }
            }
            stacks.append(
                Stack(
                    row: row, cells: cells, runs: rowRuns, chips: chips, entries: entries,
                    hiddenSpans: hiddenSpans))
        }

        let needs = stacks.map { stack in
            CalendarLayout.RowNeed(
                lanes: CalendarLayout.stackRow(
                    runs: stack.runs, chips: stack.chips, cols: placement.cols,
                    cap: CalendarLayout.unboundedLanes
                ).used, fixed: header)
        }
        let fitted = CalendarLayout.fitRows(needs, height: height, lanePitch: lanePitch, minLanes: 1)

        rows = stacks.enumerated().map { index, stack in
            var cap = fitted.cap
            var stacked = CalendarLayout.stackRow(
                runs: stack.runs, chips: stack.chips, cols: placement.cols, cap: cap)
            // A day's "+N more" counts only its own items; a span that loses its lane joins the
            // gutter's "+N ongoing".
            func dayOverflow(_ row: CalendarLayout.StackedRow) -> [Int] {
                var counts = Array(repeating: 0, count: placement.cols)
                for placed in row.chips where placed.lane < 0 && counts.indices.contains(placed.chip.col) {
                    counts[placed.chip.col] += 1
                }
                return counts
            }
            // Room for the "+N more" line: give up the last lane, down to none, when a day overflowed.
            if dayOverflow(stacked).contains(where: { $0 > 0 }), cap > 0 {
                cap -= 1
                stacked = CalendarLayout.stackRow(
                    runs: stack.runs, chips: stack.chips, cols: placement.cols, cap: cap)
            }
            let overflow = dayOverflow(stacked)
            let droppedSpans = Set(stacked.runs.filter { $0.lane < 0 }.map(\.run.id)).count
            let bars = stacked.runs.compactMap { placed -> Bar? in
                guard placed.lane >= 0,
                    let run = (runsByRow[stack.row] ?? []).first(where: {
                        $0.id == placed.run.id && $0.from == placed.run.from
                    })
                else { return nil }
                if let entry = window.entries[placed.run.id] {
                    let event = entry.event(today: today)
                    return Bar(
                        id: "\(entry.key)#\(run.from)", entry: entry, title: entry.title,
                        color: CalendarStyle.color(entry, today: today), dashed: event?.dashed ?? false,
                        from: run.from, to: run.to, lane: placed.lane, clippedStart: run.clippedStart,
                        clippedEnd: run.clippedEnd)
                }
                let season = seasons[placed.run.id]
                return Bar(
                    id: "\(placed.run.id)#\(run.from)", entry: nil, title: season?.title ?? "Planting",
                    color: CalendarStyle.color(.planting), dashed: season?.openEnded ?? false, from: run.from,
                    to: run.to, lane: placed.lane, clippedStart: run.clippedStart, clippedEnd: run.clippedEnd)
            }
            let chips = stacked.chips.compactMap { placed -> Chip? in
                guard placed.lane >= 0, let entry = stack.entries[placed.chip.id] else { return nil }
                return Chip(
                    entry: entry, col: placed.chip.col, lane: placed.lane, late: entry.lateDays(today: today))
            }
            return Row(
                id: stack.row, days: stack.cells, bars: bars, chips: chips, overflow: overflow,
                lanes: cap,
                height: fitted.heights.indices.contains(index) ? fitted.heights[index] : header,
                hiddenSpans: stack.hiddenSpans + droppedSpans)
        }
    }
}

/// The grid's base metrics before Dynamic Type scales them: denser on Mac, where a pointer picks a
/// day, and roomier on iPad, where a finger does.
enum CalendarGridMetrics {
    #if os(macOS)
        static let lanePitch: CGFloat = 16
        static let header: CGFloat = 28
        static let gutterWidth: CGFloat = 72
    #else
        static let lanePitch: CGFloat = 18
        static let header: CGFloat = 34
        static let gutterWidth: CGFloat = 76
    #endif
}

/// iPad and Mac Week, 2W, 4W, Month and Quarter: week rows, Sunday first, laned span bars over
/// single-day items, "+N more" where a day runs out of room, and a trailing week gutter with
/// Spent, Planned, Dinners x/7 and open tasks. The grid never reflows for the day card.
struct CalendarWeekGrid: View {
    let model: CalendarModel
    let window: CalendarWindow
    let onSelect: (EpochDay) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @ScaledMetric(relativeTo: .caption) private var lanePitch: CGFloat = CalendarGridMetrics.lanePitch
    @ScaledMetric(relativeTo: .subheadline) private var header: CGFloat = CalendarGridMetrics.header
    @ScaledMetric(relativeTo: .caption) private var gutterWidth: CGFloat = CalendarGridMetrics.gutterWidth

    private var showsGutter: Bool { model.period != .quarter }
    private var orchard: CubbyOrchardStyle { CubbyOrchardStyle(colorScheme: colorScheme) }

    var body: some View {
        let range = model.period == .month ? model.range.visible : model.range.active
        VStack(spacing: 0) {
            weekdayHeader
            GeometryReader { proxy in
                let gutter = showsGutter ? gutterWidth : 0
                let layout = CalendarGridLayout(
                    window: window, model: model, range: range, weeksPerRow: 1, height: proxy.size.height,
                    header: header, lanePitch: lanePitch)
                let colWidth = max(1, (proxy.size.width - gutter) / CGFloat(layout.placement.cols))
                ScrollView(.vertical) {
                    VStack(spacing: 0) {
                        ForEach(layout.rows) { row in
                            HStack(spacing: 0) {
                                rowView(row, colWidth: colWidth)
                                if showsGutter { gutterView(row).frame(width: gutter) }
                            }
                            .frame(height: row.height)
                            .overlay(alignment: .bottom) {
                                Rectangle().fill(orchard.hairline).frame(height: CubbyTokens.hairlineWidth)
                            }
                        }
                    }
                }
                .scrollBounceBehavior(.basedOnSize)
            }
        }
        .background(orchard.canvas)
    }

    private var weekdayHeader: some View {
        HStack(spacing: 0) {
            ForEach(Array(CalendarStyle.weekdaySymbols(short: false).enumerated()), id: \.offset) { _, name in
                Text(name.uppercased())
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(orchard.secondaryInk)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.leading, CubbyTokens.Space.sm)
            }
            if showsGutter {
                Text("WEEK").font(.caption2.weight(.semibold)).foregroundStyle(orchard.secondaryInk)
                    .frame(width: gutterWidth, alignment: .leading)
            }
        }
        .padding(.vertical, CubbyTokens.Space.xs)
        .background(orchard.tray)
        .overlay(alignment: .bottom) {
            Rectangle().fill(orchard.hairline).frame(height: CubbyTokens.hairlineWidth)
        }
        .accessibilityHidden(true)
    }

    private func rowView(_ row: CalendarGridLayout.Row, colWidth: CGFloat) -> some View {
        ZStack(alignment: .topLeading) {
            HStack(spacing: 0) {
                ForEach(row.days, id: \.col) { cell in
                    dayCell(cell, overflow: row.overflow[cell.col], lanes: row.lanes)
                        .frame(width: colWidth, height: row.height)
                }
            }
            ForEach(row.bars) { bar in
                CalendarSpanBar(bar: bar)
                    .frame(width: max(0, CGFloat(bar.to - bar.from) * colWidth - 4), height: lanePitch - 3)
                    .offset(x: CGFloat(bar.from) * colWidth + 2, y: header + CGFloat(bar.lane) * lanePitch)
            }
            ForEach(row.chips) { chip in
                CalendarChip(chip: chip, today: model.today)
                    .frame(width: max(0, colWidth - 8), height: lanePitch, alignment: .leading)
                    .offset(x: CGFloat(chip.col) * colWidth + 4, y: header + CGFloat(chip.lane) * lanePitch)
            }
        }
        .frame(height: row.height, alignment: .topLeading)
        .clipped()
    }

    private func dayCell(_ cell: CalendarLayout.Cell, overflow: Int, lanes: Int) -> some View {
        let day = cell.day ?? 0
        let inActive = model.range.active.contains(day)
        let selected = model.selectedDay == day
        let isToday = day == model.today
        let summary = window.day(day)
        let count = window.entries(on: day, where: model.isVisible).count
        return Button {
            onSelect(day)
        } label: {
            VStack(alignment: .leading, spacing: 0) {
                dayHeading(day, inActive: inActive, isToday: isToday, summary: summary)
                    .frame(height: header)
                Spacer(minLength: 0)
                if overflow > 0 {
                    Text("+\(overflow) more")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(orchard.accent)
                        .frame(height: lanePitch, alignment: .leading)
                }
            }
            .padding(.horizontal, CubbyTokens.Space.xs)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .background(selected ? orchard.well : inActive ? orchard.canvas : orchard.tray)
            .overlay {
                if selected {
                    Rectangle().strokeBorder(orchard.accent, lineWidth: 2)
                }
            }
            .overlay(alignment: .trailing) {
                Rectangle().fill(orchard.hairline).frame(width: CubbyTokens.hairlineWidth)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(
            CalendarStyle.accessibilityLabel(
                day: day, summary: summary, visibleCount: count, today: model.today)
        )
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityHint("Shows the day")
    }

    private func dayHeading(_ day: EpochDay, inActive: Bool, isToday: Bool, summary: CalendarDay) -> some View
    {
        let number = CalendarDays.civil(day).day
        let date = Text(number == 1 ? CalendarStyle.monthDay(day) : String(number))
            .font(.subheadline.weight(isToday ? .bold : .regular).monospacedDigit())
            .foregroundStyle(
                isToday
                    ? orchard.onAccent
                    : inActive ? orchard.ink : orchard.secondaryInk
            )
            .padding(.horizontal, isToday ? 6 : 0)
            .background { if isToday { Capsule().fill(orchard.accent) } }
        let money = Text(CalendarStyle.money(summary.actualSpend + summary.plannedSpend))
            .font(.caption2.monospacedDigit())
            .foregroundStyle(
                summary.plannedSpend != 0 ? CubbyTokens.warningInk : orchard.secondaryInk
            )
            .lineLimit(1)
        return ViewThatFits(in: .horizontal) {
            HStack(spacing: CubbyTokens.Space.xs) {
                date.fixedSize()
                Spacer(minLength: 0)
                if summary.actualSpend != 0 || summary.plannedSpend != 0 { money.fixedSize() }
            }
            VStack(alignment: .leading, spacing: 0) {
                date.lineLimit(1).minimumScaleFactor(0.75)
                if summary.actualSpend != 0 || summary.plannedSpend != 0 {
                    money.minimumScaleFactor(0.75)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func gutterView(_ row: CalendarGridLayout.Row) -> some View {
        let days = row.days.compactMap(\.day)
        let totals = window.totals(DayRange(start: days.first ?? 0, end: (days.last ?? 0) + 1))
        return VStack(alignment: .leading, spacing: 2) {
            if totals.actualSpend != 0 {
                Text(CalendarStyle.money(totals.actualSpend)).foregroundStyle(orchard.ink)
            }
            if totals.plannedSpend != 0 {
                Text("\(CalendarStyle.money(totals.plannedSpend)) planned").foregroundStyle(
                    CubbyTokens.warningInk)
            }
            if model.showsDinners {
                Text("Dinners \(totals.dinnerDays)/\(days.count)")
                    .foregroundStyle(orchard.secondaryInk)
                if totals.unslottedMealCount > 0 {
                    Text("\(totals.unslottedMealCount) unslotted").foregroundStyle(orchard.secondaryInk)
                }
            }
            if totals.openTaskCount > 0 {
                Text("\(totals.openTaskCount) open").foregroundStyle(orchard.secondaryInk)
            }
            if row.hiddenSpans > 0 {
                Text("+\(row.hiddenSpans) ongoing").foregroundStyle(orchard.secondaryInk)
            }
        }
        .font(.caption2.monospacedDigit())
        .lineLimit(1)
        .minimumScaleFactor(0.8)
        .padding(.top, CubbyTokens.Space.xs)
        .padding(.leading, CubbyTokens.Space.xs)
        .frame(maxHeight: .infinity, alignment: .topLeading)
        .background(orchard.well)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Week of \(CalendarStyle.monthDay(days.first ?? 0))")
        .accessibilityValue(gutterSpokenTotals(totals, dayCount: days.count, hiddenSpans: row.hiddenSpans))
    }

    /// The gutter's visible figures as one spoken value, so replacing the label keeps the totals.
    private func gutterSpokenTotals(_ totals: CalendarTotals, dayCount: Int, hiddenSpans: Int) -> String {
        var parts: [String] = []
        if totals.actualSpend != 0 { parts.append("\(CalendarStyle.money(totals.actualSpend)) spent") }
        if totals.plannedSpend != 0 { parts.append("\(CalendarStyle.money(totals.plannedSpend)) planned") }
        if model.showsDinners {
            parts.append("Dinners \(totals.dinnerDays) of \(dayCount)")
            if totals.unslottedMealCount > 0 { parts.append("\(totals.unslottedMealCount) unslotted") }
        }
        if totals.openTaskCount > 0 { parts.append("\(totals.openTaskCount) open") }
        if hiddenSpans > 0 { parts.append("\(hiddenSpans) more ongoing") }
        return parts.joined(separator: ", ")
    }
}

/// A span bar: a quiet tint of its kind with its name, square where it continues past a row.
struct CalendarSpanBar: View {
    let bar: CalendarGridLayout.Bar

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let shape = UnevenRoundedRectangle(
            topLeadingRadius: bar.clippedStart ? 0 : 4, bottomLeadingRadius: bar.clippedStart ? 0 : 4,
            bottomTrailingRadius: bar.clippedEnd ? 0 : 4, topTrailingRadius: bar.clippedEnd ? 0 : 4)
        HStack(spacing: 4) {
            if bar.clippedStart { Image(.chevronLeft).font(.system(size: 7, weight: .bold)) }
            Text(bar.title).font(.caption2.weight(.semibold)).lineLimit(1)
            Spacer(minLength: 0)
            if bar.clippedEnd { Image(.chevronRight).font(.system(size: 7, weight: .bold)) }
        }
        .foregroundStyle(CubbyOrchardStyle(colorScheme: colorScheme).ink)
        .padding(.horizontal, 6)
        .frame(maxHeight: .infinity)
        .background(shape.fill(bar.color.opacity(bar.dashed ? 0.08 : 0.2)))
        .overlay {
            if bar.dashed {
                shape.strokeBorder(bar.color, style: StrokeStyle(lineWidth: 1, dash: [3, 2]))
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

/// A single-day item in a grid cell: tinted mark and one line of title.
struct CalendarChip: View {
    let chip: CalendarGridLayout.Chip
    let today: EpochDay

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let entry = chip.entry
        let orchard = CubbyOrchardStyle(colorScheme: colorScheme)
        HStack(spacing: 4) {
            Image(CalendarStyle.symbol(entry, today: today))
                .font(.system(size: 9, weight: .semibold))
                .foregroundStyle(
                    chip.late != nil ? CubbyTokens.urgency : CalendarStyle.color(entry, today: today))
            Text(entry.title)
                .font(.caption)
                .foregroundStyle(
                    chip.late != nil
                        ? CubbyTokens.urgency
                        : entry.isDone ? orchard.secondaryInk : orchard.ink
                )
                .strikethrough(entry.isDone && entry.kind == .task)
                .lineLimit(1)
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}
