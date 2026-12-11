import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The week strip: seven days, Sunday first, with a dot per kind on each. Used by the iPhone Week
/// agenda and by Today, where tapping a day opens the calendar there.
package struct CalendarWeekStrip: View {
    let days: [EpochDay]
    let today: EpochDay
    let selected: EpochDay?
    let marks: (EpochDay) -> [Color]
    let onSelect: (EpochDay) -> Void

    package var body: some View {
        HStack(spacing: 0) {
            ForEach(days, id: \.self) { day in
                Button {
                    onSelect(day)
                } label: {
                    VStack(spacing: 2) {
                        Text(CalendarStyle.weekdaySymbols(short: true)[CalendarDays.weekday(day)])
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                        Text("\(CalendarDays.civil(day).day)")
                            .font(.body.weight(day == today ? .bold : .regular).monospacedDigit())
                            .foregroundStyle(
                                day == today ? CubbyTokens.onInteraction : CubbyTokens.foreground
                            )
                            .frame(minWidth: 32, minHeight: 32)
                            .background {
                                if day == today {
                                    Circle().fill(CubbyTokens.foreground)
                                } else if day == selected {
                                    Circle().strokeBorder(CubbyTokens.interaction, lineWidth: 2)
                                }
                            }
                        CalendarDots(colors: marks(day))
                    }
                    .frame(maxWidth: .infinity, minHeight: CubbyTokens.touchTarget)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(CalendarStyle.longDay(day) + (day == today ? ", Today" : ""))
                .accessibilityAddTraits(day == selected ? .isSelected : [])
            }
        }
    }
}

/// Up to three kind dots under a day.
struct CalendarDots: View {
    let colors: [Color]

    var body: some View {
        HStack(spacing: 2) {
            ForEach(Array(colors.prefix(3).enumerated()), id: \.offset) { _, color in
                Circle().fill(color).frame(width: 5, height: 5)
            }
        }
        .frame(height: 5)
        .accessibilityHidden(true)
    }
}

extension CalendarWindow {
    /// One colour per kind on the day, in kind order; late items in terracotta.
    func marks(on day: EpochDay, model: CalendarModel) -> [Color] {
        let entries = self.entries(on: day, where: model.isVisible)
        var colors: [Color] = []
        if entries.contains(where: { $0.lateDays(today: model.today) != nil }) {
            colors.append(CubbyTokens.urgency)
        }
        let kinds = Set(entries.map(\.kind))
        for kind in CalendarEntryKind.allCases.sorted(by: {
            ($0.spec?.sectionOrder ?? 0) < ($1.spec?.sectionOrder ?? 0)
        })
        where kinds.contains(kind) {
            colors.append(CalendarStyle.color(kind))
        }
        return colors
    }
}

/// The iPhone Week: the strip, then an agenda of the week. Days before today fold into Earlier;
/// today and later days hold fixed Lunch and Dinner slots; late items lead Today with "Nd late".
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
        ScrollViewReader { proxy in
            List {
                Section {
                    CalendarWeekStrip(
                        days: days, today: today, selected: model.selectedDay,
                        marks: { window.marks(on: $0, model: model) },
                        onSelect: { day in
                            if day < today { showsEarlier = true }
                            withAnimation { proxy.scrollTo(day, anchor: .top) }
                        })
                }
                .listRowInsets(
                    EdgeInsets(
                        top: 0, leading: CubbyTokens.Space.sm, bottom: 0, trailing: CubbyTokens.Space.sm))
                if !earlier.isEmpty {
                    Section {
                        earlierRow(earlier)
                        if showsEarlier || ahead.isEmpty {
                            ForEach(earlier, id: \.self) { day in dayRows(day, slots: false) }
                        }
                    }
                }
                ForEach(ahead, id: \.self) { day in
                    Section {
                        dayRows(day, slots: true)
                    } header: {
                        dayHeader(day)
                    }
                    .id(day)
                }
            }
            .listStyle(.plain)
        }
    }

    private func earlierRow(_ days: [EpochDay]) -> some View {
        let totals = window.totals(DayRange(start: days.first ?? 0, end: (days.last ?? 0) + 1))
        return Button {
            showsEarlier.toggle()
        } label: {
            HStack {
                Image(systemName: showsEarlier ? "chevron.down" : "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                Text("Earlier").font(.cubbyTitle)
                Text("\(CalendarStyle.monthDay(days.first ?? 0)) – \(CalendarStyle.monthDay(days.last ?? 0))")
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
            HStack(spacing: CubbyTokens.Space.sm) {
                if day == model.today {
                    Text("Today")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(CubbyTokens.onAccent)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(CubbyTokens.cta))
                }
                Text(CalendarStyle.shortDay(day)).font(.cubbyTitle).foregroundStyle(CubbyTokens.foreground)
                Spacer()
                CalendarDots(colors: window.marks(on: day, model: model))
            }
            .frame(minHeight: CubbyTokens.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .textCase(nil)
        .accessibilityHint("Shows the day")
    }

    @ViewBuilder
    private func dayRows(_ day: EpochDay, slots: Bool) -> some View {
        let today = model.today
        let entries = window.entries(on: day, where: model.isVisible)
        let meals = entries.filter { $0.kind == .meal }
        let late = entries.filter { $0.lateDays(today: today) != nil }
        let others = entries.filter { $0.kind != .meal && $0.lateDays(today: today) == nil }
        if !slots {
            Button(CalendarStyle.shortDay(day)) { onSelectDay(day) }
                .font(.cubbyTitle)
                .buttonStyle(.plain)
                .frame(minHeight: CubbyTokens.touchTarget)
                .id(day)
        }
        if slots && model.visibleKinds.contains(.meal) {
            slotRow("Lunch", meals.filter { $0.mealSlot == .lunch }, day: day)
            slotRow("Dinner", meals.filter { $0.mealSlot == .dinner }, day: day)
            ForEach(meals.filter { $0.mealSlot != .lunch && $0.mealSlot != .dinner }) {
                entryRow($0, day: day)
            }
        } else {
            ForEach(meals) { entryRow($0, day: day) }
        }
        ForEach(late) { entry in
            entryRow(entry, day: day).listRowBackground(CubbyTokens.urgencySurface)
        }
        ForEach(others) { entryRow($0, day: day) }
        if entries.isEmpty && !slots {
            Text("Nothing recorded").font(.footnote).foregroundStyle(CubbyTokens.graphiteSecondary)
        }
    }

    @ViewBuilder
    private func slotRow(_ label: String, _ meals: [CalendarEntry], day: EpochDay) -> some View {
        if meals.isEmpty {
            HStack(spacing: CubbyTokens.Space.md) {
                Text(label.uppercased())
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .frame(width: 56, alignment: .leading)
                Text("Not planned")
                    .font(.footnote)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .padding(.horizontal, CubbyTokens.Space.sm)
                    .frame(maxWidth: .infinity, minHeight: 32, alignment: .leading)
                    .overlay {
                        RoundedRectangle(cornerRadius: CubbyTokens.Radius.control)
                            .strokeBorder(
                                CubbyTokens.hairlineStrong, style: StrokeStyle(lineWidth: 1, dash: [4, 3]))
                    }
            }
            .frame(minHeight: CubbyTokens.touchTarget)
            .accessibilityElement(children: .combine)
        } else {
            ForEach(meals) { meal in
                Button {
                    onOpen(meal, day)
                } label: {
                    HStack(spacing: CubbyTokens.Space.md) {
                        Text(label.uppercased())
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                            .frame(width: 56, alignment: .leading)
                        CalendarEntryRow(entry: meal, today: model.today, showsDetail: false)
                    }
                }
                .buttonStyle(.plain)
            }
        }
    }

    private func entryRow(_ entry: CalendarEntry, day: EpochDay) -> some View {
        Button {
            onOpen(entry, day)
        } label: {
            CalendarEntryRow(entry: entry, today: model.today)
        }
        .buttonStyle(.plain)
    }
}

/// The iPhone Month: a dot grid. Tapping a day opens the non-modal day sheet over it.
struct CalendarMonthDots: View {
    let model: CalendarModel
    let window: CalendarWindow
    let onSelect: (EpochDay) -> Void

    @ScaledMetric(relativeTo: .body) private var cellHeight: CGFloat = 52

    var body: some View {
        let placement = CalendarLayout.placeWeeks(model.range.visible, weeksPerRow: 1)
        VStack(spacing: 0) {
            HStack(spacing: 0) {
                ForEach(Array(CalendarStyle.weekdaySymbols(short: true).enumerated()), id: \.offset) {
                    _, name in
                    Text(name).font(.caption2.weight(.semibold)).foregroundStyle(
                        CubbyTokens.graphiteSecondary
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
                .overlay(alignment: .bottom) { Rectangle().fill(CubbyTokens.hairline).frame(height: 1) }
            }
        }
    }

    private func dayCell(_ day: EpochDay) -> some View {
        let inMonth = model.range.active.contains(day)
        let isToday = day == model.today
        let selected = model.selectedDay == day
        let summary = window.day(day)
        return Button {
            onSelect(day)
        } label: {
            VStack(spacing: 4) {
                Text("\(CalendarDays.civil(day).day)")
                    .font(.title3.weight(isToday ? .semibold : .regular).monospacedDigit())
                    .foregroundStyle(
                        isToday
                            ? CubbyTokens.onInteraction
                            : inMonth ? CubbyTokens.foreground : CubbyTokens.graphiteSecondary
                    )
                    .frame(width: 36, height: 36)
                    .background {
                        if isToday {
                            Circle().fill(CubbyTokens.foreground)
                        }
                        if selected {
                            Circle().strokeBorder(CubbyTokens.interaction, lineWidth: 2).padding(-3)
                        }
                    }
                CalendarDots(colors: window.marks(on: day, model: model))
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
        List {
            ForEach(Array(range.start..<range.end), id: \.self) { day in
                let entries = window.entries(on: day, where: model.isVisible)
                if !entries.isEmpty || day == model.today {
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
                            Text("Nothing planned").foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                    } header: {
                        Button {
                            onSelectDay(day)
                        } label: {
                            Text(CalendarStyle.longDay(day) + (day == model.today ? " · Today" : ""))
                                .font(.cubbyTitle)
                                .foregroundStyle(CubbyTokens.foreground)
                                .frame(
                                    maxWidth: .infinity, minHeight: CubbyTokens.touchTarget,
                                    alignment: .leading)
                        }
                        .buttonStyle(.plain)
                        .textCase(nil)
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
        @State private var model: CalendarModel?

        package init() {}

        package var body: some View {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                HStack(alignment: .firstTextBaseline) {
                    Text("This week")
                        .font(.cubbyTitle)
                        .foregroundStyle(CubbyTokens.foreground)
                        .accessibilityAddTraits(.isHeader)
                    Spacer(minLength: CubbyTokens.Space.sm)
                    Button {
                        open(nil)
                    } label: {
                        Label("Calendar", systemImage: "chevron.right")
                            .labelStyle(.titleAndIcon)
                            .font(.subheadline)
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(CubbyTokens.interaction)
                    .frame(minHeight: CubbyTokens.touchTarget)
                    .accessibilityLabel("Open calendar")
                }
                .padding(.horizontal, CubbyTokens.Space.xs)
                if let model {
                    let active = model.range.active
                    CalendarWeekStrip(
                        days: Array(active.start..<active.end), today: model.today, selected: nil,
                        marks: { model.window?.marks(on: $0, model: model) ?? [] },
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
