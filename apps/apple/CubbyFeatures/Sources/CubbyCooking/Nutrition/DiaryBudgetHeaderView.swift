import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Sunroom Diary-first budget hero: person/both switcher, consumed vs projected vs remaining
/// calories & macros, side-by-side Both Budgets strip, and expandable 22-nutrient micronutrients.
struct DiaryBudgetHeaderView: View {
    let model: NutritionDiaryModel
    let onEditTargets: () -> Void
    let onOpenSharedPortions: () -> Void

    @State private var showProjected = true
    @State private var showMicronutrients = false
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private var budgetLayout: AnyLayout {
        dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: CubbyTokens.Space.sm))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm))
    }

    private var scopeOptions: [(value: NutritionDiaryModel.DiaryScope, label: String)] {
        var options = model.people.map { (NutritionDiaryModel.DiaryScope.person($0.id), $0.name) }
        if model.people.count > 1 {
            options.append((.both, "Both"))
        }
        return options
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            topControlRow
            switch model.scope {
            case .person(let personID):
                if let person = model.people.first(where: { $0.id == personID }) ?? model.primaryPerson {
                    let progress = model.progress(for: person)
                    let nutritionPerson = model.summary?.people.first(where: { $0.id == person.id })
                    personalBudgetCard(progress: progress, nutritionPerson: nutritionPerson)
                    if model.people.count > 1 {
                        bothBudgetsStrip
                    }
                }
            case .both:
                bothBudgetsOverviewCard
            }
        }
    }

    @ViewBuilder private var topControlRow: some View {
        if !scopeOptions.isEmpty {
            budgetLayout {
                let selection = Binding(get: { model.scope }, set: { model.selectScope($0) })
                if dynamicTypeSize.isAccessibilitySize
                    || scopeOptions.contains(where: { $0.label.count > 10 })
                {
                    Menu {
                        Picker("Person", selection: selection) {
                            ForEach(scopeOptions, id: \.value) { option in
                                Text(option.label).tag(option.value)
                            }
                        }
                    } label: {
                        Text(scopeOptions.first(where: { $0.value == model.scope })?.label ?? "Person")
                            .multilineTextAlignment(.leading)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(minHeight: CubbyTokens.hitTarget)
                    }
                    .accessibilityHint("Select a diary")
                    .accessibilityIdentifier("nutrition.diary.scope")
                    if !dynamicTypeSize.isAccessibilitySize { Spacer(minLength: 0) }
                } else {
                    ChoiceStrip("Person", selection: selection, options: scopeOptions)
                        .accessibilityIdentifier("nutrition.diary.scope")
                }

                Button {
                    onEditTargets()
                } label: {
                    Text("Trend")
                        .font(.subheadline)
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                        .frame(minWidth: 62, minHeight: CubbyTokens.hitTarget)
                        .background(CubbyTokens.surface, in: Capsule())
                        .overlay(
                            Capsule().strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
                        )
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Trend and program")
            }
        }
    }

    private func personalBudgetCard(
        progress: NutritionDayProgress,
        nutritionPerson: MealNutritionPerson?
    ) -> some View {
        SheetCard(padding: CubbyTokens.Space.lg, spacing: CubbyTokens.Space.md) {
            heroHeader(progress: progress)
            if let target = progress.target {
                macroBars(progress: progress, target: target)
            } else {
                noTargetSummary(progress: progress)
            }
            coverageAndLegend(progress: progress)
            if let nutritionPerson {
                SheetCardDivider(inset: 0)
                NutrientContributionsDisclosure(
                    foods: nutritionPerson.foods.filter {
                        includesPlanned(progress) ? $0.countsAsProjected : $0.diaryState.countsAsConsumed
                    })
                SheetCardDivider(inset: 0)
                micronutrientsDisclosure(for: nutritionPerson, progress: progress)
            }
        }
    }

    private func includesPlanned(_ progress: NutritionDayProgress) -> Bool {
        showProjected && progress.hasPlannedItems
    }

    @ViewBuilder private func heroHeader(progress: NutritionDayProgress) -> some View {
        let activeTotals = showProjected ? progress.projected : progress.consumed
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            budgetLayout {
                Text(heroEyebrow(for: progress))
                    .cubbyEyebrow()
                if !dynamicTypeSize.isAccessibilitySize { Spacer(minLength: CubbyTokens.Space.xs) }
                if progress.hasPlannedItems {
                    Button {
                        withAnimation(.snappy(duration: 0.16)) {
                            showProjected.toggle()
                        }
                    } label: {
                        StatusPill(
                            text: showProjected ? "Incl. planned" : "Consumed only",
                            tone: showProjected ? .neutral : .positive,
                            symbol: showProjected ? .pending : .check)
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint("Toggles between projected day total and consumed so far")
                }
            }

            if let target = progress.target,
                let status = progress.goalProgress(.calories, projected: showProjected)
            {
                heroRemaining(status, estimated: activeTotals.hasEstimates)
                heroSubmetrics(progress: progress, target: target)
            } else {
                budgetLayout {
                    Text(activeTotals.label(.calories))
                        .font(.cubbyFigure)
                        .foregroundStyle(CubbyTokens.foreground)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityLabel(activeTotals.spoken(.calories))
                    if !dynamicTypeSize.isAccessibilitySize { Spacer() }
                    CubbyButton("Set up program", icon: .target, role: .quiet, action: onEditTargets)
                }
            }
        }
    }

    /// What the calorie budget leaves, as far as the day's evidence supports it. A range moves its
    /// unit to a second line before it shrinks or truncates.
    private func heroRemaining(_ status: GoalProgress, estimated: Bool) -> some View {
        let parts = status.parts(style: .calories)
        let isRough = estimated && status != .unknown && status != .pending
        let color = status.isOver ? CubbyTokens.urgency : CubbyTokens.foreground
        let captionColor = status.isOver ? CubbyTokens.urgency : CubbyTokens.graphiteSecondary
        let figure = Text("\(isRough ? "~" : "")\(parts.figure)")
            .font(.cubbyFigure)
            .foregroundStyle(color)
        let caption = Text(parts.caption).font(.subheadline).foregroundStyle(captionColor)
        return ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                figure.lineLimit(1)
                caption.lineLimit(1)
            }
            VStack(alignment: .leading, spacing: 2) {
                figure.fixedSize(horizontal: false, vertical: true)
                caption.fixedSize(horizontal: false, vertical: true)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Calories: \(isRough ? "roughly " : "")\(status.spoken(style: .calories))")
    }

    private func heroEyebrow(for progress: NutritionDayProgress) -> String {
        if progress.target != nil {
            if progress.hasPlannedItems {
                return showProjected ? "Projected remaining" : "Remaining so far"
            }
            return HouseholdDay.isFuture(model.day) ? "Planned remaining" : "Remaining today"
        }
        return HouseholdDay.isFuture(model.day) ? "Planned intake" : "Daily intake"
    }

    @ViewBuilder private func heroSubmetrics(
        progress: NutritionDayProgress,
        target: NutritionBudgetTarget
    ) -> some View {
        // Logged so far, the day as planned (logged + planned), and the budget both measure against.
        let budget = MeasuredAmount(known: target.calories)
        let items: [(label: String, value: String, spoken: String)] = [
            ("Logged", progress.consumed.label(.calories), progress.consumed.spoken(.calories)),
            progress.hasPlannedItems
                ? ("Projected", progress.projected.label(.calories), progress.projected.spoken(.calories))
                : nil,
            (
                "Budget", MeasuredText.label(budget, style: .calories),
                MeasuredText.spoken(budget, style: .calories)
            ),
        ].compactMap { $0 }

        WrappingFactsLayout(spacing: CubbyTokens.Space.md) {
            ForEach(items, id: \.label) { item in
                HStack(spacing: 4) {
                    Text(item.label)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                    Text(item.value)
                        .font(.caption.weight(.medium).monospacedDigit())
                        .foregroundStyle(CubbyTokens.foreground)
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("\(item.label): \(item.spoken)")
            }
        }
    }

    private func macroBars(progress: NutritionDayProgress, target: NutritionBudgetTarget) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            macroBar(.calories, progress: progress, fill: CubbyTokens.interaction)

            if target.protein == 0 && target.carbs == 0 && target.fat == 0 {
                noTargetSummary(progress: progress)
            } else if dynamicTypeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    macroDetailBars(progress: progress)
                }
            } else {
                LazyVGrid(
                    columns: [
                        GridItem(.flexible(), spacing: CubbyTokens.Space.md),
                        GridItem(.flexible(), spacing: CubbyTokens.Space.md),
                    ],
                    spacing: CubbyTokens.Space.sm
                ) {
                    macroDetailBars(progress: progress)
                }
            }
        }
    }

    @ViewBuilder private func macroDetailBars(progress: NutritionDayProgress) -> some View {
        macroBar(.protein, progress: progress, fill: CubbyTokens.positive)
        macroBar(.carbs, progress: progress, fill: CubbyTokens.categoryRamp[1])
        macroBar(.fat, progress: progress, fill: CubbyTokens.warning)
        macroBar(.fiber, progress: progress, fill: CubbyTokens.categoryRamp[3])
    }

    /// Nothing for a nutrient the person has no target for.
    @ViewBuilder private func macroBar(
        _ nutrient: DiaryNutrient, progress: NutritionDayProgress, fill: Color
    ) -> some View {
        if let goal = nutrient.goal(in: progress.target) {
            let active = showProjected ? progress.projected : progress.consumed
            DiaryMacroBarRow(
                nutrient: nutrient, consumed: progress.consumed[nutrient], shown: active[nutrient],
                goal: goal, estimated: active.hasEstimates, fillColor: fill)
        }
    }

    private func noTargetSummary(progress: NutritionDayProgress) -> some View {
        let totals = showProjected ? progress.projected : progress.consumed
        return budgetLayout {
            ForEach([DiaryNutrient.protein, .carbs, .fat, .fiber]) { nutrient in
                VStack(alignment: .leading, spacing: 2) {
                    Text(nutrient.label).font(.caption).foregroundStyle(CubbyTokens.graphiteSecondary)
                    Text(totals.label(nutrient))
                        .font(.subheadline.weight(.semibold).monospacedDigit())
                        .foregroundStyle(CubbyTokens.foreground)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(totals.spoken(nutrient))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private func coverageAndLegend(progress: NutritionDayProgress) -> some View {
        let active = showProjected ? progress.projected : progress.consumed
        let partial = DiaryNutrient.allCases.filter {
            active[$0].bounds != nil && active[$0].hasUnknownContribution
        }.map { $0.label.lowercased() }
        let notes: [String] = [
            partial.isEmpty
                ? nil
                : "+ is a known subtotal: some foods have no \(partial.joined(separator: ", ")). A missing value is never counted as zero.",
            DiaryNutrient.allCases.contains(where: { active[$0].hasProxy })
                ? "Coverage counts the alternatives with data. A proxy uses the only known option." : nil,
            active.hasEstimates ? "~ includes a rough estimate." : nil,
        ].compactMap { $0 }

        if !notes.isEmpty {
            Text(notes.joined(separator: " "))
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    // MARK: - Both Budgets Strip & Overview

    private var bothBudgetsStrip: some View {
        SheetCard(padding: CubbyTokens.Space.md, spacing: CubbyTokens.Space.sm) {
            HStack(alignment: .firstTextBaseline) {
                Label("Both budgets", icon: .people)
                    .font(.cubbyLabel)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                Spacer()
                Button("Adjust portions", action: onOpenSharedPortions)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(CubbyTokens.interaction)
                    .buttonStyle(.plain)
            }
            if dynamicTypeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    bothBudgetCells
                }
            } else {
                HStack(alignment: .top, spacing: CubbyTokens.Space.md) {
                    bothBudgetCells
                }
            }
        }
    }

    @ViewBuilder private var bothBudgetCells: some View {
        ForEach(model.allPeopleProgress, id: \.personID) { item in
            let isSelected = model.scope == .person(item.personID)
            Button {
                model.selectScope(.person(item.personID))
            } label: {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 4) {
                        Text(item.personName)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(CubbyTokens.foreground)
                        Spacer(minLength: 4)
                        calorieStatus(item)
                            .font(.caption.weight(.medium).monospacedDigit())
                            .multilineTextAlignment(.trailing)
                    }
                    if let target = item.target {
                        let eaten = item.projected.calories.total?.lower ?? 0
                        ProgressMeter(
                            fraction: target.calories > 0 ? eaten / target.calories : 0, variant: .block
                        )
                        .accessibilityHidden(true)
                        if let protein = item.goalProgress(.protein) {
                            Text("Protein: \(protein.label(style: .grams))")
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                    } else {
                        Text(item.projected.macroLabel)
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
                .padding(CubbyTokens.Space.sm)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous)
                        .fill(isSelected ? CubbyTokens.linkSurface : CubbyTokens.well)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous)
                        .strokeBorder(
                            isSelected ? CubbyTokens.interaction.opacity(0.45) : .clear,
                            lineWidth: CubbyTokens.hairlineWidth)
                )
            }
            .buttonStyle(.plain)
            .accessibilityLabel(spokenBudget(item))
            .accessibilityAddTraits(isSelected ? .isSelected : [])
        }
    }

    private func calorieStatus(_ item: NutritionDayProgress) -> some View {
        let status = item.goalProgress(.calories)
        return Text(status?.label(style: .calories) ?? item.projected.label(.calories))
            .foregroundStyle(status?.isOver == true ? CubbyTokens.urgency : CubbyTokens.foreground)
    }

    private func spokenBudget(_ item: NutritionDayProgress) -> String {
        guard let calories = item.goalProgress(.calories) else {
            return "\(item.personName): \(item.projected.spokenSummary())"
        }
        let protein = item.goalProgress(.protein).map { ", protein \($0.spoken(style: .grams))" } ?? ""
        return "\(item.personName): calories \(calories.spoken(style: .calories))\(protein)"
    }

    private var bothBudgetsOverviewCard: some View {
        SheetCard(padding: CubbyTokens.Space.lg, spacing: CubbyTokens.Space.md) {
            HStack(alignment: .firstTextBaseline) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Household budgets").cubbyEyebrow()
                    Text("Compare remaining calories and protein side by side")
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                Spacer()
                CubbyButton("Portions", icon: .split, role: .quiet, action: onOpenSharedPortions)
            }
            ForEach(Array(model.allPeopleProgress.enumerated()), id: \.element.personID) { index, item in
                if index > 0 { SheetCardDivider(inset: 0) }
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    HStack(alignment: .firstTextBaseline) {
                        Text(item.personName).font(.cubbyTitle)
                        Spacer()
                        calorieStatus(item)
                            .font(.subheadline.weight(.semibold).monospacedDigit())
                            .multilineTextAlignment(.trailing)
                    }
                    if let target = item.target {
                        macroBars(progress: item, target: target)
                    } else {
                        noTargetSummary(progress: item)
                    }
                }
            }
        }
    }

    // MARK: - Micronutrients & Sources Disclosure

    private func micronutrientsDisclosure(
        for person: MealNutritionPerson,
        progress: NutritionDayProgress
    ) -> some View {
        DisclosureGroup(isExpanded: $showMicronutrients) {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                sourceSummaryStrip(for: person)
                NutrientCatalogRows { MeasuredAmount(person.totals.nutrition[$0.key]) }
            }
            .padding(.top, CubbyTokens.Space.sm)
        } label: {
            HStack(spacing: CubbyTokens.Space.xs) {
                Image(.breakdown)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                Text("Micronutrients & sources")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(CubbyTokens.foreground)
                Spacer()
                Text("\(person.foods.count) \(person.foods.count == 1 ? "item" : "items")")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
    }

    private func sourceSummaryStrip(for person: MealNutritionPerson) -> some View {
        var recipes = 0
        var products = 0
        var ingredients = 0
        var manual = 0
        for food in person.foods {
            switch food {
            case .recipe: recipes += 1
            case .product: products += 1
            case .ingredient: ingredients += 1
            case .manual: manual += 1
            case .unrecognized: break
            }
        }
        let chips: [(String, CubbyIcon)] = [
            recipes > 0 ? ("\(recipes) recipe", .recipe) : nil,
            products > 0 ? ("\(products) product", .product) : nil,
            ingredients > 0 ? ("\(ingredients) ingredient", .ingredient) : nil,
            manual > 0 ? ("\(manual) quick/est.", .calories) : nil,
        ].compactMap { $0 }

        return WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
            ForEach(chips, id: \.0) { label, icon in
                StatusPill(text: label, tone: .neutral, symbol: icon)
            }
        }
    }
}

/// Solid fill for what is certainly eaten, and a muted extension for what is planned or what the
/// upper end of the range could add.
private struct DiaryMacroBarRow: View {
    let nutrient: DiaryNutrient
    let consumed: MeasuredAmount
    /// The amount the row states: consumed, or consumed plus planned.
    let shown: MeasuredAmount
    let goal: NutrientGoal
    let estimated: Bool
    let fillColor: Color

    private var status: GoalProgress { GoalProgress(intake: shown, goal: goal) }

    private func fraction(_ value: Double?) -> Double {
        guard let value, goal.target > 0 else { return 0 }
        return min(max(value / goal.target, 0), 1)
    }

    var body: some View {
        let style = nutrient.style
        let value = MeasuredText.value(shown, style: style, target: goal.target, estimated: estimated)
        let target = MeasuredText.label(MeasuredAmount(known: goal.target), style: style)
        VStack(alignment: .leading, spacing: 4) {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: 4) {
                    label
                    Spacer(minLength: 4)
                    figure("\(value) / \(target)").lineLimit(1)
                }
                VStack(alignment: .leading, spacing: 2) {
                    label
                    figure("\(value) / \(target)").fixedSize(horizontal: false, vertical: true)
                }
            }
            GeometryReader { proxy in
                let certain = fraction(consumed.total?.lower)
                let possible = fraction(shown.total?.upper)
                ZStack(alignment: .leading) {
                    Capsule().fill(CubbyTokens.hairline)
                    if possible > certain {
                        Capsule()
                            .fill(fillColor.opacity(0.32))
                            .frame(width: proxy.size.width * possible)
                    }
                    Capsule()
                        .fill(status.isOver ? CubbyTokens.urgency : fillColor)
                        .frame(width: proxy.size.width * certain)
                }
            }
            .frame(height: 6)

            Text(status.label(style: style))
                .font(.caption2.monospacedDigit())
                .foregroundStyle(status.isOver ? CubbyTokens.urgency : CubbyTokens.graphiteSecondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(nutrient.label)
        .accessibilityValue(
            "\(MeasuredText.spoken(shown, style: style, target: goal.target, estimated: estimated)) of \(MeasuredText.spoken(MeasuredAmount(known: goal.target), style: style)), \(status.spoken(style: style))"
        )
    }

    private var label: some View {
        Text(nutrient.label)
            .font(.caption.weight(.medium))
            .foregroundStyle(CubbyTokens.foregroundSecondary)
    }

    private func figure(_ text: String) -> some View {
        Text(text)
            .font(.caption.monospacedDigit())
            .foregroundStyle(status.isOver ? CubbyTokens.urgency : CubbyTokens.foreground)
    }
}
