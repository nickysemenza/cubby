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
                micronutrientsDisclosure(for: nutritionPerson, progress: progress)
            }
        }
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

            if let target = progress.target {
                let remaining = target.calories - activeTotals.calories
                let unavailable = activeTotals.entryCount > 0 && !activeTotals.hasKnownCalories
                let isOver = remaining < -0.5
                let prefix = activeTotals.hasEstimates ? "~" : ""
                let suffix = activeTotals.partialCalories ? (isOver ? "+" : " or less") : ""
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                    Text(unavailable ? "—" : "\(prefix)\(NutritionFormat.kcal(abs(remaining)))\(suffix)")
                        .font(.cubbyFigure)
                        .foregroundStyle(isOver ? CubbyTokens.urgency : CubbyTokens.foreground)
                        .lineLimit(1)
                        .minimumScaleFactor(0.7)
                    Text(isOver ? "kcal over" : "kcal left")
                        .font(.subheadline)
                        .foregroundStyle(isOver ? CubbyTokens.urgency : CubbyTokens.graphiteSecondary)
                    if activeTotals.partialCalories {
                        SummaryFloorMarker(
                            reason: "Some logged foods are missing calorie data, so totals are a lower bound."
                        )
                    }
                }
                .accessibilityElement(children: .combine)

                heroSubmetrics(progress: progress, target: target)
            } else {
                let prefix = activeTotals.hasEstimates && activeTotals.hasKnownCalories ? "~" : ""
                let valueText =
                    activeTotals.hasKnownCalories
                    ? "\(prefix)\(NutritionFormat.kcal(activeTotals.calories))\(activeTotals.partialCalories ? "+" : "")"
                    : "—"
                budgetLayout {
                    HStack(alignment: .firstTextBaseline) {
                        Text(valueText)
                            .font(.cubbyFigure)
                            .foregroundStyle(CubbyTokens.foreground)
                        if activeTotals.hasKnownCalories {
                            Text("kcal")
                                .font(.subheadline)
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                        if activeTotals.partialCalories {
                            SummaryFloorMarker()
                        }
                    }
                    if !dynamicTypeSize.isAccessibilitySize { Spacer() }
                    CubbyButton("Set up program", icon: .target, role: .quiet, action: onEditTargets)
                }
            }
        }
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
        let items: [(label: String, value: String)] = [
            ("Logged", progress.consumed.calorieLabel),
            progress.hasPlannedItems
                ? ("Projected", progress.projected.calorieLabel) : nil,
            ("Budget", "\(NutritionFormat.kcal(target.calories)) kcal"),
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
                .accessibilityElement(children: .combine)
            }
        }
    }

    private func macroBars(progress: NutritionDayProgress, target: NutritionBudgetTarget) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            DiaryMacroBarRow(
                label: "Calories",
                known: (showProjected ? progress.projected : progress.consumed).hasKnownCalories,
                consumed: progress.consumed.calories,
                projected: showProjected ? progress.projected.calories : progress.consumed.calories,
                target: target.calories,
                unit: "kcal",
                isCalories: true,
                estimated: progress.hasEstimates,
                partial: (showProjected ? progress.projected : progress.consumed).partialCalories,
                fillColor: CubbyTokens.interaction)

            if target.protein == 0 && target.carbs == 0 && target.fat == 0 {
                noTargetSummary(progress: progress)
            } else if dynamicTypeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    macroDetailBars(progress: progress, target: target)
                }
            } else {
                LazyVGrid(
                    columns: [
                        GridItem(.flexible(), spacing: CubbyTokens.Space.md),
                        GridItem(.flexible(), spacing: CubbyTokens.Space.md),
                    ],
                    spacing: CubbyTokens.Space.sm
                ) {
                    macroDetailBars(progress: progress, target: target)
                }
            }
        }
    }

    @ViewBuilder private func macroDetailBars(
        progress: NutritionDayProgress,
        target: NutritionBudgetTarget
    ) -> some View {
        DiaryMacroBarRow(
            label: "Protein",
            known: (showProjected ? progress.projected : progress.consumed).hasKnownProtein,
            consumed: progress.consumed.protein,
            projected: showProjected ? progress.projected.protein : progress.consumed.protein,
            target: target.protein,
            unit: "g",
            isCalories: false,
            estimated: progress.hasEstimates,
            partial: progress.hasMissingNutrients,
            fillColor: CubbyTokens.positive)
        DiaryMacroBarRow(
            label: "Carbs",
            known: (showProjected ? progress.projected : progress.consumed).hasKnownCarbs,
            consumed: progress.consumed.carbs,
            projected: showProjected ? progress.projected.carbs : progress.consumed.carbs,
            target: target.carbs,
            unit: "g",
            isCalories: false,
            estimated: progress.hasEstimates,
            partial: progress.hasMissingNutrients,
            fillColor: CubbyTokens.categoryRamp[1])
        DiaryMacroBarRow(
            label: "Fat",
            known: (showProjected ? progress.projected : progress.consumed).hasKnownFat,
            consumed: progress.consumed.fat,
            projected: showProjected ? progress.projected.fat : progress.consumed.fat,
            target: target.fat,
            unit: "g",
            isCalories: false,
            estimated: progress.hasEstimates,
            partial: progress.hasMissingNutrients,
            fillColor: CubbyTokens.warning)
        if let fiberTarget = target.fiber, fiberTarget > 0 {
            DiaryMacroBarRow(
                label: "Fiber",
                known: (showProjected ? progress.projected : progress.consumed).hasKnownFiber,
                consumed: progress.consumed.fiber,
                projected: showProjected ? progress.projected.fiber : progress.consumed.fiber,
                target: fiberTarget,
                unit: "g",
                isCalories: false,
                estimated: progress.hasEstimates,
                partial: progress.hasMissingNutrients,
                fillColor: CubbyTokens.categoryRamp[3])
        }
    }

    private func noTargetSummary(progress: NutritionDayProgress) -> some View {
        let totals = showProjected ? progress.projected : progress.consumed
        return budgetLayout {
            macroPill(label: "Protein", value: totals.protein, known: totals.hasKnownProtein, unit: "g")
            macroPill(label: "Carbs", value: totals.carbs, known: totals.hasKnownCarbs, unit: "g")
            macroPill(label: "Fat", value: totals.fat, known: totals.hasKnownFat, unit: "g")
            macroPill(label: "Fiber", value: totals.fiber, known: totals.hasKnownFiber, unit: "g")
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func macroPill(label: String, value: Double, known: Bool, unit: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label).font(.caption).foregroundStyle(CubbyTokens.graphiteSecondary)
            Text(known ? "\(NutritionFormat.grams(value)) \(unit)" : "—")
                .font(.subheadline.weight(.semibold).monospacedDigit())
                .foregroundStyle(CubbyTokens.foreground)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private func coverageAndLegend(progress: NutritionDayProgress) -> some View {
        let notes: [String] = [
            progress.hasMissingNutrients
                ? "+ means a known subtotal; missing food nutrition is never counted as zero." : nil,
            progress.hasEstimates ? "~ includes a rough estimate." : nil,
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
                        if let remaining = item.projectedRemainingCalories {
                            Text(NutritionFormat.signedDelta(remaining, unit: "kcal", calories: true))
                                .font(.caption.weight(.medium).monospacedDigit())
                                .foregroundStyle(
                                    remaining < -0.5 ? CubbyTokens.urgency : CubbyTokens.positive)
                        } else {
                            Text(item.projected.calorieLabel)
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                    }
                    if let target = item.target {
                        let fraction = target.calories > 0 ? item.projected.calories / target.calories : 0
                        ProgressMeter(fraction: fraction, variant: .block)
                        if target.protein > 0 {
                            let proteinLeft = target.protein - item.projected.protein
                            Text(
                                item.projected.hasKnownProtein
                                    ? "Protein: \(NutritionFormat.signedDelta(proteinLeft, unit: "g"))"
                                    : "Protein —"
                            )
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
            .accessibilityElement(children: .combine)
        }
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
                        if let remaining = item.projectedRemainingCalories {
                            Text(NutritionFormat.signedDelta(remaining, unit: "kcal", calories: true))
                                .font(.subheadline.weight(.semibold).monospacedDigit())
                                .foregroundStyle(
                                    remaining < -0.5 ? CubbyTokens.urgency : CubbyTokens.foreground)
                        } else {
                            Text(item.projected.calorieLabel)
                                .font(.subheadline.weight(.semibold).monospacedDigit())
                        }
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
                ForEach(NutrientCatalogItem.Group.allCases) { group in
                    let items = NutrientCatalogItem.all.filter { $0.group == group }
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Text(group.rawValue).cubbyEyebrow()
                        ForEach(items) { item in
                            micronutrientRow(item: item, estimate: person.totals.nutrition[item.key])
                        }
                    }
                }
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

    private func micronutrientRow(item: NutrientCatalogItem, estimate: MeasureEstimate?) -> some View {
        let formatted: String
        let dvText: String?
        let isPartial: Bool
        if let estimate {
            formatted = ValueFormat.compactEstimate(estimate, unit: item.isCalories ? .kcal : .macro)
            switch estimate {
            case .complete(let v):
                isPartial = false
                dvText = item.dailyValue.map { "\(Int(((v.lower / $0) * 100).rounded()))% DV" }
            case .partial(let v):
                isPartial = true
                dvText = item.dailyValue.map { "\(Int(((v.lower / $0) * 100).rounded()))%+ DV" }
            case .unavailable, .pending, .unrecognized:
                isPartial = false
                dvText = nil
            }
        } else {
            formatted = "—"
            dvText = nil
            isPartial = false
        }

        return HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
            Text(item.label)
                .font(.caption)
                .foregroundStyle(CubbyTokens.foreground)
            if isPartial {
                SummaryFloorMarker()
            }
            Spacer(minLength: CubbyTokens.Space.sm)
            Text(formatted == "—" ? "—" : "\(formatted) \(item.unit)")
                .font(.caption.weight(.medium).monospacedDigit())
                .foregroundStyle(formatted == "—" ? CubbyTokens.graphiteSecondary : CubbyTokens.foreground)
            if let dvText {
                Text(dvText)
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .frame(minWidth: 48, alignment: .trailing)
            }
        }
        .accessibilityElement(children: .combine)
    }

}

/// Dual-segment progress bar: solid fill for consumed intake + muted extension for planned projection.
private struct DiaryMacroBarRow: View {
    let label: String
    let known: Bool
    let consumed: Double
    let projected: Double
    let target: Double
    let unit: String
    let isCalories: Bool
    let estimated: Bool
    let partial: Bool
    let fillColor: Color

    private var remaining: Double { target - projected }
    private var isOver: Bool { remaining < -0.5 }

    private var consumedFraction: Double {
        guard target > 0 else { return 0 }
        return min(max(consumed / target, 0), 1)
    }

    private var projectedFraction: Double {
        guard target > 0 else { return 0 }
        return min(max(projected / target, 0), 1)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(label)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
                Spacer(minLength: 4)
                let valText = isCalories ? NutritionFormat.kcal(projected) : NutritionFormat.grams(projected)
                let targetText = isCalories ? NutritionFormat.kcal(target) : NutritionFormat.grams(target)
                let prefix = estimated ? "~" : ""
                let suffix = partial ? "+" : ""
                Text(
                    known
                        ? "\(prefix)\(valText)\(suffix) / \(targetText) \(unit)" : "— / \(targetText) \(unit)"
                )
                .font(.caption.monospacedDigit())
                .foregroundStyle(isOver ? CubbyTokens.urgency : CubbyTokens.foreground)
                .lineLimit(1)
            }
            GeometryReader { proxy in
                let width = proxy.size.width
                ZStack(alignment: .leading) {
                    Capsule().fill(CubbyTokens.hairline)
                    if projectedFraction > consumedFraction {
                        Capsule()
                            .fill(fillColor.opacity(0.32))
                            .frame(width: width * projectedFraction)
                    }
                    Capsule()
                        .fill(isOver ? CubbyTokens.urgency : fillColor)
                        .frame(width: width * consumedFraction)
                }
            }
            .frame(height: 6)
            .accessibilityHidden(true)

            Text(
                known
                    ? NutritionFormat.signedDelta(remaining, unit: unit, calories: isCalories)
                    : "No value recorded"
            )
            .font(.caption2.monospacedDigit())
            .foregroundStyle(isOver ? CubbyTokens.urgency : CubbyTokens.graphiteSecondary)
        }
        .accessibilityElement(children: .combine)
    }
}
