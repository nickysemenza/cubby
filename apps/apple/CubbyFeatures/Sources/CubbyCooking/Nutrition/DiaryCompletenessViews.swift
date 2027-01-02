import CubbyDesignSystem
import CubbyKit
import SwiftUI

extension DiaryDayRecordStateKind {
    fileprivate var icon: CubbyIcon? {
        switch self {
        case .upcoming: nil
        case .empty: .emptySlot
        case .planned: .pending
        case .partlyLogged, .reviewedPartial: .partial
        case .logged: .check
        case .reviewedComplete: .verified
        case .reviewedFasting: .excluded
        case .reviewedUntracked, .unrecognized: .unknown
        }
    }
}

extension DiaryDayRecordStateTone {
    @MainActor fileprivate var color: Color {
        switch self {
        case .positive: CubbyTokens.positive
        case .warning: CubbyTokens.warning
        case .muted, .neutral, .unrecognized: CubbyTokens.graphiteSecondary
        }
    }
}

/// How complete each day's record is, driven by server `day.recordState` and `insights.completeness`.
/// A month is a calendar; a week is a list that states each record in words. Choosing a day opens it.
struct DiaryCompletenessSection: View {
    let dates: [String]
    let days: [String: DiaryWeekDaySummary]
    let today: String
    let isMonth: Bool
    let serverCompleteness: DiaryWeekInsightsCompleteness?
    let onSelectDay: (String) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            CubbySectionHeader("Diary completeness", style: .editorial)
            Text(summaryText)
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
                        if date != dates.last { Separator() }
                    }
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("nutrition.insights.completeness")
    }

    private var summaryText: String {
        let notLoaded = dates.filter { $0 <= today && days[$0]?.recordState == nil }.count
        if !isMonth, let serverCompleteness, notLoaded == 0 {
            return serverCompleteness.summary
        }
        var settled = 0
        var open = 0
        var calorieGaps = 0
        for date in dates where date <= today {
            guard let state = days[date]?.recordState else { continue }
            if state.isSettled { settled += 1 } else { open += 1 }
            if state.hasCalorieGaps { calorieGaps += 1 }
        }
        let total = settled + open
        var parts = [
            total == 0
                ? "No days to check yet."
                : "\(settled) of \(total) days have a complete record."
        ]
        if calorieGaps > 0 {
            parts.append(
                "\(calorieGaps) \(calorieGaps == 1 ? "day has" : "days have") food with missing or estimated calories."
            )
        }
        if notLoaded > 0 {
            parts.append("\(notLoaded) \(notLoaded == 1 ? "day has" : "days have") not loaded.")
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
        let state = days[date]?.recordState
        return Button {
            onSelectDay(date)
        } label: {
            VStack(spacing: CubbyTokens.Space.xs) {
                Text(dayNumber(date))
                    .font(.caption.weight(date == today ? .bold : .regular).monospacedDigit())
                    .foregroundStyle(date == today ? CubbyTokens.interaction : CubbyTokens.foreground)
                recordIcon(state)
            }
            .frame(maxWidth: .infinity, minHeight: CubbyTokens.hitTarget)
            .background(
                state?.isSettled == true ? CubbyTokens.well : .clear,
                in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip, style: .continuous)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(spoken(date, state: state))
        .accessibilityHint("Opens this day")
    }

    private func recordIcon(_ state: DiaryDayRecordState?) -> some View {
        HStack(spacing: 1) {  // token-ok: 1pt heatmap cell gutter
            if let state, let icon = state.kind.icon {
                Image(icon).foregroundStyle(state.tone.color)
            } else {
                Color.clear.frame(width: 1, height: 10)
            }
            if state?.hasCalorieGaps == true { Image(.warning).foregroundStyle(CubbyTokens.warning) }
        }
        .font(.caption2)
        .accessibilityHidden(true)
    }

    private func dayNumber(_ date: String) -> String {
        date.split(separator: "-").last.flatMap { Int($0) }.map(String.init) ?? date
    }

    /// Only the records this period holds, each with its own mark.
    private var legend: some View {
        var seenKinds: Set<DiaryDayRecordStateKind> = []
        var items: [DiaryDayRecordState] = []
        for date in dates {
            if let state = days[date]?.recordState, state.kind.icon != nil,
                seenKinds.insert(state.kind).inserted
            {
                items.append(state)
            }
        }
        return WrappingFactsLayout(spacing: CubbyTokens.Space.md) {
            ForEach(items, id: \.kind) { state in
                if let icon = state.kind.icon {
                    legendItem(icon, color: state.tone.color, label: state.label)
                }
            }
            if dates.contains(where: { days[$0]?.recordState?.hasCalorieGaps == true }) {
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
        let state = day?.recordState
        return Button {
            onSelectDay(date)
        } label: {
            HStack(spacing: CubbyTokens.Space.sm) {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(title(date))
                        .font(.subheadline.weight(date == today ? .semibold : .regular))
                        .foregroundStyle(CubbyTokens.foreground)
                    HStack(spacing: CubbyTokens.Space.xs) {
                        if let state, let icon = state.kind.icon {
                            Image(icon).foregroundStyle(state.tone.color)
                        }
                        Text(state?.label ?? "Not loaded").foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                    .font(.caption)
                    if state?.hasCalorieGaps == true {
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
        .accessibilityLabel(spoken(date, state: state))
        .accessibilityHint("Opens this day")
    }

    private func title(_ date: String) -> String {
        DatePresentation.format(day: date, as: .weekdayMonthDay) ?? date
    }

    private func spoken(_ date: String, state: DiaryDayRecordState?) -> String {
        let day = days[date]
        return [
            title(date), state?.label ?? "Not loaded",
            state?.hasCalorieGaps == true ? "Calories incomplete" : nil,
            day.flatMap { $0.eaten > 0 ? $0.actual.spoken(.calories) : nil },
        ].compactMap { $0 }.joined(separator: ", ")
    }
}
