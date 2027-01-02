import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// How calendar items and days read: the tinted kind mark, colour from the shared kind spec,
/// money and day labels in the household's calendar.
package enum CalendarStyle {
    /// The kind's colour from `CalendarKindSpec`, its planned or overdue colour when that applies.
    static func color(_ entry: CalendarEntry, today: EpochDay) -> Color {
        guard let event = entry.event(today: today) else { return CubbyTokens.graphiteSecondary }
        return CubbyTokens.asset(event.color.asset)
    }

    static func color(_ kind: CalendarEntryKind) -> Color {
        kind.spec.map { CubbyTokens.asset($0.color.asset) } ?? CubbyTokens.graphiteSecondary
    }

    static func symbol(_ entry: CalendarEntry, today: EpochDay) -> CubbyIcon {
        if entry.lateDays(today: today) != nil { return .error }
        if entry.kind == .task { return entry.isDone ? .success : .incomplete }
        if entry.kind == .planting { return .garden }
        return symbol(entry.kind)
    }

    static func symbol(_ kind: CalendarEntryKind) -> CubbyIcon {
        switch kind {
        case .task: .incomplete
        case .planting: .planting
        case .event: .calendar
        default: kind.entity.map(entitySymbol(for:)) ?? .calendar
        }
    }

    static func label(_ kind: CalendarEntryKind) -> String {
        switch kind {
        case .project: "Projects"
        case .task: "Tasks"
        case .planting: "Garden"
        case .meal: "Meals"
        case .shipment: "Shipments"
        case .outing: "Outings"
        case .expense: "Planned spend"
        case .purchase: "Purchases"
        case .event: "Events"
        }
    }

    /// Money for a cell or a total, retaining cents when present.
    static func money(_ value: Double) -> String { ValueFormat.currency(value) }

    static func lateLabel(_ days: Int) -> String { "\(days)d late" }

    /// "Thu, Dec 10"
    static func shortDay(_ day: EpochDay) -> String {
        DatePresentation.format(CalendarDays.date(day), as: .weekdayMonthDay)
    }

    /// "Thursday, December 10"
    static func longDay(_ day: EpochDay) -> String {
        DatePresentation.format(CalendarDays.date(day), as: .weekdayLongMonthDay)
    }

    /// "Dec 10"
    static func monthDay(_ day: EpochDay) -> String {
        DatePresentation.format(CalendarDays.date(day), as: .monthDay)
    }

    /// "Dec 3 – Dec 9"; a span across New Year names both years ("Dec 29, 2026 – Jan 2, 2027").
    static func dayRange(_ first: EpochDay, _ last: EpochDay) -> String {
        let crossesYear = CalendarDays.civil(first).year != CalendarDays.civil(last).year
        let preset: DatePresentation.Preset = crossesYear ? .dateShort : .monthDay
        return
            "\(DatePresentation.format(CalendarDays.date(first), as: preset)) – \(DatePresentation.format(CalendarDays.date(last), as: preset))"
    }

    static func monthName(_ day: EpochDay, wide: Bool = true) -> String {
        DatePresentation.format(CalendarDays.date(day), as: wide ? .monthLong : .monthShort)
    }

    static func monthYear(_ day: EpochDay) -> String {
        DatePresentation.format(CalendarDays.date(day), as: .monthLongYear)
    }

    /// One-letter or short weekday headers, Sunday first.
    static func weekdaySymbols(short: Bool) -> [String] {
        var calendar = Calendar(identifier: .gregorian)
        calendar.locale = .current
        return short ? calendar.veryShortStandaloneWeekdaySymbols : calendar.shortStandaloneWeekdaySymbols
    }

    /// The title over a period: "December 2026", "Dec 6 – 12", "2026".
    static func title(_ range: CalendarPeriodRange, period: CalendarViewPeriod) -> String {
        let first = range.activeStart
        let last = range.activeEnd - 1
        let crossesYear = CalendarDays.civil(first).year != CalendarDays.civil(last).year
        switch period {
        case .year: return String(CalendarDays.civil(first).year)
        case .month, .schedule: return monthYear(first)
        case .quarter, .halfYear:
            let start = DatePresentation.format(
                CalendarDays.date(first), as: crossesYear ? .monthShortYear : .monthShort)
            return "\(start) – \(monthYear(last))"
        case .week, .fortnight, .fourWeeks:
            return dayRange(first, last)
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

    /// The row's spoken summary: kind, title, status, context, money, gap, detail and people.
    /// Project cards carry `statusLabel` as the leading segment of `context` for web and visual
    /// rows; strip that leading duplicate here so VoiceOver announces project status once while
    /// keeping any trailing kind text and keeping status when context is absent.
    package static func accessibilityLabel(
        entry: CalendarEntry, card: CalendarCard, late: Int?
    ) -> String {
        var parts = [entry.kind.entity.map { EntityCatalog[$0].singular } ?? "Event", entry.title]
        if let label = card.statusLabel { parts.append(label) }
        if let late { parts.append(lateLabel(late)) }
        if entry.isDone, card.statusLabel == nil { parts.append("done") }
        if let mark = card.contextMark { parts.append(mark.name) }
        if let context = spokenContext(for: entry, card: card) { parts.append(context) }
        if let money = card.money { parts.append(money.text) }
        if let gap = card.gap { parts.append(gap) }
        if let detail = card.detail { parts.append(detail) }
        parts.append(contentsOf: card.people.map(\.label))
        return parts.joined(separator: ", ")
    }

    private static func spokenContext(for entry: CalendarEntry, card: CalendarCard) -> String? {
        guard let context = card.contextFull ?? card.context else { return nil }
        guard entry.kind == .project, let statusLabel = card.statusLabel else { return context }
        let normalizedStatus = normalizedSegment(statusLabel)
        guard !normalizedStatus.isEmpty else { return context }
        let segments = context.split(separator: " · ", omittingEmptySubsequences: false)
        guard let first = segments.first, normalizedSegment(first) == normalizedStatus else {
            return context
        }
        let remainder = segments.dropFirst().joined(separator: " · ")
        return remainder.isEmpty ? nil : remainder
    }

    private static func normalizedSegment<S: StringProtocol>(_ text: S) -> String {
        let trimmed = text.drop(while: \.isWhitespace)
        let endTrimmed = trimmed.reversed().drop(while: \.isWhitespace).reversed()
        return String(endTrimmed).lowercased()
    }
}

/// One item as web's calendar card, up to three lines: the record's image (or its tinted kind or
/// status mark) and title; context beside the money; then any gap and the detail, with the
/// record's people trailing. A late Task or planned Expense says how late in terracotta. Grid chips
/// (`showsDetail == false`) keep the title and the money on one line.
package struct CalendarEntryRow: View {
    let entry: CalendarEntry
    let today: EpochDay
    var showsDetail = true

    @ScaledMetric(relativeTo: .body) private var leadSize: CGFloat = 32

    package init(entry: CalendarEntry, today: EpochDay, showsDetail: Bool = true) {
        self.entry = entry
        self.today = today
        self.showsDetail = showsDetail
    }

    package var body: some View {
        if entry.kind == .event {
            CalendarEventRow(entry: entry, compact: !showsDetail, showsCalendars: showsDetail)
        } else {
            entityRow
        }
    }

    private var entityRow: some View {
        let late = entry.lateDays(today: today)
        let card = entry.card
        return HStack(alignment: .top, spacing: CubbyTokens.Space.md) {
            lead(card, late: late)
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                    Text(entry.title)
                        .font(.cubbyBody.weight(.medium))
                        .foregroundStyle(
                            entry.isDone ? CubbyTokens.graphiteSecondary : CubbyTokens.foreground
                        )
                        .strikethrough(entry.isDone && entry.kind == .task)
                        .lineLimit(showsDetail ? 3 : 1)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if !showsDetail, let money = card.money { CalendarMoneyText(money: money) }
                }
                if showsDetail { detailLines(card, late: late) }
            }
        }
        .padding(.vertical, showsDetail ? 2 : 0)
        .frame(minHeight: CubbyTokens.hitTarget)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityLabel(CalendarStyle.accessibilityLabel(entry: entry, card: card, late: late))
    }

    /// The record's image when it has one; otherwise its kind or status mark on a quiet tile of the
    /// kind's colour, so every title starts at the same edge.
    @ViewBuilder private func lead(_ card: CalendarCard, late: Int?) -> some View {
        let color = late != nil ? CubbyTokens.urgency : CalendarStyle.color(entry, today: today)
        if late == nil, let url = card.imageURL {
            MediaCover(url: url, size: leadSize, symbol: CalendarStyle.symbol(entry.kind), contentMode: .fill)
                .accessibilityHidden(true)
        } else {
            let symbol =
                late != nil
                ? CubbyIcon.error : card.statusSymbol ?? CalendarStyle.symbol(entry, today: today)
            Image(symbol)
                .font(.system(size: leadSize * 0.5, weight: .semibold))
                .foregroundStyle(color)
                .frame(width: leadSize, height: leadSize)
                .background(
                    color.opacity(0.12),
                    in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.control, style: .continuous)
                )
                .accessibilityHidden(true)
        }
    }

    @ViewBuilder private func detailLines(_ card: CalendarCard, late: Int?) -> some View {
        let contextLine = card.context != nil || card.contextMark != nil || card.money != nil
        let detailLine = card.gap != nil || card.detail != nil || late != nil
        if contextLine {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                if let mark = card.contextMark {
                    if let url = mark.imageURL {
                        MediaCover(url: url, size: 14, symbol: .item, contentMode: .fit)
                            .environment(\.logoPlate, true)
                            .alignmentGuide(.firstTextBaseline) { $0[.bottom] - 2 }
                            .accessibilityHidden(true)
                    } else if card.context == nil {
                        Text(mark.name)
                    }
                }
                if let context = card.context {
                    Text(context)
                        .font(card.contextMono ? .footnote.monospacedDigit() : .footnote)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
                Spacer(minLength: CubbyTokens.Space.sm)
                if let money = card.money { CalendarMoneyText(money: money) }
                if !detailLine { CalendarPeople(people: card.people) }
            }
            .font(.footnote)
            .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
        if detailLine {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                Group {
                    if let late {
                        Text(
                            "Was due \(CalendarStyle.monthDay(entry.start)) · \(CalendarStyle.lateLabel(late))"
                        )
                        .foregroundStyle(CubbyTokens.urgency)
                    } else {
                        let separator = card.gap != nil && card.detail != nil ? " · " : ""
                        Text("\(gapText(card.gap))\(separator)\(Text(card.detail ?? ""))")
                    }
                }
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
                CalendarPeople(people: card.people)
            }
            .font(.footnote)
            .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
    }

    private func gapText(_ gap: String?) -> Text {
        guard let gap else { return Text("") }
        return Text("\(Image(.notStarted)) \(gap)").foregroundStyle(CubbyTokens.warningInk)
    }
}

/// A card's figure: money to the cent, or a shipment's state, in its tone. Never truncates; the
/// title yields instead.
struct CalendarMoneyText: View {
    let money: CalendarCard.Money

    var body: some View {
        HStack(spacing: CubbyTokens.Space.xs) {
            if let symbol = money.symbol { Image(symbol).imageScale(.small) }
            Text(money.text)
        }
        .font(.footnote.monospacedDigit())
        .foregroundStyle(color)
        .lineLimit(1)
        .fixedSize()
    }

    private var color: Color {
        switch money.tone {
        case .standard: CubbyTokens.foreground
        case .muted: CubbyTokens.graphiteSecondary
        case .accent: CalendarStyle.color(.purchase)
        case .warning: CubbyTokens.warningInk
        case .destructive: CubbyTokens.destructive
        case .positive: CubbyTokens.positive
        }
    }
}

/// Who bought it and who it was for: small monograms, labelled for VoiceOver by the row.
struct CalendarPeople: View {
    let people: [CalendarCard.Person]
    @ScaledMetric(relativeTo: .footnote) private var size: CGFloat = 18
    @Environment(AppModel.self) private var appModel: AppModel?

    var body: some View {
        if !people.isEmpty {
            HStack(spacing: -4) {
                ForEach(people) { person in
                    PeopleMark(
                        person: PersonIdentity(
                            id: person.id,
                            name: person.name,
                            imageURL: appModel?.memberPhotos.photoURL(for: person.id)),
                        size: size
                    )
                    .overlay(Circle().strokeBorder(CubbyTokens.surface, lineWidth: 1.5))
                    .help(person.label)
                }
            }
            .fixedSize()
            .accessibilityHidden(true)
        }
    }
}

/// Interactive day cell button shared by the calendar grid views: trailing hairline separator,
/// full-cell hit target, plain button chrome, selection trait and spoken day summary.
struct CalendarDayCellButton<Label: View>: View {
    let day: EpochDay
    let summary: CalendarDay
    let visibleCount: Int
    let today: EpochDay
    let isSelected: Bool
    var accessibilitySuffix: String = ""
    let action: () -> Void
    @ViewBuilder let label: () -> Label

    var body: some View {
        Button(action: action) {
            label()
                .overlay(alignment: .trailing) {
                    Rectangle().fill(CubbyTokens.hairline).frame(width: CubbyTokens.hairlineWidth)
                }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(
            CalendarStyle.accessibilityLabel(
                day: day, summary: summary, visibleCount: visibleCount, today: today
            ) + accessibilitySuffix
        )
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }
}

/// A destination in the day card or sheet.
enum CalendarDetailDestination: Hashable {
    case record(Route)
    case event(String)

    init?(_ entry: CalendarEntry) {
        if entry.kind == .event {
            self = .event(entry.key)
        } else if let record = entry.record {
            self = .record(.entityDetail(record.key, id: record.id))
        } else {
            return nil
        }
    }
}
