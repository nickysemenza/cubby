import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// A day's full list, grouped the way the day is planned: late items first, then tasks, meals,
/// money, garden, deliveries and what is ongoing. Rows push the record inside the enclosing
/// stack (the floating card's or the phone sheet's), never the screen behind.
struct CalendarDayContent: View {
    let day: EpochDay
    let window: CalendarWindow
    let model: CalendarModel

    private struct Group: Identifiable {
        let id: String
        let title: String
        let entries: [CalendarEntry]
        var trailing: String? = nil
    }

    var body: some View {
        let today = model.today
        let summary = window.day(day)
        let entries = window.entries(on: day, where: model.isVisible)
        List {
            Section {
                header(summary: summary, today: today)
                    .listRowSeparator(.hidden)
                    .calendarDetailRow()
            }
            if entries.isEmpty {
                Text(day < today ? "Nothing recorded" : "Nothing planned")
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
                    .calendarDetailRow()
            }
            ForEach(groups(entries, summary: summary, today: today)) { group in
                Section {
                    ForEach(group.entries) { entry in
                        NavigationLink(value: CalendarDetailDestination(entry)) {
                            CalendarEntryRow(entry: entry, today: today)
                        }
                        .navigationLinkIndicatorVisibility(.hidden)
                        .calendarDetailRow()
                    }
                } header: {
                    HStack {
                        Text(group.title)
                            .foregroundStyle(
                                group.id == "late" ? CubbyTokens.urgency : CubbyTokens.foregroundSecondary)
                        Spacer()
                        if let trailing = group.trailing {
                            Text(trailing).font(.cubbyData).foregroundStyle(CubbyTokens.foregroundSecondary)
                        }
                    }
                    .textCase(nil)
                    .accessibilityAddTraits(.isHeader)
                }
            }
            if day == window.rolledDay, window.rolledOverflow > 0 {
                Text("\(window.rolledOverflow) more late items are older than this read")
                    .font(.footnote)
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
                    .calendarDetailRow()
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(CubbyTokens.surface)
        .navigationTitle(CalendarStyle.shortDay(day))
        #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
        #endif
    }

    /// The bar already names the day, so the header is its facts: "Today · 310 kcal · 7 open tasks".
    @ViewBuilder
    private func header(summary: CalendarDay, today: EpochDay) -> some View {
        let facts = (day == today ? ["Today"] : []) + dayFacts(summary)
        if !facts.isEmpty {
            Text(facts.joined(separator: " · "))
                .font(.subheadline.monospacedDigit())
                .foregroundStyle(CubbyTokens.foregroundSecondary)
        }
    }

    private func dayFacts(_ summary: CalendarDay) -> [String] {
        var facts: [String] = []
        if summary.actualSpend != 0 { facts.append("\(CalendarStyle.money(summary.actualSpend)) spent") }
        if summary.plannedSpend != 0 { facts.append("\(CalendarStyle.money(summary.plannedSpend)) planned") }
        if summary.mealCount > 0, let kcal = summary.mealKcal {
            facts.append(ValueFormat.estimate(kcal, measure: .kcal, unit: "kcal"))
        }
        if summary.openTaskCount > 0 {
            facts.append(summary.openTaskCount == 1 ? "1 open task" : "\(summary.openTaskCount) open tasks")
        }
        return facts
    }

    private func groups(_ entries: [CalendarEntry], summary: CalendarDay, today: EpochDay) -> [Group] {
        let late = entries.filter { $0.lateDays(today: today) != nil }
        let rest = entries.filter { $0.kind != .event && $0.lateDays(today: today) == nil }
        let ongoing = rest.filter { $0.isMultiDay }
        let single = rest.filter { !$0.isMultiDay }
        func of(_ kinds: Set<CalendarEntryKind>) -> [CalendarEntry] {
            single.filter { kinds.contains($0.kind) }
        }
        let money = of([.expense, .purchase])
        let spent = money.compactMap(\.amount).reduce(0, +)
        return [
            Group(id: "late", title: "Late", entries: late),
            Group(
                id: "event", title: "Events",
                entries: entries.filter { $0.kind == .event }.sorted {
                    ($0.startAt ?? .distantPast, $0.title, $0.key) < (
                        $1.startAt ?? .distantPast, $1.title, $1.key
                    )
                }),
            Group(id: "task", title: "Tasks", entries: of([.task]), trailing: count(of([.task]))),
            Group(
                id: "meal", title: "Meals", entries: of([.meal]),
                trailing: summary.mealKcal.map { ValueFormat.estimate($0, measure: .kcal, unit: "kcal") }),
            Group(
                id: "money", title: "Spending", entries: money,
                trailing: money.isEmpty ? nil : CalendarStyle.money(spent)),
            Group(id: "outing", title: "Outings", entries: of([.outing])),
            Group(id: "garden", title: "Garden", entries: of([.planting])),
            Group(id: "shipment", title: "Deliveries", entries: of([.shipment])),
            Group(id: "project", title: "Projects", entries: of([.project])),
            Group(id: "ongoing", title: "Ongoing", entries: ongoing, trailing: count(ongoing)),
        ].filter { !$0.entries.isEmpty }
    }

    private func count(_ entries: [CalendarEntry]) -> String? {
        entries.count > 1 ? "\(entries.count)" : nil
    }
}

/// A dragged run of days on Year, read back: its totals and what happened inside it.
struct CalendarRangeSummary: View {
    let range: DayRange
    let window: CalendarWindow
    let model: CalendarModel
    let onOpenWeeks: () -> Void

    var body: some View {
        let totals = window.totals(range)
        // A planned meal is not yet cooked: count only days up to today, as the web range bar does.
        let cookedEnd = min(range.end, model.today + 1)
        let cooked =
            cookedEnd > range.start
            ? window.totals(DayRange(start: range.start, end: cookedEnd)).mealCount : 0
        let entries = Set(
            (range.start..<range.end).flatMap { window.entries(on: $0, where: model.isVisible) })
        let projects = entries.filter {
            $0.kind == .project || $0.kind == .event || ($0.isMultiDay && $0.kind != .planting)
        }
        List {
            Section {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text("\(CalendarStyle.monthDay(range.start)) → \(CalendarStyle.monthDay(range.end - 1))")
                        .font(.cubbyHeadline)
                        .foregroundStyle(CubbyTokens.foreground)
                        .accessibilityAddTraits(.isHeader)
                    Text("\(range.count) days · looking back")
                        .font(.subheadline).foregroundStyle(CubbyTokens.foregroundSecondary)
                    Text(
                        [
                            "\(CalendarStyle.money(totals.actualSpend)) spent",
                            "\(cooked) cooked",
                            "\(totals.taskCount - totals.openTaskCount) tasks done",
                        ].joined(separator: " · ")
                    )
                    .font(.footnote.monospacedDigit())
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
                }
                .accessibilityElement(children: .combine)
                .listRowSeparator(.hidden)
                .calendarDetailRow()
                Button("Show as weeks", systemImage: CubbyIcon.calendar.systemName, action: onOpenWeeks)
                    .tint(CubbyTokens.cta)
                    .calendarDetailRow()
            }
            if !projects.isEmpty {
                Section("Inside the range") {
                    ForEach(projects.sorted { $0.start < $1.start }) { entry in
                        NavigationLink(value: CalendarDetailDestination(entry)) {
                            CalendarEntryRow(entry: entry, today: model.today)
                        }
                        .navigationLinkIndicatorVisibility(.hidden)
                        .calendarDetailRow()
                    }
                }
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(CubbyTokens.surface)
        .navigationTitle("Range")
    }
}

extension View {
    /// A day-detail row in Orchard: hairline separators everywhere, and tighter insets on Mac where
    /// a pointer picks the row. iOS keeps the system's touch-sized insets.
    @ViewBuilder
    fileprivate func calendarDetailRow() -> some View {
        #if os(macOS)
            listRowInsets(
                EdgeInsets(top: 3, leading: CubbyTokens.Space.sm, bottom: 3, trailing: CubbyTokens.Space.sm)
            )
            .listRowSeparatorTint(CubbyTokens.hairline)
        #else
            listRowSeparatorTint(CubbyTokens.hairline)
        #endif
    }
}

/// What the floating card or phone sheet shows at its root.
enum CalendarDetailSubject: Hashable {
    case day(EpochDay)
    case range(DayRange)
}

/// The day detail's own navigation stack: the day (or range) at the root and the existing record
/// detail pushed inside it. ↗ hands the record to the full route; on Mac ⌘Return opens it in a
/// record window.
struct CalendarDetailStack: View {
    let subject: CalendarDetailSubject
    let window: CalendarWindow
    let model: CalendarModel
    @Binding var path: [CalendarDetailDestination]
    let onOpenFull: (RecordSelection) -> Void
    let onOpenWeeks: (DayRange) -> Void
    let onClose: () -> Void
    #if os(macOS)
        @Environment(\.openWindow) private var openWindow
    #endif

    private var closeButton: some View {
        Button("Close", systemImage: CubbyIcon.close.systemName, action: onClose)
            .labelStyle(.iconOnly)
            .help("Close day details (Esc)")
    }

    var body: some View {
        NavigationStack(path: $path) {
            Group {
                switch subject {
                case .day(let day):
                    CalendarDayContent(day: day, window: window, model: model)
                case .range(let range):
                    CalendarRangeSummary(range: range, window: window, model: model) { onOpenWeeks(range) }
                }
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { closeButton }
            }
            .navigationDestination(for: CalendarDetailDestination.self) { destination in
                switch destination {
                case .event(let key):
                    if let entry = window.entries[key], model.isVisible(entry) {
                        CalendarEventDetail(entry: entry)
                    } else {
                        ContentUnavailableView(
                            "Event unavailable", systemImage: CubbyIcon.calendar.systemName)
                    }
                case .record(let route):
                    recordDestination(route)
                }
            }
        }
    }

    private func recordDestination(_ route: Route) -> some View {
        RouteDestinationView(route: route)
            .toolbar {
                if case .entityDetail(let key, let id) = route {
                    // The card and the iPhone sheet are too narrow for a fourth bar button beside the
                    // record's own lens picker, Share, More and Edit, so ↗ rides the bottom bar on iOS.
                    #if os(iOS)
                        ToolbarItem(placement: .bottomBar) {
                            Button("Open full record", systemImage: CubbyIcon.externalLink.systemName) {
                                onOpenFull(RecordSelection(key: key, id: id))
                            }
                            .labelStyle(.titleAndIcon)
                        }
                    #else
                        ToolbarItem(placement: .primaryAction) {
                            Button("Open full record", systemImage: CubbyIcon.externalLink.systemName) {
                                onOpenFull(RecordSelection(key: key, id: id))
                            }
                            .help("Open the full record")
                        }
                    #endif
                    #if os(macOS)
                        ToolbarItem(placement: .primaryAction) {
                            Button("Open in New Window", systemImage: CubbyIcon.newWindow.systemName) {
                                openWindow(
                                    id: RecordSelection.windowID,
                                    value: RecordSelection(key: key, id: id))
                            }
                            .keyboardShortcut(.return, modifiers: .command)
                            .help("Open in a new window (⌘Return)")
                        }
                    #endif
                }
            }
    }
}
