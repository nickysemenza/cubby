import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The week strip: seven days, Sunday first, with what each day holds marked under it. Used by
/// the iPhone Week agenda and by Today, where tapping a day opens the calendar there.
package struct CalendarWeekStrip: View {
    @Environment(\.dynamicTypeSize) private var typeSize

    let days: [EpochDay]
    let today: EpochDay
    let selected: EpochDay?
    let marks: (EpochDay) -> [CalendarDayMark]
    let onSelect: (EpochDay) -> Void

    package var body: some View {
        let layout =
            typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0))
            : AnyLayout(HStackLayout(spacing: 0))
        layout {
            ForEach(days, id: \.self, content: dayButton)
        }
    }

    private func dayButton(_ day: EpochDay) -> some View {
        let dayMarks = marks(day)
        let summary = dayMarks.map(\.title).joined(separator: ", ")
        let date = CalendarStyle.longDay(day) + (day == today ? " · Today" : "")
        return Button {
            onSelect(day)
        } label: {
            if typeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(date)
                        .font(.body.weight(day == today ? .bold : .regular))
                    if !summary.isEmpty {
                        Text(summary)
                            .font(.footnote)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
                .foregroundStyle(CubbyTokens.foreground)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, CubbyTokens.Space.md)
                .padding(.vertical, CubbyTokens.Space.sm)
                .frame(maxWidth: .infinity, minHeight: CubbyTokens.touchTarget, alignment: .leading)
                .background(day == selected ? CubbyTokens.interaction.opacity(0.14) : .clear)
                .overlay(alignment: .top) {
                    if day != days.first { Divider() }
                }
                .contentShape(Rectangle())
            } else {
                VStack(spacing: 2) {
                    Text(CalendarStyle.weekdaySymbols(short: true)[CalendarDays.weekday(day)])
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                    Text("\(CalendarDays.civil(day).day)")
                        .font(.body.weight(day == today ? .bold : .regular).monospacedDigit())
                        .fixedSize(horizontal: true, vertical: true)
                        .foregroundStyle(
                            day == today ? CubbyTokens.onAccent : CubbyTokens.foreground
                        )
                        .frame(minWidth: 32, minHeight: 32)
                        .background {
                            if day == today {
                                Circle().fill(CubbyTokens.cta)
                            }
                        }
                        .overlay {
                            if day == selected {
                                Circle().strokeBorder(CubbyTokens.interaction, lineWidth: 2).padding(-2)
                            }
                        }
                    CalendarMarks(marks: dayMarks)
                }
                .frame(maxWidth: .infinity, minHeight: CubbyTokens.touchTarget)
                .contentShape(Rectangle())
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(CalendarStyle.longDay(day) + (day == today ? ", Today" : ""))
        .accessibilityValue(summary)
        .accessibilityAddTraits(day == selected ? .isSelected : [])
    }
}

/// One mark under a day. The strip and Month say what the day holds (a meal, money, open tasks,
/// a delivery, something late) rather than one dot per kind.
package enum CalendarDayMark: Hashable {
    /// A meal is on the day.
    case meal
    /// No dinner yet on a day still ahead: the plan's open slot.
    case dinnerOpen
    /// Money moved, or only planned money (drawn dashed).
    case spend(planned: Bool)
    /// Open tasks fall due.
    case tasks
    /// A package is due or arrived.
    case delivery
    case event(String?)
    /// Something is late.
    case late

    fileprivate var title: String {
        switch self {
        case .meal: "Meal"
        case .dinnerOpen: "Dinner open"
        case .spend(let planned): planned ? "Planned spending" : "Spending"
        case .tasks: "Tasks due"
        case .delivery: "Delivery"
        case .event: "Events"
        case .late: "Overdue items"
        }
    }
}

/// A day's marks: dots, and a short bar for money.
struct CalendarMarks: View {
    let marks: [CalendarDayMark]

    var body: some View {
        HStack(spacing: 3) {
            ForEach(marks, id: \.self) { mark in
                switch mark {
                case .meal: dot(CalendarStyle.color(.meal))
                case .dinnerOpen:
                    Circle().strokeBorder(CalendarStyle.color(.meal), lineWidth: 1).frame(width: 5, height: 5)
                case .spend(let planned):
                    if planned {
                        Capsule()
                            .strokeBorder(
                                CalendarStyle.color(.purchase),
                                style: StrokeStyle(lineWidth: 1, dash: [2, 1.5])
                            )
                            .frame(width: 10, height: 4)
                    } else {
                        Capsule().fill(CalendarStyle.color(.purchase)).frame(width: 10, height: 4)
                    }
                case .tasks: dot(CalendarStyle.color(.task))
                case .delivery: dot(CalendarStyle.color(.shipment))
                case .event(let hex):
                    dot(hex.flatMap { Color(calendarHex: $0) } ?? CalendarStyle.color(.event))
                case .late: dot(CubbyTokens.urgency)
                }
            }
        }
        .frame(height: 5)
        .accessibilityHidden(true)
    }

    private func dot(_ color: Color) -> some View {
        Circle().fill(color).frame(width: 5, height: 5)
    }
}

extension CalendarWindow {
    /// What a day holds, in reading order. Spans running through the day are left out: the
    /// Running strip carries them once. `plansAhead` marks a day still ahead with no dinner.
    func marks(on day: EpochDay, model: CalendarModel, plansAhead: Bool = false) -> [CalendarDayMark] {
        let today = model.today
        let entries = self.entries(on: day, where: model.isVisible).filter {
            !$0.isMultiDay || $0.lateDays(today: today) != nil
        }
        var marks: [CalendarDayMark] = []
        if entries.contains(where: { $0.kind == .meal }) {
            marks.append(.meal)
        } else if plansAhead, model.showsDinners, day >= today {
            marks.append(.dinnerOpen)
        }
        let money = entries.filter { $0.kind == .purchase || $0.kind == .expense }
        if money.contains(where: { !$0.isPlanned }) {
            marks.append(.spend(planned: false))
        } else if !money.isEmpty {
            marks.append(.spend(planned: true))
        }
        if entries.contains(where: { $0.kind == .task && !$0.isDone && $0.lateDays(today: today) == nil }) {
            marks.append(.tasks)
        }
        if entries.contains(where: { $0.kind == .shipment }) { marks.append(.delivery) }
        if let event = self.entries(on: day, where: model.isVisible).first(where: { $0.kind == .event }) {
            marks.append(.event(event.eventCalendars.first?.hexColor))
        }
        if entries.contains(where: { $0.lateDays(today: today) != nil }) { marks.append(.late) }
        return marks
    }

    /// Multi-day records crossing `range`, each once, ending soonest first. Late ones stay on
    /// Today with the rest of what is late.
    func running(in range: DayRange, model: CalendarModel) -> [CalendarEntry] {
        entries.values
            .filter {
                $0.isMultiDay && model.isVisible($0) && $0.start < range.end && $0.end > range.start
                    && $0.lateDays(today: model.today) == nil
            }
            .sorted { ($0.end, $0.title) < ($1.end, $1.title) }
    }
}

/// Multi-day records (projects, plantings, windows) drawn once for the whole period instead of
/// under every day they cross: a horizontal run of capsules, each ending on its last day.
struct CalendarRunningStrip: View {
    let entries: [CalendarEntry]
    let today: EpochDay
    let onOpen: (CalendarEntry) -> Void

    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: CubbyTokens.Space.sm) {
                ForEach(entries) { entry in
                    let card = entry.card(today: today)
                    let ends = CalendarStyle.monthDay(entry.end - 1)
                    Button {
                        onOpen(entry)
                    } label: {
                        let label = HStack(spacing: 6) {
                            Image(card.statusSymbol ?? CalendarStyle.symbol(entry, today: today))
                                .foregroundStyle(CalendarStyle.color(entry.kind))
                            Text(entry.title)
                                .foregroundStyle(
                                    entry.isDone ? CubbyTokens.graphiteSecondary : CubbyTokens.foreground
                                )
                                .lineLimit(1)
                            Text("to \(ends)")
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                                .monospacedDigit()
                        }
                        .font(.subheadline)
                        .padding(.horizontal, CubbyTokens.Space.md)
                        .frame(minHeight: 36)
                        .background(
                            CalendarStyle.color(entry.kind).opacity(entry.kind == .event ? 0 : 0.14),
                            in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.control, style: .continuous)
                        )
                        Group {
                            if entry.kind == .event {
                                label.calendarEventSurface(entry)
                                    .clipShape(.rect(cornerRadius: CubbyTokens.Radius.control))
                            } else {
                                label
                            }
                        }
                        .frame(minHeight: CubbyTokens.touchTarget)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(
                        [entry.title, card.statusLabel, "to \(ends)"].compactMap { $0 }.joined(
                            separator: ", "))
                }
            }
            .padding(.horizontal, CubbyTokens.Space.md)
        }
        .scrollIndicators(.hidden)
    }
}

/// One day's records for a phone list: Lunch and Dinner side by side, late items folded into one
/// group, then the rest. Spans are left to the Running strip.
struct CalendarDayRows: View {
    let day: EpochDay
    let window: CalendarWindow
    let model: CalendarModel
    /// Fixed Lunch and Dinner slots, for today and the days ahead.
    let slots: Bool
    let onOpen: (CalendarEntry, EpochDay) -> Void

    @State private var showsAllLate = false
    private static let lateShown = 2

    var body: some View {
        let today = model.today
        let entries = window.entries(on: day, where: model.isVisible)
        let late = entries.filter { $0.lateDays(today: today) != nil }
        let single = entries.filter { !$0.isMultiDay && $0.lateDays(today: today) == nil }
        let meals = single.filter { $0.kind == .meal }
        let others = single.filter { $0.kind != .meal }
        let slotted = slots && model.visibleKinds.contains(.meal)
        if slotted {
            HStack(spacing: CubbyTokens.Space.sm) {
                slotCell("Lunch", meals.filter { $0.mealSlot == .lunch })
                slotCell("Dinner", meals.filter { $0.mealSlot == .dinner })
            }
            .listRowSeparator(.hidden, edges: .top)
        }
        ForEach(slotted ? meals.filter { $0.mealSlot != .lunch && $0.mealSlot != .dinner } : meals) {
            row($0)
        }
        if !late.isEmpty {
            lateHeader(late, today: today)
            ForEach(showsAllLate ? late : Array(late.prefix(Self.lateShown))) { row($0) }
            if !showsAllLate && late.count > Self.lateShown {
                Button("\(late.count - Self.lateShown) more late") { showsAllLate = true }
                    .font(.footnote)
                    .foregroundStyle(CubbyTokens.interaction)
                    .frame(minHeight: CubbyTokens.touchTarget)
                    .buttonStyle(.plain)
            }
        }
        ForEach(others) { row($0) }
        if entries.allSatisfy({ $0.isMultiDay && $0.lateDays(today: today) == nil }) && !slotted {
            Text(day < today ? "Nothing recorded" : "Nothing planned")
                .font(.footnote)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
    }

    private func row(_ entry: CalendarEntry) -> some View {
        Button {
            onOpen(entry, day)
        } label: {
            CalendarEntryRow(entry: entry, today: model.today)
        }
        .buttonStyle(.plain)
    }

    /// "6 late · oldest 8d": the fold's handle. Tapping it shows or hides the rest.
    private func lateHeader(_ late: [CalendarEntry], today: EpochDay) -> some View {
        let oldest = late.compactMap { $0.lateDays(today: today) }.max() ?? 0
        let folds = late.count > Self.lateShown
        return Button {
            if folds { showsAllLate.toggle() }
        } label: {
            HStack(spacing: CubbyTokens.Space.xs) {
                Image(.warning).symbolVariant(.fill)
                    .foregroundStyle(CubbyTokens.urgency)
                Text("\(late.count) late").font(.subheadline.weight(.semibold))
                Text(oldest == 1 ? "· oldest 1 day" : "· oldest \(oldest) days")
                    .font(.subheadline)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                Spacer(minLength: 0)
                if folds {
                    Image(showsAllLate ? .chevronUp : .chevronDown)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            }
            .frame(minHeight: CubbyTokens.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(late.count) late, oldest \(oldest) days")
        .accessibilityValue(folds ? (showsAllLate ? "Expanded" : "Collapsed") : "")
    }

    /// A meal slot: the meal when planned, else a dashed "Not planned".
    @ViewBuilder
    private func slotCell(_ label: String, _ meals: [CalendarEntry]) -> some View {
        let shape = RoundedRectangle(cornerRadius: CubbyTokens.Radius.control, style: .continuous)
        if let meal = meals.first {
            let card = meal.card(today: model.today)
            Button {
                onOpen(meal, day)
            } label: {
                VStack(alignment: .leading, spacing: 1) {
                    Text(label.uppercased())
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                    Text(meal.title)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(CubbyTokens.foreground)
                        .lineLimit(1)
                    Text(
                        [card.context, meals.count > 1 ? "+\(meals.count - 1) more" : nil]
                            .compactMap { $0 }.joined(separator: " · ")
                    )
                    .font(.footnote)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .lineLimit(1)
                }
                .padding(CubbyTokens.Space.sm)
                .frame(maxWidth: .infinity, minHeight: 60, alignment: .leading)
                .background(CubbyTokens.well, in: shape)
                .contentShape(shape)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(label), \(meal.title)")
        } else {
            VStack(alignment: .leading, spacing: 2) {
                Text(label.uppercased())
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                Text("Not planned")
                    .font(.footnote)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            .padding(CubbyTokens.Space.sm)
            .frame(maxWidth: .infinity, minHeight: 60, alignment: .leading)
            .overlay {
                shape.strokeBorder(
                    CubbyTokens.hairlineStrong, style: StrokeStyle(lineWidth: 1, dash: [4, 3]))
            }
            .accessibilityElement(children: .combine)
        }
    }
}

/// The iPhone Week: the strip, what runs all week, then the days. Days before today fold into
/// Earlier; today and later days hold Lunch and Dinner slots; late items fold on Today.
struct CalendarAgenda: View {
    let model: CalendarModel
    let window: CalendarWindow
    let onSelectDay: (EpochDay) -> Void
    let onOpen: (CalendarEntry, EpochDay) -> Void

    @State private var showsEarlier = false

    var body: some View {
        let range = model.range.active
        let days = Array(range.start..<range.end)
        let today = model.today
        let earlier = days.filter { $0 < today }
        let ahead = days.filter { $0 >= today }
        let running = window.running(in: range, model: model)
        ScrollViewReader { proxy in
            List {
                Section {
                    CalendarWeekStrip(
                        days: days, today: today, selected: model.selectedDay,
                        marks: { window.marks(on: $0, model: model, plansAhead: true) },
                        onSelect: { day in
                            if day < today { showsEarlier = true }
                            withAnimation { proxy.scrollTo(day, anchor: .top) }
                        })
                }
                .listRowInsets(
                    EdgeInsets(
                        top: 0, leading: CubbyTokens.Space.sm, bottom: 0, trailing: CubbyTokens.Space.sm))
                if !running.isEmpty {
                    Section {
                        CalendarRunningStrip(entries: running, today: today) { entry in
                            onOpen(entry, range.contains(today) ? today : max(entry.start, range.start))
                        }
                        .listRowInsets(EdgeInsets())
                    } header: {
                        sectionHeader("Running", trailing: "\(running.count)")
                    }
                }
                if !earlier.isEmpty {
                    Section {
                        earlierRow(earlier)
                        if showsEarlier || ahead.isEmpty {
                            ForEach(earlier, id: \.self) { day in
                                Button(CalendarStyle.shortDay(day)) { onSelectDay(day) }
                                    .font(.cubbyTitle)
                                    .buttonStyle(.plain)
                                    .frame(minHeight: CubbyTokens.touchTarget)
                                    .id(day)
                                CalendarDayRows(
                                    day: day, window: window, model: model, slots: false, onOpen: onOpen)
                            }
                        }
                    }
                }
                ForEach(ahead, id: \.self) { day in
                    Section {
                        CalendarDayRows(day: day, window: window, model: model, slots: true, onOpen: onOpen)
                    } header: {
                        dayHeader(day)
                    }
                    .id(day)
                }
            }
            .listStyle(.plain)
        }
    }

    private func sectionHeader(_ title: String, trailing: String) -> some View {
        HStack(spacing: CubbyTokens.Space.xs) {
            Text(title).font(.cubbyTitle).foregroundStyle(CubbyTokens.foreground)
            Text(trailing).font(.footnote.monospacedDigit()).foregroundStyle(CubbyTokens.graphiteSecondary)
        }
        .textCase(nil)
    }

    private func earlierRow(_ days: [EpochDay]) -> some View {
        let totals = window.totals(DayRange(start: days.first ?? 0, end: (days.last ?? 0) + 1))
        return Button {
            showsEarlier.toggle()
        } label: {
            HStack {
                Image(showsEarlier ? .chevronDown : .chevronRight)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                Text("Earlier").font(.cubbyTitle)
                Text(CalendarStyle.dayRange(days.first ?? 0, days.last ?? 0))
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                Spacer()
                Text(
                    "\(totals.taskCount - totals.openTaskCount) done · \(CalendarStyle.money(totals.actualSpend))"
                )
                .font(.footnote.monospacedDigit())
                .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            .frame(minHeight: CubbyTokens.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityValue(showsEarlier ? "Expanded" : "Collapsed")
    }

    private func dayHeader(_ day: EpochDay) -> some View {
        Button {
            onSelectDay(day)
        } label: {
            CalendarDayHeading(day: day, today: model.today)
        }
        .buttonStyle(.plain)
        .textCase(nil)
        .accessibilityHint("Shows the day")
    }
}

/// "Today  Fri, Dec 11": a day's section heading in the phone lists.
struct CalendarDayHeading: View {
    let day: EpochDay
    let today: EpochDay
    var trailing: String? = nil

    var body: some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            if day == today {
                Text("Today")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(CubbyTokens.onAccent)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Capsule().fill(CubbyTokens.cta))
            }
            Text(CalendarStyle.shortDay(day)).font(.cubbyTitle).foregroundStyle(CubbyTokens.foreground)
            Spacer()
            if let trailing {
                Text(trailing).font(.footnote.monospacedDigit()).foregroundStyle(
                    CubbyTokens.foregroundSecondary)
            }
        }
        .frame(minHeight: CubbyTokens.touchTarget)
        .contentShape(Rectangle())
    }
}

/// The iPhone Month: a marked grid over the selected day's records. Tapping a day lists it under
/// the grid; tapping a record opens it in the day sheet.
struct CalendarMonthDots: View {
    let model: CalendarModel
    let window: CalendarWindow
    let onOpen: (CalendarEntry, EpochDay) -> Void

    @ScaledMetric(relativeTo: .body) private var cellHeight: CGFloat = 52

    var body: some View {
        let day = shownDay
        List {
            Section {
                grid
            }
            .listRowInsets(
                EdgeInsets(top: 0, leading: CubbyTokens.Space.sm, bottom: 0, trailing: CubbyTokens.Space.sm)
            )
            .listRowSeparator(.hidden)
            let running = window.running(in: DayRange(start: day, end: day + 1), model: model)
            Section {
                CalendarDayRows(
                    day: day, window: window, model: model, slots: day >= model.today, onOpen: onOpen)
                if !running.isEmpty {
                    CalendarRunningStrip(entries: running, today: model.today) { onOpen($0, day) }
                        .listRowInsets(EdgeInsets())
                }
            } header: {
                CalendarDayHeading(day: day, today: model.today, trailing: openLabel(day)).textCase(nil)
            }
            .id(day)
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(CubbyTokens.canvas)
    }

    /// The selected day while it sits in this month, else today in it, else the month's first.
    private var shownDay: EpochDay {
        let active = model.range.active
        if let selected = model.selectedDay, active.contains(selected) { return selected }
        return active.contains(model.today) ? model.today : active.start
    }

    private func openLabel(_ day: EpochDay) -> String? {
        let open = window.day(day).openTaskCount
        return open > 0 ? "\(open) open" : nil
    }

    private var grid: some View {
        let placement = CalendarLayout.placeWeeks(model.range.visible, weeksPerRow: 1)
        return VStack(spacing: 0) {
            HStack(spacing: 0) {
                ForEach(Array(CalendarStyle.weekdaySymbols(short: true).enumerated()), id: \.offset) {
                    _, name in
                    Text(name).font(.caption2.weight(.semibold)).foregroundStyle(
                        CubbyTokens.foregroundSecondary
                    )
                    .frame(maxWidth: .infinity)
                }
            }
            .padding(.vertical, CubbyTokens.Space.xs)
            .accessibilityHidden(true)
            ForEach(0..<placement.rows, id: \.self) { row in
                HStack(spacing: 0) {
                    ForEach(placement.cells(inRow: row), id: \.col) { cell in
                        dayCell(cell.day ?? 0)
                    }
                }
                .overlay(alignment: .top) {
                    Rectangle().fill(CubbyTokens.hairline).frame(height: CubbyTokens.hairlineWidth)
                }
            }
        }
    }

    private func dayCell(_ day: EpochDay) -> some View {
        let inMonth = model.range.active.contains(day)
        let isToday = day == model.today
        let selected = shownDay == day
        let summary = window.day(day)
        return Button {
            model.jump(to: day)
        } label: {
            VStack(spacing: 4) {
                Text("\(CalendarDays.civil(day).day)")
                    .font(.title3.weight(isToday ? .semibold : .regular).monospacedDigit())
                    .foregroundStyle(
                        isToday
                            ? CubbyTokens.onAccent
                            : inMonth ? CubbyTokens.foreground : CubbyTokens.foregroundSecondary
                    )
                    .frame(width: 36, height: 36)
                    .background {
                        if isToday {
                            Circle().fill(CubbyTokens.cta)
                        } else if selected {
                            Circle().fill(CubbyTokens.well)
                        }
                        if selected {
                            Circle().strokeBorder(CubbyTokens.cta, lineWidth: 2).padding(-3)
                        }
                    }
                CalendarMarks(marks: window.marks(on: day, model: model))
            }
            .frame(maxWidth: .infinity, minHeight: cellHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(
            CalendarStyle.accessibilityLabel(
                day: day, summary: summary,
                visibleCount: window.entries(on: day, where: model.isVisible).count,
                today: model.today)
        )
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

/// At accessibility text sizes every grid becomes this: one section per day with its items.
struct CalendarDayList: View {
    let model: CalendarModel
    let window: CalendarWindow
    let onSelectDay: (EpochDay) -> Void
    let onOpen: (CalendarEntry, EpochDay) -> Void

    var body: some View {
        let range = model.range.active
        let running = window.running(in: range, model: model)
        let showsEmptyDays = model.period == .week || model.period == .month
        List {
            if !running.isEmpty {
                Section {
                    ForEach(running) { entry in
                        Button {
                            onOpen(
                                entry,
                                range.contains(model.today) ? model.today : max(entry.start, range.start))
                        } label: {
                            CalendarEntryRow(entry: entry, today: model.today)
                        }
                        .buttonStyle(.plain)
                    }
                } header: {
                    Text("Running").font(.cubbyTitle).foregroundStyle(CubbyTokens.foreground).textCase(nil)
                }
            }
            ForEach(Array(range.start..<range.end), id: \.self) { day in
                let entries = window.entries(on: day, where: model.isVisible).filter {
                    !$0.isMultiDay || $0.lateDays(today: model.today) != nil
                }
                if showsEmptyDays || !entries.isEmpty || day == model.today {
                    Section {
                        ForEach(entries) { entry in
                            Button {
                                onOpen(entry, day)
                            } label: {
                                CalendarEntryRow(entry: entry, today: model.today)
                            }
                            .buttonStyle(.plain)
                        }
                        if entries.isEmpty {
                            Text(day < model.today ? "Nothing recorded" : "Nothing planned")
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                    } header: {
                        Button {
                            onSelectDay(day)
                        } label: {
                            Text(CalendarStyle.longDay(day) + (day == model.today ? " · Today" : ""))
                                .font(.cubbyTitle)
                                .foregroundStyle(CubbyTokens.foreground)
                                .fixedSize(horizontal: false, vertical: true)
                                .frame(
                                    maxWidth: .infinity, minHeight: CubbyTokens.touchTarget,
                                    alignment: .leading
                                )
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .textCase(nil)
                        .accessibilityAddTraits(model.selectedDay == day ? .isSelected : [])
                    }
                }
            }
        }
        .listStyle(.plain)
    }
}

#if os(iOS)
    /// Today's glance at this week: the week strip, a tap on a day opening the calendar there. On
    /// iPhone the calendar pushes on Today; in an iPad sidebar it is its own tab.
    package struct CalendarWeekGlance: View {
        @Environment(AppModel.self) private var appModel
        @Environment(\.horizontalSizeClass) private var sizeClass
        @Environment(\.dynamicTypeSize) private var typeSize
        @State private var model: CalendarModel?

        package init() {}

        package var body: some View {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                let layout =
                    typeSize.isAccessibilitySize
                    ? AnyLayout(VStackLayout(alignment: .leading, spacing: CubbyTokens.Space.xs))
                    : AnyLayout(HStackLayout(alignment: .firstTextBaseline))
                layout {
                    Text("This week")
                        .font(.cubbyTitle)
                        .foregroundStyle(CubbyTokens.foreground)
                        .accessibilityAddTraits(.isHeader)
                    if !typeSize.isAccessibilitySize { Spacer(minLength: CubbyTokens.Space.sm) }
                    Button {
                        open(nil)
                    } label: {
                        HStack(spacing: CubbyTokens.Space.xs) {
                            Text("Calendar")
                            Image(.chevronRight)
                                .font(.caption.weight(.semibold))
                        }
                        .font(.subheadline)
                        .fixedSize(horizontal: true, vertical: false)
                        .frame(
                            maxWidth: typeSize.isAccessibilitySize ? .infinity : nil,
                            minHeight: CubbyTokens.touchTarget, alignment: .leading
                        )
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(CubbyTokens.interaction)
                    .accessibilityLabel("Open calendar")
                }
                .padding(.horizontal, CubbyTokens.Space.xs)
                if let model {
                    let active = model.range.active
                    CalendarWeekStrip(
                        days: Array(active.start..<active.end), today: model.today, selected: nil,
                        marks: { model.window?.marks(on: $0, model: model, plansAhead: true) ?? [] },
                        onSelect: { open($0) }
                    )
                    .padding(.vertical, CubbyTokens.Space.xs)
                    .background(
                        CubbyTokens.surface,
                        in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous))
                }
            }
            .task(id: appModel.host) {
                let model = CalendarModel(client: appModel.client, period: .week)
                self.model = model
                await model.load(prefetchingNeighbours: false)
            }
            .onChange(of: appModel.entityMutationRevision) { _, _ in
                Task { await model?.handleMutation(of: appModel.entityMutationKeys) }
            }
        }

        private func open(_ day: EpochDay?) {
            // A phone opens on the week it saw; an iPad keeps its wider default.
            let request = CalendarRequest(
                period: sizeClass == .compact ? .week : nil, date: day.map(CalendarDays.plainDate))
            if sizeClass == .compact {
                appModel.navigator.push(.calendar(request))
            } else {
                appModel.navigator.openCalendar(request)
            }
        }
    }
#endif
