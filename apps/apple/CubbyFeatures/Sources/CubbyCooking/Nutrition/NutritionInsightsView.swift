import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Nutrition details for one person: everything behind the day's figures, then the same nutrients over
/// a week or a month with their sources and how complete the record is.
struct NutritionInsightsView: View {
    enum Span: Hashable {
        case day
        case week
        case month
    }

    let diary: NutritionDiaryModel
    /// Opens a day in the diary and leaves this screen.
    let onSelectDay: (String) -> Void
    let onEditTargets: () -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var span: Span = .day
    @State private var nutrient: DiaryNutrient = .calories
    @State private var personID: String?
    @State private var insights: NutritionInsightsModel?

    private var person: NutritionPersonOption? {
        diary.people.first { $0.id == (personID ?? diary.activePersonID) } ?? diary.primaryPerson
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.lg) {
                    ChoiceStrip(
                        "Period", selection: $span,
                        options: [(.day, "Day"), (.week, "Week"), (.month, "Month")]
                    )
                    .accessibilityIdentifier("nutrition.insights.span")
                    if diary.people.count > 1 { personPicker }
                    if let person {
                        switch span {
                        case .day: NutritionDayDetails(diary: diary, person: person)
                        case .week, .month: period
                        }
                    }
                    CubbyButton("Weight trend and program", icon: .trend, role: .secondary) {
                        onEditTargets()
                    }
                }
                .padding(CubbyTokens.Space.md)
                .frame(maxWidth: CubbyTokens.readingWidth, alignment: .leading)
                .frame(maxWidth: .infinity)
            }
            .background(CubbyTokens.canvas)
            .navigationTitle("Nutrition")
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() } }
            }
            .navigationDestination(for: DiaryEntrySelection.self) {
                FoodSourceView(entry: $0, client: diary.client)
            }
            .navigationDestination(for: Route.self) { RouteDestinationView(route: $0) }
        }
        .task(id: PeriodRequest(span: span, personID: person?.id)) { await loadPeriod() }
        #if os(macOS)
            .frame(minWidth: 520, minHeight: 620)
        #endif
        .accessibilityIdentifier("nutrition.insights")
    }

    private var personPicker: some View {
        Picker("Person", selection: Binding(get: { person?.id }, set: { personID = $0 })) {
            ForEach(diary.people) { Text($0.name).tag(Optional($0.id)) }
        }
        .pickerStyle(.menu)
        .frame(minHeight: CubbyTokens.hitTarget)
    }

    // MARK: - Week and month

    private struct PeriodRequest: Hashable {
        let span: Span
        let personID: String?
    }

    private func loadPeriod() async {
        guard span != .day, let id = person?.id else { return }
        let next: NutritionInsightsModel.Span = span == .month ? .month : .week
        guard let insights else {
            let model = NutritionInsightsModel(
                personID: id, anchor: diary.day, span: next, client: diary.client)
            insights = model
            await model.load()
            return
        }
        await insights.show(span: next, personID: id)
    }

    @ViewBuilder private var period: some View {
        if let insights {
            periodHeader(insights)
            if let failure = insights.failure {
                InlineLoadFailure(message: failure, isRetrying: insights.isLoading) { await insights.load() }
            }
            if insights.loadedDays.isEmpty {
                if insights.isLoading {
                    LoadingIndicator(label: "Loading diary").frame(maxWidth: .infinity, minHeight: 160)
                }
            } else {
                SheetCard { trendCard(insights) }
                if insights.loadedDays.contains(where: { !$0.nutrients.isEmpty }) {
                    SheetCard { DiaryNutrientHistory(days: insights.loadedDays, onSelectDay: onSelectDay) }
                }
                SheetCard {
                    WeeklyContributorsView(
                        contributors: { insights.contributors(for: $0) }, onSelectDay: onSelectDay)
                }
                SheetCard {
                    DiaryCompletenessSection(
                        dates: insights.dates, days: insights.days, today: HouseholdDay.string(for: .now),
                        isMonth: insights.span == .month,
                        serverCompleteness: insights.weekInsights?.completeness,
                        onSelectDay: onSelectDay)
                }
            }
        } else {
            LoadingIndicator(label: "Loading diary").frame(maxWidth: .infinity, minHeight: 160)
        }
    }

    private func periodHeader(_ insights: NutritionInsightsModel) -> some View {
        let unit = insights.span == .month ? "month" : "week"
        return HStack {
            shiftButton("Previous \(unit)", icon: .chevronLeft) { await insights.shift(by: -1) }
            Text(periodTitle(insights))
                .font(.headline)
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity)
                .accessibilityAddTraits(.isHeader)
            shiftButton("Next \(unit)", icon: .chevronRight) { await insights.shift(by: 1) }
        }
    }

    private func shiftButton(
        _ label: String, icon: CubbyIcon, action: @escaping @MainActor () async -> Void
    ) -> some View {
        Button {
            Task { await action() }
        } label: {
            Image(icon)
                .foregroundStyle(CubbyTokens.interaction)
                .frame(width: CubbyTokens.hitTarget, height: CubbyTokens.hitTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }

    private func periodTitle(_ insights: NutritionInsightsModel) -> String {
        if insights.span == .month {
            return DatePresentation.format(day: insights.anchor, as: .monthLongYear) ?? insights.anchor
        }
        return [insights.dates.first, insights.dates.last].compactMap { day in
            day.flatMap { DatePresentation.format(day: $0, as: .monthDay) }
        }.joined(separator: " – ")
    }

    @ViewBuilder private func trendCard(_ insights: NutritionInsightsModel) -> some View {
        let trend = insights.trend(nutrient)
        Picker("Nutrient", selection: $nutrient) {
            ForEach(DiaryNutrient.allCases) { option in
                Label(option.label, icon: option.icon)
                    .tag(option)
            }
        }
        .pickerStyle(.menu)
        .frame(minHeight: CubbyTokens.hitTarget)
        .accessibilityIdentifier("nutrition.insights.nutrient")
        averageLine("Daily average", insights.periodAverage(for: nutrient), prominent: true)
        // A new period or nutrient starts with no day selected.
        NutrientTrendChart(trend: trend, dates: insights.dates, onSelectDay: onSelectDay)
            .id("\(insights.span)|\(insights.anchor)|\(nutrient.manualKey)")
        if insights.span == .month {
            Separator()
            Text("By week").cubbyEyebrow().accessibilityAddTraits(.isHeader)
            ForEach(insights.weekStarts, id: \.self) { start in
                if let serverTrend = insights.macroTrend(for: nutrient, weekStart: start) {
                    averageLine(
                        "Week of \(DatePresentation.format(day: start, as: .monthDay) ?? start)",
                        DisplayedMacroAverage(server: serverTrend), prominent: false)
                }
            }
        }
    }

    /// The average over days that can support one, then what was left out of it.
    private func averageLine(
        _ title: String, _ average: DisplayedMacroAverage, prominent: Bool
    ) -> some View {
        let notes = averageNotes(average)
        return VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline) {
                    Text(title)
                    Spacer(minLength: CubbyTokens.Space.sm)
                    Text(average.formattedAverage).fontWeight(.semibold).monospacedDigit()
                }
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(title)
                    Text(average.formattedAverage).fontWeight(.semibold).monospacedDigit()
                }
            }
            .font(prominent ? .headline : .subheadline)
            .foregroundStyle(CubbyTokens.foreground)
            if let adherence = average.adherenceLabel {
                Text(adherence)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(adherenceColor(average.adherenceTone))
            }
            if !notes.isEmpty {
                Text(notes)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(
            [title, average.spokenAverage, average.adherenceLabel, notes]
                .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ", "))
    }

    private func adherenceColor(_ tone: DiaryDayRecordStateTone) -> Color {
        switch tone {
        case .positive: CubbyTokens.positive
        case .warning: CubbyTokens.warningInk
        case .muted, .neutral, .unrecognized: CubbyTokens.graphiteSecondary
        }
    }

    private func averageNotes(_ average: DisplayedMacroAverage) -> String {
        func days(_ count: Int) -> String { "\(count) \(count == 1 ? "day" : "days")" }
        return [
            average.days > 0 ? "Over \(days(average.days)) with food eaten" : nil,
            average.unknownDays > 0 ? "\(days(average.unknownDays)) with no known value left out" : nil,
            average.incompleteDays > 0
                ? "\(days(average.incompleteDays)) reviewed as incomplete left out" : nil,
        ].compactMap { $0 }.joined(separator: " · ")
    }
}

/// Everything behind one person's day: totals with cost, goals, the foods that make them up, and every
/// catalog nutrient.
private struct NutritionDayDetails: View {
    let diary: NutritionDiaryModel
    let person: NutritionPersonOption

    @State private var basis: DiaryIntakeBasis = .projected

    private var nutrition: MealNutritionPerson? { diary.summary?.people.first { $0.id == person.id } }

    var body: some View {
        let progress = diary.progress(for: person)
        let counted = progress.hasPlannedItems ? basis : .actual
        let rollup = counted == .projected ? progress.projected : progress.consumed
        Text(DatePresentation.format(day: diary.day, as: .weekdayLongMonthDay) ?? diary.day)
            .font(.headline)
            .accessibilityAddTraits(.isHeader)
        if progress.hasPlannedItems {
            ChoiceStrip(
                "Count", selection: $basis, options: DiaryIntakeBasis.allCases.map { ($0, $0.title) })
        }
        if let nutrition, rollup.entryCount > 0 {
            let totals = counted == .projected ? nutrition.projectedTotals : nutrition.totals
            let entries = nutrition.foods
                .filter { counted == .projected ? $0.countsAsProjected : $0.countsAsActual }
                .map { DiaryEntrySelection(food: $0, personID: person.id) }
            SheetCard {
                NutrientGrid(
                    facts: DiaryNutrient.allCases.map { NutrientFact($0, in: rollup) } + [
                        NutrientFact(
                            id: "cost", label: "Food cost", amount: MeasuredAmount(totals.cost),
                            style: .currency)
                    ], prominent: true)
                goals(progress, shown: rollup)
            }
            SheetCard {
                CubbySectionHeader("What makes up this total", style: .editorial)
                NutrientContributionsView(entries: entries)
            }
            SheetCard {
                CubbySectionHeader("All nutrients", style: .editorial)
                NutrientCatalogRows { MeasuredAmount(totals.nutrition[$0.key]) }
            }
        } else {
            WellInset {
                Text(counted == .projected ? "Nothing eaten or planned." : "Nothing eaten yet.")
                    .font(.subheadline)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
    }

    @ViewBuilder private func goals(_ progress: NutritionDayProgress, shown: MacroRollup) -> some View {
        let goals = DiaryNutrient.allCases.compactMap { nutrient in
            nutrient.goal(in: progress.target).map { (nutrient: nutrient, goal: $0) }
        }
        if !goals.isEmpty {
            Separator()
            ForEach(goals, id: \.nutrient) { item in
                DiaryMacroBarRow(
                    nutrient: item.nutrient, shown: shown[item.nutrient], goal: item.goal,
                    estimated: shown.hasEstimates,
                    certainLower: progress.certainConsumed[item.nutrient, default: 0])
            }
        }
    }
}
