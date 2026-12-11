import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// How calendar items and days read: the tinted kind mark, colour from the shared kind spec,
/// money and day labels in the household's calendar.
enum CalendarStyle {
    /// The kind's colour from `CalendarKindSpec`, its planned or overdue colour when that applies.
    static func color(_ entry: CalendarEntry, today: EpochDay) -> Color {
        guard let event = entry.event(today: today) else { return CubbyTokens.graphiteSecondary }
        return CubbyTokens.asset(event.color.asset)
    }

    static func color(_ kind: CalendarEntryKind) -> Color {
        kind.spec.map { CubbyTokens.asset($0.color.asset) } ?? CubbyTokens.graphiteSecondary
    }

    static func symbol(_ entry: CalendarEntry, today: EpochDay) -> String {
        if entry.lateDays(today: today) != nil { return "exclamationmark.circle" }
        if entry.kind == .task { return entry.isDone ? "checkmark.circle.fill" : "circle" }
        if entry.kind == .planting { return "leaf" }
        return symbol(entry.kind)
    }

    static func symbol(_ kind: CalendarEntryKind) -> String {
        switch kind {
        case .task: "circle"
        case .planting: "leaf"
        default: entitySymbol(for: kind.entity)
        }
    }

    static func label(_ kind: CalendarEntryKind) -> String {
        switch kind {
        case .project: "Projects"
        case .task: "Tasks"
        case .planting: "Garden"
        case .meal: "Meals"
        case .shipment: "Shipments"
        case .expense: "Planned spend"
        case .purchase: "Purchases"
        }
    }

    /// Whole dollars for a cell or a total (`$2,480`, `-$5`).
    static func money(_ value: Double) -> String { ValueFormat.currency(value.rounded()) }

    static func lateLabel(_ days: Int) -> String { "\(days)d late" }

    private static func style(_ base: Date.FormatStyle) -> Date.FormatStyle {
        var style = base
        style.timeZone = HouseholdDay.timeZone
        return style
    }

    /// "Thu, Dec 10"
    static func shortDay(_ day: EpochDay) -> String {
        CalendarDays.date(day).formatted(style(.dateTime.weekday(.abbreviated).month(.abbreviated).day()))
    }

    /// "Thursday, December 10"
    static func longDay(_ day: EpochDay) -> String {
        CalendarDays.date(day).formatted(style(.dateTime.weekday(.wide).month(.wide).day()))
    }

    /// "Dec 10"
    static func monthDay(_ day: EpochDay) -> String {
        CalendarDays.date(day).formatted(style(.dateTime.month(.abbreviated).day()))
    }

    static func monthName(_ day: EpochDay, wide: Bool = true) -> String {
        CalendarDays.date(day).formatted(style(.dateTime.month(wide ? .wide : .abbreviated)))
    }

    static func monthYear(_ day: EpochDay) -> String {
        CalendarDays.date(day).formatted(style(.dateTime.month(.wide).year()))
    }

    /// One-letter or short weekday headers, Sunday first.
    static func weekdaySymbols(short: Bool) -> [String] {
        var calendar = Calendar(identifier: .gregorian)
        calendar.locale = .current
        return short ? calendar.veryShortStandaloneWeekdaySymbols : calendar.shortStandaloneWeekdaySymbols
    }

    /// The title over a period: "December 2026", "Dec 6 – 12", "2026".
    static func title(_ range: CalendarPeriodRange, period: CalendarViewPeriod) -> String {
        switch period {
        case .year: return String(CalendarDays.civil(range.activeStart).year)
        case .month, .schedule: return monthYear(range.activeStart)
        case .quarter, .halfYear:
            return "\(monthName(range.activeStart, wide: false)) – \(monthYear(range.activeEnd - 1))"
        case .week, .fortnight, .fourWeeks:
            return "\(monthDay(range.activeStart)) – \(monthDay(range.activeEnd - 1))"
        }
    }

    /// The day's spoken summary: its date, how many items and what it spent.
    static func accessibilityLabel(day: EpochDay, summary: CalendarDay, visibleCount: Int, today: EpochDay)
        -> String
    {
        var parts = [longDay(day)]
        if day == today { parts.append("Today") }
        parts.append(visibleCount == 1 ? "1 item" : "\(visibleCount) items")
        if summary.actualSpend != 0 { parts.append("\(money(summary.actualSpend)) spent") }
        if summary.plannedSpend != 0 { parts.append("\(money(summary.plannedSpend)) planned") }
        return parts.joined(separator: ", ")
    }
}

/// The kind mark: a tinted SF Symbol, never a coloured edge.
struct CalendarKindMark: View {
    let symbol: String
    let color: Color

    var body: some View {
        Image(systemName: symbol)
            .font(.caption.weight(.semibold))
            .foregroundStyle(color)
            .frame(minWidth: 16)
            .accessibilityHidden(true)
    }
}

/// One item as a list row: tinted mark, title, one meta line, and a trailing amount. Late items
/// read "Nd late" in terracotta; done tasks are struck through.
struct CalendarEntryRow: View {
    let entry: CalendarEntry
    let today: EpochDay
    /// Draw the meta line (day lists); grid chips omit it.
    var showsDetail = true

    var body: some View {
        let late = entry.lateDays(today: today)
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
            CalendarKindMark(
                symbol: CalendarStyle.symbol(entry, today: today),
                color: late != nil ? CubbyTokens.urgency : CalendarStyle.color(entry, today: today))
            VStack(alignment: .leading, spacing: 2) {
                Text(entry.title)
                    .font(.cubbyBody)
                    .foregroundStyle(entry.isDone ? CubbyTokens.graphiteSecondary : CubbyTokens.foreground)
                    .strikethrough(entry.isDone && entry.kind == .task)
                if showsDetail, let line = metaLine(late: late) {
                    Text(line)
                        .font(.footnote)
                        .foregroundStyle(late != nil ? CubbyTokens.urgency : CubbyTokens.graphiteSecondary)
                }
            }
            Spacer(minLength: CubbyTokens.Space.sm)
            if let amount = entry.amount {
                VStack(alignment: .trailing, spacing: 0) {
                    Text(ValueFormat.currency(amount))
                        .font(.cubbyData)
                        .foregroundStyle(amount < 0 ? CubbyTokens.graphiteSecondary : CubbyTokens.foreground)
                    if entry.isPlanned {
                        Text("planned").font(.caption2).foregroundStyle(CubbyTokens.warningInk)
                    }
                }
            }
        }
        .frame(minHeight: CubbyTokens.hitTarget)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityLabel(accessibilityText(late: late))
    }

    private func metaLine(late: Int?) -> String? {
        var parts: [String] = []
        if let late {
            parts.append("Was due \(CalendarStyle.monthDay(entry.start)) · \(CalendarStyle.lateLabel(late))")
        }
        if entry.isETA { parts.append("Expected") }
        if let detail = entry.detail { parts.append(detail) }
        if entry.isMultiDay, late == nil {
            parts.append("\(CalendarStyle.monthDay(entry.start)) – \(CalendarStyle.monthDay(entry.end - 1))")
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private func accessibilityText(late: Int?) -> String {
        var parts = [EntityCatalog[entry.kind.entity].singular, entry.title]
        if let late { parts.append(CalendarStyle.lateLabel(late)) }
        if entry.isDone { parts.append("done") }
        if let detail = entry.detail { parts.append(detail) }
        if let amount = entry.amount {
            parts.append(ValueFormat.currency(amount) + (entry.isPlanned ? " planned" : ""))
        }
        return parts.joined(separator: ", ")
    }
}

/// The record a calendar item opens.
extension CalendarEntry {
    var selection: RecordSelection { RecordSelection(key: kind.entity, id: recordID) }
    var route: Route { .entityDetail(kind.entity, id: recordID) }
}
