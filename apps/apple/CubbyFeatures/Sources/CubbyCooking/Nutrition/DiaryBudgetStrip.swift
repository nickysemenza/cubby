import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The day at a glance: whose diary it is, what the budget leaves, and the macros so far. Everything
/// that explains those figures opens in Nutrition details.
struct DiaryBudgetStrip: View {
    let model: NutritionDiaryModel
    let onEditTargets: () -> Void
    let onOpenDetails: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var showProjected = true

    private var scopeOptions: [(value: NutritionDiaryModel.DiaryScope, label: String)] {
        var options = model.people.map { (NutritionDiaryModel.DiaryScope.person($0.id), $0.name) }
        if model.people.count > 1 {
            options.append((.both, "Both"))
        }
        return options
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            scopePicker
            SheetCard(padding: CubbyTokens.Space.md, spacing: CubbyTokens.Space.sm) {
                switch model.scope {
                case .person(let personID):
                    if let person = model.people.first(where: { $0.id == personID }) ?? model.primaryPerson {
                        personBudget(model.progress(for: person))
                    }
                case .both:
                    householdBudgets
                }
                Separator()
                detailsRow
            }
        }
    }

    @ViewBuilder private var scopePicker: some View {
        if scopeOptions.count > 1 {
            let selection = Binding(get: { model.scope }, set: { model.selectScope($0) })
            if scopeOptions.contains(where: { $0.label.count > 10 }) {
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
            } else {
                ChoiceStrip("Person", selection: selection, options: scopeOptions)
                    .accessibilityIdentifier("nutrition.diary.scope")
            }
        }
    }

    private var detailsRow: some View {
        Button(action: onOpenDetails) {
            HStack(spacing: CubbyTokens.Space.sm) {
                Image(.breakdown)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .accessibilityHidden(true)
                Text("Nutrition details")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(CubbyTokens.foreground)
                Spacer(minLength: CubbyTokens.Space.sm)
                Image(.chevronRight)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .accessibilityHidden(true)
            }
            .frame(minHeight: CubbyTokens.hitTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityHint("Shows all nutrients, sources, weekly and monthly trends, and diary completeness")
        .accessibilityIdentifier("nutrition.diary.details")
    }

    // MARK: - One person

    @ViewBuilder private func personBudget(_ progress: NutritionDayProgress) -> some View {
        let shown = showProjected ? progress.projected : progress.consumed
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                NutritionMetricIcon(icon: DiaryNutrient.calories.icon)
                Text(eyebrow(progress)).cubbyEyebrow()
            }
            Spacer(minLength: CubbyTokens.Space.xs)
            if progress.hasPlannedItems { plannedToggle }
        }
        if let status = progress.goalProgress(.calories, projected: showProjected) {
            remaining(status, estimated: shown.hasEstimates)
            if let goal = DiaryNutrient.calories.goal(in: progress.target) {
                NutrientProgressBar(
                    shown: shown.calories, goal: goal,
                    fill: DiaryNutrient.calories.fill,
                    certainLower: progress.certainConsumed[.calories, default: 0])
            }
        } else {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                Text(shown.label(.calories))
                    .font(.cubbyFigure)
                    .foregroundStyle(CubbyTokens.foreground)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityLabel(shown.spoken(.calories))
                Spacer()
                CubbyButton("Set up program", icon: .coaching, role: .quiet, action: onEditTargets)
            }
        }
        dayFacts(progress)
        DiaryMacroTiles(progress: progress, showProjected: showProjected)
        if let note = coverageNote(shown) {
            Text(note)
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var plannedToggle: some View {
        Button {
            if reduceMotion {
                showProjected.toggle()
            } else {
                withAnimation(.snappy(duration: 0.16)) { showProjected.toggle() }
            }
        } label: {
            StatusPill(
                text: showProjected ? "Incl. planned" : "Eaten only",
                tone: showProjected ? .neutral : .positive,
                symbol: showProjected ? .pending : .check
            )
            .frame(minHeight: CubbyTokens.hitTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityHint("Switches between the day with its plans and what was eaten so far")
    }

    private func eyebrow(_ progress: NutritionDayProgress) -> String {
        let isFuture = HouseholdDay.isFuture(model.day)
        guard progress.target != nil else { return isFuture ? "Planned intake" : "Daily intake" }
        if progress.hasPlannedItems { return showProjected ? "Projected remaining" : "Remaining so far" }
        if isFuture { return "Planned remaining" }
        return model.day == HouseholdDay.string(for: .now) ? "Remaining today" : "Remaining"
    }

    /// What the calorie budget leaves, as far as the day's evidence supports it. A range moves its
    /// unit to a second line before it shrinks or truncates.
    private func remaining(_ status: GoalProgress, estimated: Bool) -> some View {
        let parts = status.parts(style: .calories)
        let isRough = estimated && status != .unknown && status != .pending
        let figure = Text("\(isRough ? "~" : "")\(parts.figure)")
            .font(.cubbyFigure)
            .foregroundStyle(status.isOver ? CubbyTokens.urgency : CubbyTokens.foreground)
        let caption = Text(parts.caption)
            .font(.subheadline)
            .foregroundStyle(status.isOver ? CubbyTokens.urgency : CubbyTokens.graphiteSecondary)
        return ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                figure.lineLimit(1)
                caption.lineLimit(1)
            }
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                figure.fixedSize(horizontal: false, vertical: true)
                caption.fixedSize(horizontal: false, vertical: true)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Calories: \(isRough ? "roughly " : "")\(status.spoken(style: .calories))")
    }

    /// Eaten so far, the day as planned, the budget both measure against, and what the food cost.
    private func dayFacts(_ progress: NutritionDayProgress) -> some View {
        let budget = progress.target.map { MeasuredAmount(known: $0.calories) }
        let share = DiaryShare(
            foods: foods(progress.personID).filter { showProjected || $0.countsAsActual })
        let items: [(label: String, value: String, spoken: String)] = [
            ("Eaten", progress.consumed.label(.calories), progress.consumed.spoken(.calories)),
            progress.hasPlannedItems
                ? ("Projected", progress.projected.label(.calories), progress.projected.spoken(.calories))
                : nil,
            budget.map {
                (
                    "Budget", MeasuredText.label($0, style: .calories),
                    MeasuredText.spoken($0, style: .calories)
                )
            },
            share.costLabel.map {
                ("Food cost", $0, MeasuredText.spoken(share.cost, style: .currency))
            },
        ].compactMap { $0 }
        return WrappingFactsLayout(spacing: CubbyTokens.Space.md) {
            ForEach(items, id: \.label) { item in
                HStack(spacing: CubbyTokens.Space.xs) {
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

    private func foods(_ personID: String) -> [MealNutritionFood] {
        model.summary?.people.first { $0.id == personID }?.foods ?? []
    }

    private func coverageNote(_ rollup: MacroRollup) -> String? {
        let missing = DiaryNutrient.allCases.filter { rollup[$0].isPartial }.map { $0.label.lowercased() }
        let notes = [
            missing.isEmpty
                ? nil : "Some foods lack full \(missing.formatted(.list(type: .and))) data.",
            rollup.hasEstimates ? "~ includes a rough estimate." : nil,
        ].compactMap { $0 }
        return notes.isEmpty ? nil : notes.joined(separator: " ")
    }

    // MARK: - Household

    private var householdBudgets: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            ForEach(model.allPeopleProgress, id: \.personID) { item in
                Button {
                    model.selectScope(.person(item.personID))
                } label: {
                    householdRow(item)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(spokenBudget(item))
                .accessibilityHint("Shows only this diary")
            }
        }
    }

    private func householdRow(_ item: NutritionDayProgress) -> some View {
        let status = item.goalProgress(.calories)
        let share = DiaryShare(foods: foods(item.personID))
        return VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                Text(item.personName)
                    .font(.cubbyTitle)
                    .foregroundStyle(CubbyTokens.foreground)
                Spacer(minLength: CubbyTokens.Space.sm)
                Text(status?.label(style: .calories) ?? item.projected.label(.calories))
                    .font(.subheadline.weight(.semibold).monospacedDigit())
                    .foregroundStyle(status?.isOver == true ? CubbyTokens.urgency : CubbyTokens.foreground)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let goal = DiaryNutrient.calories.goal(in: item.target) {
                NutrientProgressBar(
                    shown: item.projected.calories, goal: goal,
                    fill: DiaryNutrient.calories.fill,
                    certainLower: item.certainConsumed[.calories, default: 0])
            }
            WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                Text(
                    item.goalProgress(.protein).map { "Protein \($0.label(style: .grams))" }
                        ?? item.projected.macroLabel)
                if let cost = share.costLabel { Text(cost) }
            }
            .font(.caption.monospacedDigit())
            .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }

    private func spokenBudget(_ item: NutritionDayProgress) -> String {
        let share = DiaryShare(foods: foods(item.personID))
        let cost =
            share.costLabel != nil
            ? ", food cost \(MeasuredText.spoken(share.cost, style: .currency))" : ""
        guard let calories = item.goalProgress(.calories) else {
            return "\(item.personName): \(item.projected.spokenSummary())\(cost)"
        }
        let protein = item.goalProgress(.protein).map { ", protein \($0.spoken(style: .grams))" } ?? ""
        return "\(item.personName): calories \(calories.spoken(style: .calories))\(protein)\(cost)"
    }
}

extension DiaryNutrient {
    /// One colour per nutrient on every bar.
    var fill: Color {
        switch self {
        case .calories: CubbyTokens.interaction
        case .protein: CubbyTokens.categoryRamp[0]
        case .carbs: CubbyTokens.categoryRamp[1]
        case .fat: CubbyTokens.categoryRamp[2]
        case .fiber: CubbyTokens.categoryRamp[3]
        }
    }
}

struct NutritionMetricIcon: View {
    let icon: CubbyIcon

    var body: some View {
        Image(icon)
            .font(.caption2)
            .foregroundStyle(CubbyTokens.graphiteSecondary)
            .accessibilityHidden(true)
    }
}

/// Protein, carbs, fat and fiber in one line where it fits, then two by two, then as full rows.
private struct DiaryMacroTiles: View {
    let progress: NutritionDayProgress
    let showProjected: Bool

    private static let nutrients: [DiaryNutrient] = [.protein, .carbs, .fat, .fiber]

    private var shown: MacroRollup { showProjected ? progress.projected : progress.consumed }

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .top, spacing: CubbyTokens.Space.md) {
                ForEach(Self.nutrients) { tile($0) }
            }
            Grid(
                alignment: .topLeading, horizontalSpacing: CubbyTokens.Space.md,
                verticalSpacing: CubbyTokens.Space.sm
            ) {
                GridRow { ForEach(Self.nutrients.prefix(2)) { tile($0) } }
                GridRow { ForEach(Self.nutrients.suffix(2)) { tile($0) } }
            }
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                ForEach(Self.nutrients) { tile($0) }
            }
        }
    }

    private func tile(_ nutrient: DiaryNutrient) -> some View {
        let goal = nutrient.goal(in: progress.target)
        let target = goal.map { MeasuredAmount(known: $0.target) }
        return VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                NutritionMetricIcon(icon: nutrient.icon)
                Text(nutrient.label)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            Text(shown.label(nutrient))
                .font(.subheadline.weight(.semibold).monospacedDigit())
                .foregroundStyle(CubbyTokens.foreground)
                .fixedSize(horizontal: true, vertical: true)
            if let goal, let target {
                NutrientProgressBar(
                    shown: shown[nutrient], goal: goal,
                    fill: nutrient.fill,
                    certainLower: progress.certainConsumed[nutrient, default: 0])
                Text("of \(MeasuredText.label(target, style: nutrient.style))")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(
            [
                shown.spoken(nutrient),
                target.map { "of \(MeasuredText.spoken($0, style: nutrient.style))" },
            ].compactMap { $0 }.joined(separator: " "))
    }
}

nonisolated struct NutrientProgressPresentation {
    let solid: Double
    let faded: Double
    let over: Bool

    init(certain: Double, possible: Double, goal: NutrientGoal) {
        let target = goal.target
        func fraction(_ value: Double) -> Double {
            target > 0 ? min(max(value / target, 0), 1) : 0
        }
        solid = fraction(certain)
        faded = fraction(max(certain, possible))
        over = target > 0 && GoalProgress(intake: MeasuredAmount(known: certain), goal: goal).isOver
    }
}

/// Solid fill for what is certainly eaten, and a muted extension for what is planned or what the
/// upper end of the range could add.
struct NutrientProgressBar: View {
    let shown: MeasuredAmount
    let goal: NutrientGoal
    let fill: Color
    let certainLower: Double

    var body: some View {
        let progress = NutrientProgressPresentation(
            certain: certainLower,
            possible: shown.total?.upper ?? 0, goal: goal)
        Capsule()
            .fill(CubbyTokens.hairline)
            .overlay {
                GeometryReader { proxy in
                    if progress.faded > progress.solid {
                        Capsule()
                            .fill(fill.opacity(0.32))
                            .frame(width: proxy.size.width * progress.faded)
                    }
                    Capsule()
                        .fill(progress.over ? CubbyTokens.urgency : fill)
                        .frame(width: proxy.size.width * progress.solid)
                }
            }
            .frame(height: 6)
            .accessibilityHidden(true)
    }
}

package struct DiaryBudgetEvidenceSpecimen: View {
    package init() {}

    package var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text("Eaten 60–80 kcal · With planned 95 kcal")
                NutrientProgressBar(
                    shown: MeasuredAmount(known: 95), goal: .budget(100), fill: DiaryNutrient.calories.fill,
                    certainLower: 60)
            }
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text("Eaten 110–125 kcal · Budget 100 kcal")
                let eaten = MeasuredAmount(MeasuredBounds(lower: 110, upper: 125))
                NutrientProgressBar(
                    shown: eaten, goal: .budget(100), fill: DiaryNutrient.calories.fill, certainLower: 110)
            }
        }
        .font(.cubbyData)
    }
}

/// One nutrient against its goal: the amount, the bar, and what is left.
struct DiaryMacroBarRow: View {
    let nutrient: DiaryNutrient
    /// The amount the row states: consumed, or consumed plus planned.
    let shown: MeasuredAmount
    let goal: NutrientGoal
    let estimated: Bool
    let certainLower: Double

    private var status: GoalProgress { GoalProgress(intake: shown, goal: goal) }

    var body: some View {
        let style = nutrient.style
        let value = MeasuredText.value(shown, style: style, target: goal.target, estimated: estimated)
        let target = MeasuredText.label(MeasuredAmount(known: goal.target), style: style)
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                    label
                    Spacer(minLength: 4)
                    figure("\(value) / \(target)").lineLimit(1)
                }
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    label
                    figure("\(value) / \(target)").fixedSize(horizontal: false, vertical: true)
                }
            }
            NutrientProgressBar(shown: shown, goal: goal, fill: nutrient.fill, certainLower: certainLower)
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
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
            NutritionMetricIcon(icon: nutrient.icon)
            Text(nutrient.label)
                .font(.caption.weight(.medium))
                .foregroundStyle(CubbyTokens.foregroundSecondary)
        }
    }

    private func figure(_ text: String) -> some View {
        Text(text)
            .font(.caption.monospacedDigit())
            .foregroundStyle(status.isOver ? CubbyTokens.urgency : CubbyTokens.foreground)
    }
}
