import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The Year lenses: what the heat on each day measures. Events draws no heat.
enum CalendarShade: String, CaseIterable, Identifiable {
    case events, spend, cooking, busyness

    var id: String { rawValue }

    var title: String {
        switch self {
        case .events: "Events"
        case .spend: "Spend"
        case .cooking: "Cooking"
        case .busyness: "Busy"
        }
    }

    /// The lens hue: money in Finance's steel blue, cooking in Cook's cinnamon, busyness in Plan.
    var color: Color {
        switch self {
        case .events, .busyness: AppDomain.plan.color
        case .spend: AppDomain.finance.color
        case .cooking: AppDomain.cook.color
        }
    }

    func value(_ day: CalendarDay) -> Double {
        switch self {
        case .events: 0
        // Refunds and credits never shade a day.
        case .spend: max(0, day.actualSpend)
        case .cooking: Double(day.mealCount)
        case .busyness: Double(day.itemKeys.count(where: { !$0.hasPrefix("event:") }))
        }
    }
}

/// Bins a lens into the five heat steps over a window. A square root keeps one rent or tax day
/// from washing every other day out to the first step.
struct CalendarHeat {
    let shade: CalendarShade
    private let peak: Double

    init(shade: CalendarShade, window: CalendarWindow, range: DayRange) {
        self.shade = shade
        peak = (range.start..<range.end).map { shade.value(window.day($0)) }.max() ?? 0
    }

    func step(_ day: CalendarDay) -> Int {
        let value = shade.value(day)
        guard value > 0, peak > 0 else { return 0 }
        return min(
            CubbyTokens.heatStepCount,
            max(1, Int((Double(CubbyTokens.heatStepCount) * (value / peak).squareRoot()).rounded(.up))))
    }

    func fill(_ day: CalendarDay, colorScheme: ColorScheme, empty: Color = .clear) -> Color {
        let step = step(day)
        guard step > 0 else { return empty }
        return shade.color.opacity(CubbyTokens.heatFraction(step: step, colorScheme: colorScheme))
    }
}

/// The lens picker and its five-step legend.
struct CalendarShadeBar: View {
    @Binding var shade: CalendarShade
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        // Beside the picker when it fits (iPad, Mac); under it on iPhone, never squeezed.
        ViewThatFits(in: .horizontal) {
            HStack(spacing: CubbyTokens.Space.md) {
                picker.fixedSize()
                legend.fixedSize()
            }
            VStack(spacing: CubbyTokens.Space.xs) {
                if dynamicTypeSize.isAccessibilitySize {
                    ScrollView(.horizontal) {
                        picker
                    }
                    .scrollIndicators(.hidden)
                } else {
                    picker
                }
                legend
            }
        }
    }

    private var picker: some View {
        Picker("Shade", selection: $shade) {
            ForEach(CalendarShade.allCases) { Text($0.title).tag($0) }
        }
        .pickerStyle(.segmented)
    }

    @ViewBuilder
    private var legend: some View {
        if shade != .events {
            HStack(spacing: CubbyTokens.Space.xs) {
                Text("Less").font(.caption2).foregroundStyle(CubbyTokens.graphiteSecondary)
                ForEach(1...CubbyTokens.heatStepCount, id: \.self) { step in
                    // token-ok: micro-geometry corner radius smaller than chip token
                    RoundedRectangle(cornerRadius: 2)
                        .fill(
                            shade.color.opacity(
                                CubbyTokens.heatFraction(step: step, colorScheme: colorScheme))
                        )
                        .frame(width: 12, height: 12)
                }
                Text("More").font(.caption2).foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Legend: lighter is less \(shade.title.lowercased()), darker is more")
        }
    }
}

/// iPad and Mac Year: weeks aligned four to a row, heat by lens, long projects and garden seasons
/// as bars, month starts labelled. Drag across days to select a range; its summary opens in the
/// floating card.
struct CalendarYearGrid: View {
    let model: CalendarModel
    let window: CalendarWindow
    let shade: CalendarShade
    @Binding var selection: DayRange?
    let onSelectDay: (EpochDay) -> Void
    let onSelectRange: (DayRange) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @ScaledMetric(relativeTo: .caption2) private var dayHeaderHeight: CGFloat = 24
    @ScaledMetric(relativeTo: .caption2) private var lanePitch: CGFloat = 14
    @ScaledMetric(relativeTo: .caption2) private var minimumRowHeight: CGFloat = 44
    @State private var dragStart: EpochDay?

    var body: some View {
        let range = model.range.active
        GeometryReader { proxy in
            let placement = model.yearLayout.placement(in: range)
            let colWidth = max(CubbyTokens.touchTarget, proxy.size.width / CGFloat(placement.cols))
            let rowHeight = max(
                minimumRowHeight, dayHeaderHeight + 3 * lanePitch,
                proxy.size.height / CGFloat(max(1, placement.rows)))
            let heat = CalendarHeat(shade: shade, window: window, range: range)
            VStack(alignment: .leading, spacing: 0) {
                #if os(iOS)
                    CalendarYearRangePicker(range: range) { selected in
                        selection = selected
                        onSelectRange(selected)
                    }
                    .id(range)
                    .padding(.horizontal, CubbyTokens.Space.md)
                #endif
                grid(placement: placement, heat: heat, colWidth: colWidth, rowHeight: rowHeight)
            }
        }
        .background(CubbyTokens.surface)
    }

    private func grid(
        placement: CalendarLayout.Placement, heat: CalendarHeat,
        colWidth: CGFloat, rowHeight: CGFloat
    ) -> some View {
        let layout = CalendarGridLayout(
            window: window, model: model, placement: placement,
            height: Double(placement.rows) * (rowHeight - dayHeaderHeight), header: 0, lanePitch: lanePitch,
            spanKinds: [.project, .planting, .task, .expense, .event], chipKinds: [.event],
            fixedLaneCap: max(1, Int((rowHeight - dayHeaderHeight) / lanePitch) - 1))
        return ScrollView([.vertical, .horizontal]) {
            VStack(spacing: 0) {
                ForEach(layout.rows) { row in
                    ZStack(alignment: .topLeading) {
                        HStack(spacing: 0) {
                            ForEach(row.days, id: \.col) { cell in
                                yearCell(cell, heat: heat).frame(width: colWidth, height: rowHeight)
                            }
                        }
                        ForEach(row.chips) { chip in
                            CalendarChip(chip: chip, today: model.today)
                                .frame(width: colWidth - 2, height: lanePitch - 2)
                                .offset(
                                    x: CGFloat(chip.col) * colWidth + 1,
                                    y: dayHeaderHeight + CGFloat(chip.lane) * lanePitch)
                        }
                        ForEach(row.days.filter { row.overflow[$0.col] > 0 }, id: \.col) { cell in
                            Text("+\(row.overflow[cell.col])")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                                .frame(width: colWidth, height: lanePitch)
                                .offset(x: CGFloat(cell.col) * colWidth, y: rowHeight - lanePitch)
                                .allowsHitTesting(false)
                                .accessibilityHidden(true)
                        }
                        ForEach(row.bars) { bar in
                            CalendarSpanBar(bar: bar)
                                .frame(
                                    width: max(0, CGFloat(bar.to - bar.from) * colWidth - 2),
                                    height: lanePitch - 2
                                )
                                .offset(
                                    x: CGFloat(bar.from) * colWidth + 1,
                                    y: dayHeaderHeight + CGFloat(bar.lane) * lanePitch
                                )
                        }
                    }
                    .frame(height: rowHeight, alignment: .topLeading)
                    .clipped()
                }
            }
            .contentShape(Rectangle())
            #if os(macOS)
                .gesture(
                    DragGesture(minimumDistance: 6, coordinateSpace: .local)
                        .onChanged { value in
                            guard let start = day(at: value.startLocation, placement, colWidth, rowHeight),
                                let end = day(at: value.location, placement, colWidth, rowHeight)
                            else { return }
                            dragStart = start
                            selection = DayRange(start: min(start, end), end: max(start, end) + 1)
                        }
                        .onEnded { _ in
                            guard dragStart != nil else { return }
                            dragStart = nil
                            if let selection, selection.count > 1 { onSelectRange(selection) }
                        }
                )
            #endif
        }
        .scrollBounceBehavior(.basedOnSize)
    }

    private func day(
        at point: CGPoint, _ placement: CalendarLayout.Placement, _ colWidth: CGFloat, _ rowHeight: CGFloat
    ) -> EpochDay? {
        let row = Int(point.y / rowHeight)
        let col = Int(point.x / colWidth)
        guard point.x >= 0, point.y >= 0, row < placement.rows, col < placement.cols else { return nil }
        let cell = placement.cells[row * placement.cols + col]
        guard !cell.out, let day = cell.day else { return nil }
        return day
    }

    @ViewBuilder
    private func yearCell(_ cell: CalendarLayout.Cell, heat: CalendarHeat) -> some View {
        if let day = cell.day {
            yearDay(day, out: cell.out, heat: heat)
        } else {
            Rectangle().fill(CubbyTokens.well).accessibilityHidden(true)
        }
    }

    private func yearDay(_ day: EpochDay, out: Bool, heat: CalendarHeat) -> some View {
        let summary = window.day(day)
        let isToday = day == model.today
        let civil = CalendarDays.civil(day)
        let inSelection = selection?.contains(day) ?? false
        let isSelectedDay = model.selectedDay == day && selection == nil
        let heatStep = out ? 0 : heat.step(summary)
        return Button {
            selection = nil
            onSelectDay(day)
        } label: {
            VStack(alignment: .leading, spacing: 0) {
                Text(civil.day == 1 ? CalendarStyle.monthName(day, wide: false) : "\(civil.day)")
                    .font(.caption2.weight(civil.day == 1 ? .bold : .regular).monospacedDigit())
                    .foregroundStyle(
                        out
                            ? (civil.day == 1
                                ? CubbyTokens.cta : CubbyTokens.graphiteSecondary.opacity(0.5))
                            : heatStep > 0
                                ? CubbyTokens.foreground
                                : (civil.day == 1 ? CubbyTokens.cta : CubbyTokens.graphiteSecondary)
                    )
                    .lineLimit(2)
                Spacer(minLength: 0)
            }
            .padding(CubbyTokens.Space.xs)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            // Heat over the opaque Sheet: a second `.background` would sit beneath it and never show.
            .background {
                ZStack {
                    out ? CubbyTokens.well : CubbyTokens.surface
                    if !out { heat.fill(summary, colorScheme: colorScheme) }
                }
            }
            .overlay(alignment: .leading) {
                if civil.day == 1 { Rectangle().fill(CubbyTokens.cta).frame(width: 2) }
            }
            .overlay {
                if inSelection {
                    Rectangle().fill(CubbyTokens.interaction.opacity(0.18))
                } else if isSelectedDay || isToday {
                    Rectangle().strokeBorder(
                        isToday ? CubbyTokens.cta : CubbyTokens.interaction, lineWidth: 2)
                }
            }
            .overlay(alignment: .trailing) {
                Rectangle().fill(CubbyTokens.hairline).frame(width: CubbyTokens.hairlineWidth)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(out)
        .accessibilityHidden(out)
        .accessibilityAddTraits(inSelection || isSelectedDay ? .isSelected : [])
        .accessibilityLabel(
            CalendarStyle.accessibilityLabel(
                day: day, summary: summary,
                visibleCount: window.entries(on: day, where: model.isVisible).count,
                today: model.today)
                + (shade == .events
                    ? "" : ", \(shade.title) level \(heat.step(summary)) of \(CubbyTokens.heatStepCount)"))
    }
}

/// Keeps range summaries available when Year switches from day cells to month buttons.
private struct CalendarYearRangePicker: View {
    let range: DayRange
    let onSelect: (DayRange) -> Void
    @State private var start: Date?
    @State private var end: Date?
    @State private var isExpanded = false

    var body: some View {
        let first = CalendarDays.date(range.start)
        let last = CalendarDays.date(range.end - 1)
        let from = Binding(get: { start ?? first }, set: { start = $0 })
        let through = Binding(
            get: { max(end ?? last, from.wrappedValue) }, set: { end = $0 })
        DisclosureGroup("Select a date range", isExpanded: $isExpanded) {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                DatePicker("Start", selection: from, in: first...last, displayedComponents: .date)
                DatePicker(
                    "End", selection: through, in: from.wrappedValue...last, displayedComponents: .date)
                Button("Show range summary") {
                    let start = CalendarDays.householdToday(from.wrappedValue)
                    let end = CalendarDays.householdToday(through.wrappedValue) + 1
                    isExpanded = false
                    onSelect(DayRange(start: start, end: end))
                }
                .frame(minHeight: CubbyTokens.touchTarget)
            }
        }
        .environment(\.timeZone, HouseholdDay.timeZone)
    }
}

/// Twelve mini-months shaded by the lens. Tapping one opens that Month.
struct CalendarMiniYear: View {
    let model: CalendarModel
    let window: CalendarWindow
    let shade: CalendarShade

    @Environment(\.colorScheme) private var colorScheme
    @ScaledMetric(relativeTo: .caption2) private var cell: CGFloat = 14

    var body: some View {
        let range = model.range.active
        let heat = CalendarHeat(shade: shade == .events ? .busyness : shade, window: window, range: range)
        let months = (0..<12).map { CalendarDays.addMonths(range.start, $0) }
        LazyVGrid(
            columns: [
                GridItem(
                    .adaptive(minimum: cell * 7 + 24), spacing: CubbyTokens.Space.lg, alignment: .topLeading)
            ],
            spacing: CubbyTokens.Space.lg
        ) {
            ForEach(months, id: \.self) { month in
                Button {
                    model.show(period: .month, at: month)
                } label: {
                    miniMonth(month, heat: heat)
                }
                .buttonStyle(.plain)
                .id(month)
                .accessibilityLabel(accessibilityLabel(month))
                .accessibilityHint("Opens the month")
            }
        }
    }

    private func miniMonth(_ month: EpochDay, heat: CalendarHeat) -> some View {
        let range = DayRange(start: month, end: CalendarDays.addMonths(month, 1))
        let placement = CalendarLayout.placeWeeks(range, weeksPerRow: 1)
        let isCurrent = range.contains(model.today)
        return VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(CalendarStyle.monthName(month, wide: false))
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(isCurrent ? CubbyTokens.cta : CubbyTokens.foreground)
            Grid(horizontalSpacing: 2, verticalSpacing: 2) {
                ForEach(0..<placement.rows, id: \.self) { row in
                    GridRow {
                        ForEach(placement.cells(inRow: row), id: \.col) { place in
                            dayMark(place, heat: heat)
                        }
                    }
                }
            }
        }
        .padding(CubbyTokens.Space.xs)
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .contentShape(Rectangle())
        .frame(minHeight: CubbyTokens.touchTarget)
    }

    private func dayMark(_ place: CalendarLayout.Cell, heat: CalendarHeat) -> some View {
        let fill: Color
        if place.out {
            fill = .clear
        } else {
            let summary = window.day(place.day ?? 0)
            fill = heat.fill(summary, colorScheme: colorScheme, empty: CubbyTokens.well)
        }
        let isToday = !place.out && place.day == model.today
        let event =
            place.out
            ? nil
            : place.day.flatMap { day in
                window.entries(on: day, where: model.isVisible).first { $0.kind == .event }
            }
        // token-ok: micro-geometry corner radius smaller than chip token
        return RoundedRectangle(cornerRadius: 2)
            .fill(fill)
            .overlay(alignment: .bottom) {
                if let event {
                    let color = CalendarEventAccent(calendars: event.eventCalendars).tint
                    Capsule().fill(color).frame(width: 7, height: 2).padding(.bottom, CubbyTokens.Space.xs)
                }
            }
            .overlay {
                if isToday {
                    // token-ok: micro-geometry corner radius smaller than chip token
                    RoundedRectangle(cornerRadius: 2).strokeBorder(CubbyTokens.cta, lineWidth: 1.5)
                }
            }
            // Cells share the column's width (at least `cell`), so two mini-months fill an iPhone row.
            .frame(minWidth: cell, maxWidth: cell * 2)
            .aspectRatio(1, contentMode: .fit)
    }

    private func accessibilityLabel(_ month: EpochDay) -> String {
        let totals = window.rangeTotals(
            DayRange(start: month, end: CalendarDays.addMonths(month, 1)), today: model.today)
        return ([CalendarStyle.monthYear(month)] + totals.facts).joined(separator: ", ")
    }
}
