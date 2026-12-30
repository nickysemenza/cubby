import CubbyDesignSystem
import CubbyKit
import SwiftUI

extension DiaryDayRecord {
    fileprivate var color: Color {
        switch self {
        case .logged, .reviewed(.complete): CubbyTokens.positive
        case .partlyLogged, .reviewed(.partial): CubbyTokens.warning
        default: CubbyTokens.graphiteSecondary
        }
    }
}

/// How complete each day's record is. A month is a calendar; a week is a list that states each
/// record in words. Choosing a day opens it.
struct DiaryCompletenessSection: View {
    let dates: [String]
    let days: [String: DiaryWeekDaySummary]
    let today: String
    let isMonth: Bool
    let onSelectDay: (String) -> Void

    var body: some View {
        let counts = DiaryCompleteness(dates: dates, days: days, today: today)
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            CubbySectionHeader("Diary completeness", style: .editorial)
            Text(summary(counts))
                .font(.subheadline)
                .foregroundStyle(CubbyTokens.foregroundSecondary)
                .fixedSize(horizontal: false, vertical: true)
            if isMonth {
                calendar
                legend
            } else {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(dates, id: \.self) { date in
                        dayRow(date)
                        if date != dates.last { SheetCardDivider(inset: 0) }
                    }
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("nutrition.insights.completeness")
    }

    private func summary(_ counts: DiaryCompleteness) -> String {
        let total = counts.settled + counts.open
        var parts = [
            total == 0
                ? "No days to check yet."
                : "\(counts.settled) of \(total) days have a complete record."
        ]
        if counts.calorieGaps > 0 {
            parts.append(
                "\(counts.calorieGaps) \(counts.calorieGaps == 1 ? "day has" : "days have") food with missing or estimated calories."
            )
        }
        if counts.notLoaded > 0 {
            parts.append("\(counts.notLoaded) \(counts.notLoaded == 1 ? "day has" : "days have") not loaded.")
        }
        return parts.joined(separator: " ")
    }

    // MARK: - Calendar

    /// The dates in rows of seven, padded so each column is one weekday.
    private var weeks: [[String?]] {
        guard let first = dates.first, let start = DiaryWeekMath.weekStart(for: first),
            let offset = DiaryWeekMath.days(from: start).firstIndex(of: first)
        else { return [] }
        var cells: [String?] = Array(repeating: nil, count: offset) + dates.map(Optional.some)
        while cells.count % 7 != 0 { cells.append(nil) }
        return stride(from: 0, to: cells.count, by: 7).map { Array(cells[$0..<$0 + 7]) }
    }

    private var weekdays: [String] {
        guard let first = dates.first, let start = DiaryWeekMath.weekStart(for: first) else { return [] }
        return DiaryWeekMath.days(from: start)
    }

    private var calendar: some View {
        Grid(horizontalSpacing: 2, verticalSpacing: 2) {
            GridRow {
                ForEach(weekdays, id: \.self) { day in
                    Text(DatePresentation.format(day: day, as: .weekdayShort) ?? "")
                        .font(.caption2)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .lineLimit(1)
                        .minimumScaleFactor(0.7)
                        .frame(maxWidth: .infinity)
                }
            }
            .accessibilityHidden(true)
            ForEach(
                weeks.stableKeyed { week in week.compactMap { $0 }.first ?? "empty" }
            ) { weekEntry in
                GridRow {
                    ForEach(
                        weekEntry.value.stableKeyed { $0 ?? "pad" }
                    ) { dayEntry in
                        if let date = dayEntry.value {
                            cell(date)
                        } else {
                            Color.clear.frame(maxWidth: .infinity, minHeight: CubbyTokens.hitTarget)
                                .accessibilityHidden(true)
                        }
                    }
                }
            }
        }
    }

    private func cell(_ date: String) -> some View {
        let record = DiaryDayRecord(days[date], today: today)
        return Button {
            onSelectDay(date)
        } label: {
            VStack(spacing: CubbyTokens.Space.xs) {
                Text(dayNumber(date))
                    .font(.caption.weight(date == today ? .bold : .regular).monospacedDigit())
                    .foregroundStyle(date == today ? CubbyTokens.interaction : CubbyTokens.foreground)
                recordIcon(record, gaps: days[date]?.hasCalorieGaps == true)
            }
            .frame(maxWidth: .infinity, minHeight: CubbyTokens.hitTarget)
            .background(
                record.isSettled ? CubbyTokens.well : .clear,
                in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip, style: .continuous)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(spoken(date, record: record))
        .accessibilityHint("Opens this day")
    }

    private func recordIcon(_ record: DiaryDayRecord, gaps: Bool) -> some View {
        HStack(spacing: 1) {  // token-ok: 1pt heatmap cell gutter
            if let icon = record.icon {
                Image(icon).foregroundStyle(record.color)
            } else {
                Color.clear.frame(width: 1, height: 10)
            }
            if gaps { Image(.warning).foregroundStyle(CubbyTokens.warning) }
        }
        .font(.caption2)
        .accessibilityHidden(true)
    }

    private func dayNumber(_ date: String) -> String {
        date.split(separator: "-").last.flatMap { Int($0) }.map(String.init) ?? date
    }

    /// Only the records this period holds, each with its own mark.
    private var legend: some View {
        var seen: [DiaryDayRecord] = []
        for date in dates {
            let record = DiaryDayRecord(days[date], today: today)
            if record.icon != nil, !seen.contains(record) { seen.append(record) }
        }
        return WrappingFactsLayout(spacing: CubbyTokens.Space.md) {
            ForEach(seen, id: \.self) { record in
                if let icon = record.icon { legendItem(icon, color: record.color, label: record.label) }
            }
            if dates.contains(where: { days[$0]?.hasCalorieGaps == true }) {
                legendItem(.warning, color: CubbyTokens.warning, label: "Calories incomplete")
            }
        }
        .accessibilityHidden(true)
    }

    private func legendItem(_ icon: CubbyIcon, color: Color, label: String) -> some View {
        HStack(spacing: CubbyTokens.Space.xs) {
            Image(icon).font(.caption2).foregroundStyle(color)
            Text(label).font(.caption).foregroundStyle(CubbyTokens.graphiteSecondary)
        }
    }

    // MARK: - List

    private func dayRow(_ date: String) -> some View {
        let day = days[date]
        let record = DiaryDayRecord(day, today: today)
        return Button {
            onSelectDay(date)
        } label: {
            HStack(spacing: CubbyTokens.Space.sm) {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(title(date))
                        .font(.subheadline.weight(date == today ? .semibold : .regular))
                        .foregroundStyle(CubbyTokens.foreground)
                    HStack(spacing: CubbyTokens.Space.xs) {
                        if let icon = record.icon { Image(icon).foregroundStyle(record.color) }
                        Text(record.label).foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                    .font(.caption)
                    if day?.hasCalorieGaps == true {
                        Text("Calories incomplete").font(.caption).foregroundStyle(CubbyTokens.warningInk)
                    }
                }
                Spacer(minLength: CubbyTokens.Space.sm)
                if let day, day.eaten > 0 {
                    Text(day.actual.label(.calories))
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                }
                Image(.chevronRight).font(.caption2).foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            .padding(.vertical, CubbyTokens.Space.xs)
            .frame(minHeight: CubbyTokens.hitTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(spoken(date, record: record))
        .accessibilityHint("Opens this day")
    }

    private func title(_ date: String) -> String {
        DatePresentation.format(day: date, as: .weekdayMonthDay) ?? date
    }

    private func spoken(_ date: String, record: DiaryDayRecord) -> String {
        let day = days[date]
        return [
            title(date), record.label,
            day?.hasCalorieGaps == true ? "Calories incomplete" : nil,
            day.flatMap { $0.eaten > 0 ? $0.actual.spoken(.calories) : nil },
        ].compactMap { $0 }.joined(separator: ", ")
    }
}
