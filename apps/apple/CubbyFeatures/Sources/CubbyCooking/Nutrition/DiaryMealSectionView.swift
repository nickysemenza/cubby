import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// Horizontal quick-capture action bar right below the Diary budget card so every logging path
/// (Search/Recent, Barcode, Quick macros, Photo, Voice, Leftovers, Repeat) is one tap away.
struct DiaryQuickCaptureBar: View {
    let hasLeftovers: Bool
    let onLogFood: () -> Void
    let onBarcode: () -> Void
    let onQuickMacros: () -> Void
    let onPhotoEstimate: () -> Void
    let onVoiceEstimate: () -> Void
    let onLeftovers: () -> Void
    let onRepeatDay: () -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: CubbyTokens.Space.sm) {
                CubbyButton("Log food", icon: .add, role: .primary, action: onLogFood)
                    .accessibilityIdentifier("nutrition.action.log")
                CubbyButton("Barcode", icon: .scanBarcode, role: .secondary, action: onBarcode)
                    .accessibilityIdentifier("nutrition.action.barcode")
                CubbyButton("Quick macros", icon: .calories, role: .secondary, action: onQuickMacros)
                    .accessibilityIdentifier("nutrition.action.quickMacros")
                CubbyButton("Photo", icon: .camera, role: .secondary, action: onPhotoEstimate)
                    .accessibilityIdentifier("nutrition.action.photo")
                CubbyButton("Voice", icon: .activity, role: .secondary, action: onVoiceEstimate)
                    .accessibilityIdentifier("nutrition.action.voice")
                CubbyButton(
                    hasLeftovers ? "Leftovers" : "Portions",
                    icon: .split, role: .secondary, action: onLeftovers
                )
                .accessibilityIdentifier("nutrition.action.leftovers")
                CubbyButton("Repeat day", icon: .copy, role: .quiet, action: onRepeatDay)
                    .accessibilityIdentifier("nutrition.action.repeatDay")
            }
            .padding(.vertical, 2)
        }
    }
}

/// Clock-ordered meal slots for the personal or household Diary (Breakfast, Lunch, Snack, Dinner,
/// plus Brunch/Dessert/Other meals when populated). Dinner sits naturally within the meal flow.
struct DiaryMealListView: View {
    let model: NutritionDiaryModel
    let configuration: DailyNutritionConfiguration
    let onLogInSlot: (DiaryMealSlot, String?) -> Void
    let onEditFood: (MealNutritionFood, String) -> Void
    let onLogAgainForOtherPerson: (MealNutritionFood, String) -> Void
    let onAdjustSharedPortions: (DiaryMealSlot, String?, String?) -> Void
    let onRepeatMeal: (NutritionMeal) -> Void
    let onDeleteFood: (MealNutritionFood) -> Void

    private var visibleSlots: [DiaryMealSlot] {
        var slots = DiaryMealSlot.primarySlots
        for extra in [DiaryMealSlot.brunch, .dessert, .unslotted] {
            let hasMeals = !model.meals(in: extra).isEmpty || !model.mealRows(in: extra).isEmpty
            if hasMeals {
                slots.append(extra)
            }
        }
        return slots.sorted { lhs, rhs in
            let lIdx = DiaryMealSlot.allCases.firstIndex(of: lhs) ?? 99
            let rIdx = DiaryMealSlot.allCases.firstIndex(of: rhs) ?? 99
            return lIdx < rIdx
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            ForEach(visibleSlots) { slot in
                DiaryMealSlotCard(
                    slot: slot,
                    model: model,
                    configuration: configuration,
                    onLog: { mealID in onLogInSlot(slot, mealID) },
                    onEditFood: onEditFood,
                    onLogAgainForOtherPerson: onLogAgainForOtherPerson,
                    onAdjustSharedPortions: { mealID, mealRecipeID in
                        onAdjustSharedPortions(slot, mealID, mealRecipeID)
                    },
                    onRepeatMeal: onRepeatMeal,
                    onDeleteFood: onDeleteFood
                )
            }
        }
    }
}

private struct DiaryMealSlotCard: View {
    let slot: DiaryMealSlot
    let model: NutritionDiaryModel
    let configuration: DailyNutritionConfiguration
    let onLog: (String?) -> Void
    let onEditFood: (MealNutritionFood, String) -> Void
    let onLogAgainForOtherPerson: (MealNutritionFood, String) -> Void
    let onAdjustSharedPortions: (String?, String?) -> Void
    let onRepeatMeal: (NutritionMeal) -> Void
    let onDeleteFood: (MealNutritionFood) -> Void

    private var slotMeals: [NutritionMeal] {
        model.meals(in: slot)
    }

    private var slotMealRows: [EntityRow] {
        model.mealRows(in: slot)
    }

    private var primaryMealID: String? {
        slotMeals.first?.id ?? slotMealRows.first?.id
    }

    private var entriesForCurrentScope: [(person: NutritionPersonOption, food: MealNutritionFood)] {
        switch model.scope {
        case .person(let personID):
            guard let person = model.people.first(where: { $0.id == personID }) ?? model.primaryPerson else {
                return []
            }
            return model.foods(in: slot, for: person.id).map { (person, $0) }
        case .both:
            return model.people.flatMap { person in
                model.foods(in: slot, for: person.id).map { (person, $0) }
            }
        }
    }

    private var plannedRecipeNamesWithoutPortions:
        [(mealID: String, recipeName: String, mealRecipeID: String)]
    {
        let assignedMealRecipeIDs: Set<String> = Set(
            entriesForCurrentScope.compactMap { entry in
                if case .recipe(let r) = entry.food { return r.mealRecipeId }
                return nil
            }
        )
        var unportioned: [(String, String, String)] = []
        for row in slotMealRows {
            for item in row.raw["recipes"]?.arrayValue ?? [] {
                guard let mealRecipeID = item["id"]?.stringValue,
                    !assignedMealRecipeIDs.contains(mealRecipeID)
                else { continue }
                let name = item["recipe"]?["name"]?.stringValue ?? "Planned recipe"
                unportioned.append((row.id, name, mealRecipeID))
            }
        }
        return unportioned
    }

    private var slotRollup: MacroRollup {
        var rollup = MacroRollup()
        for entry in entriesForCurrentScope {
            let (state, _) = NutritionStateInference.infer(
                for: entry.food, on: model.day, overrideProvider: configuration.foodStateProvider)
            if state.countsAsProjected {
                rollup.add(food: entry.food)
            }
        }
        return rollup
    }

    var body: some View {
        SheetCard(padding: 0, spacing: 0) {
            header
            if entriesForCurrentScope.isEmpty && plannedRecipeNamesWithoutPortions.isEmpty {
                emptySlotRow
            } else {
                ForEach(Array(entriesForCurrentScope.enumerated()), id: \.offset) { index, entry in
                    SheetCardDivider(inset: CubbyTokens.Space.md)
                    DiaryFoodRowView(
                        food: entry.food,
                        person: entry.person,
                        showPersonBadge: model.scope == .both,
                        day: model.day,
                        hasOtherPerson: model.people.count > 1,
                        foodStateProvider: configuration.foodStateProvider,
                        onEdit: { onEditFood(entry.food, entry.person.id) },
                        onLogForOtherPerson: { onLogAgainForOtherPerson(entry.food, entry.person.id) },
                        onAdjustRecipePortion: { mealRecipeID in
                            onAdjustSharedPortions(entry.food.meal?.id ?? primaryMealID, mealRecipeID)
                        },
                        onDelete: { onDeleteFood(entry.food) }
                    )
                }
                ForEach(plannedRecipeNamesWithoutPortions, id: \.mealRecipeID) { item in
                    SheetCardDivider(inset: CubbyTokens.Space.md)
                    unportionedRecipeRow(item)
                }
            }
        }
    }

    private var header: some View {
        HStack(alignment: .center, spacing: CubbyTokens.Space.sm) {
            Image(slot.icon)
                .font(.subheadline)
                .foregroundStyle(AppDomain.cook.color)
                .frame(width: 24, height: 24)
                .background(
                    AppDomain.cook.surface, in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip)
                )
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                    Text(slot.title)
                        .font(.cubbyTitle)
                        .foregroundStyle(CubbyTokens.foreground)
                    if let meal = slotMeals.first, let customName = meal.name, !customName.isEmpty,
                        customName.caseInsensitiveCompare(slot.title) != .orderedSame
                    {
                        Text("· \(customName)")
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                            .lineLimit(1)
                    }
                }
                if slotRollup.entryCount > 0 {
                    let prefix = slotRollup.hasEstimates ? "~" : ""
                    let suffix = (slotRollup.hasPartial || slotRollup.hasUnavailable) ? "+" : ""
                    let kcalText =
                        slotRollup.hasKnownCalories
                        ? "\(prefix)\(NutritionFormat.kcal(slotRollup.calories))\(suffix) kcal"
                        : "— kcal"
                    Text(
                        "\(kcalText) · P \(NutritionFormat.grams(slotRollup.protein))g · C \(NutritionFormat.grams(slotRollup.carbs))g · F \(NutritionFormat.grams(slotRollup.fat))g"
                    )
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .lineLimit(1)
                }
            }

            Spacer(minLength: CubbyTokens.Space.xs)

            if let meal = slotMeals.first {
                Menu {
                    Button {
                        onRepeatMeal(meal)
                    } label: {
                        Label("Repeat meal", icon: .copy)
                    }
                    Button {
                        onAdjustSharedPortions(meal.id, nil)
                    } label: {
                        Label("Shared portions & leftovers", icon: .split)
                    }
                    NavigationLink(value: Route.entityDetail(.meal, id: meal.id)) {
                        Label("Open meal record", icon: .open)
                    }
                } label: {
                    Image(.more)
                        .font(.subheadline)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .frame(minWidth: 32, minHeight: CubbyTokens.hitTarget)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("\(slot.title) actions")
            }

            Button {
                onLog(primaryMealID)
            } label: {
                Image(.add)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(CubbyTokens.interaction)
                    .frame(minWidth: 34, minHeight: CubbyTokens.hitTarget)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Add food to \(slot.title)")
        }
        .padding(.horizontal, CubbyTokens.Space.md)
        .padding(.vertical, CubbyTokens.Space.sm)
    }

    private var emptySlotRow: some View {
        Button {
            onLog(primaryMealID)
        } label: {
            HStack(spacing: CubbyTokens.Space.xs) {
                Text("Add to \(slot.title.lowercased())")
                    .font(.subheadline)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                Spacer()
                Text("Log")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(CubbyTokens.interaction)
            }
            .padding(.horizontal, CubbyTokens.Space.md)
            .frame(minHeight: CubbyTokens.rowHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func unportionedRecipeRow(
        _ item: (mealID: String, recipeName: String, mealRecipeID: String)
    ) -> some View {
        Button {
            onAdjustSharedPortions(item.mealID, item.mealRecipeID)
        } label: {
            HStack(alignment: .center, spacing: CubbyTokens.Space.sm) {
                Image(.recipe)
                    .font(.caption)
                    .foregroundStyle(AppDomain.cook.color)
                VStack(alignment: .leading, spacing: 2) {
                    Text(item.recipeName)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(CubbyTokens.foreground)
                    Text("Planned on this meal — set portions to count toward budgets")
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                Spacer()
                StatusPill(text: "Portion", tone: .warning, symbol: .split)
            }
            .padding(.horizontal, CubbyTokens.Space.md)
            .padding(.vertical, CubbyTokens.Space.sm)
            .frame(minHeight: CubbyTokens.rowHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

private struct DiaryFoodRowView: View {
    let food: MealNutritionFood
    let person: NutritionPersonOption
    let showPersonBadge: Bool
    let day: String
    let hasOtherPerson: Bool
    let foodStateProvider: ((MealNutritionFood) -> NutritionEntryState?)?
    let onEdit: () -> Void
    let onLogForOtherPerson: () -> Void
    let onAdjustRecipePortion: (String) -> Void
    let onDelete: () -> Void

    private var inferredState: (state: NutritionEntryState, isInferred: Bool) {
        NutritionStateInference.infer(for: food, on: day, overrideProvider: foodStateProvider)
    }

    private var isRecipe: Bool {
        if case .recipe = food { return true }
        return false
    }

    private var recipeMealRecipeID: String? {
        if case .recipe(let r) = food { return r.mealRecipeId }
        return nil
    }

    private var isLeftover: Bool {
        if case .recipe(let r) = food {
            return r.sourceMealId != r.meal.id
        }
        return false
    }

    var body: some View {
        let stateInfo = inferredState
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                    foodTitle
                    if showPersonBadge {
                        StatusPill(text: person.name, tone: .neutral)
                    }
                    if isLeftover {
                        StatusPill(text: "Leftovers", tone: .neutral, symbol: .history)
                    }
                    if food.isEstimate {
                        StatusPill(text: "Est.", tone: .warning)
                    }
                    if stateInfo.state != .logged {
                        StatusPill(
                            text: stateInfo.state.label,
                            tone: stateInfo.state.pillTone,
                            symbol: stateInfo.state.icon)
                    }
                }
                Spacer(minLength: CubbyTokens.Space.sm)
                Text(food.amountDescription)
                    .font(.caption.weight(.medium).monospacedDigit())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }

            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                if let totals = food.totals {
                    compactMacroLine(totals: totals)
                }
                Spacer(minLength: CubbyTokens.Space.xs)
                if let amount = food.amount, amount.unit != "g", let weight = food.weight {
                    Text(Self.weightText(weight))
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            }
        }
        .opacity(stateInfo.state == .skipped ? 0.5 : 1)
        .padding(.horizontal, CubbyTokens.Space.md)
        .padding(.vertical, CubbyTokens.Space.sm)
        .contentShape(Rectangle())
        .onTapGesture {
            if let mealRecipeID = recipeMealRecipeID {
                onAdjustRecipePortion(mealRecipeID)
            } else {
                onEdit()
            }
        }
        .contextMenu {
            if let mealRecipeID = recipeMealRecipeID {
                Button {
                    onAdjustRecipePortion(mealRecipeID)
                } label: {
                    Label("Adjust shared portions", icon: .split)
                }
            } else {
                Button(action: onEdit) {
                    Label("Edit entry", icon: .edit)
                }
                if hasOtherPerson {
                    Button(action: onLogForOtherPerson) {
                        Label("Log for other person", icon: .people)
                    }
                }
                Button(role: .destructive, action: onDelete) {
                    Label("Remove food", icon: .delete)
                }
            }
        }
    }

    @ViewBuilder private var foodTitle: some View {
        switch food {
        case .recipe(let r):
            RecordReferenceLink(ref: RecordReference(entity: .recipe, id: r.recipeId, title: food.name))
                .font(.subheadline.weight(.semibold))
        case .product(let p):
            RecordReferenceLink(
                ref: RecordReference(entity: .product, id: p.productId.rawValue, title: food.name)
            )
            .font(.subheadline.weight(.semibold))
        case .ingredient(let i):
            RecordReferenceLink(
                ref: RecordReference(entity: .ingredient, id: i.ingredientId, title: food.name)
            )
            .font(.subheadline.weight(.semibold))
        case .manual, .unrecognized:
            Text(food.name)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(CubbyTokens.foreground)
        }
    }

    private func compactMacroLine(totals: MealTotals) -> some View {
        let prefix = food.isEstimate ? "~" : ""
        let kcal = ValueFormat.compactEstimate(totals.macros.calories, unit: .kcal)
        let protein = ValueFormat.compactEstimate(totals.macros.protein, unit: .macro)
        let carbs = ValueFormat.compactEstimate(totals.macros.carbs, unit: .macro)
        let fat = ValueFormat.compactEstimate(totals.macros.fat, unit: .macro)
        return HStack(spacing: CubbyTokens.Space.sm) {
            Text(kcal == "—" ? "— kcal" : "\(prefix)\(kcal) kcal")
                .font(.caption.weight(.semibold).monospacedDigit())
                .foregroundStyle(CubbyTokens.foreground)
            Text("P \(protein == "—" ? "—" : "\(protein)g")")
                .font(.caption.monospacedDigit())
                .foregroundStyle(CubbyTokens.graphiteSecondary)
            Text("C \(carbs == "—" ? "—" : "\(carbs)g")")
                .font(.caption.monospacedDigit())
                .foregroundStyle(CubbyTokens.graphiteSecondary)
            Text("F \(fat == "—" ? "—" : "\(fat)g")")
                .font(.caption.monospacedDigit())
                .foregroundStyle(CubbyTokens.graphiteSecondary)
            if totals.macros.containsPartialEstimate {
                SummaryFloorMarker()
            }
        }
        .accessibilityElement(children: .combine)
    }

    private static func weightText(_ weight: MeasureEstimate) -> String {
        switch weight {
        case .complete(let known)
        where known.upper == nil || abs((known.upper ?? known.lower) - known.lower) < 0.5:
            return ValueFormat.dualWeight(grams: known.lower)
        default:
            return "\(ValueFormat.compactEstimate(weight, unit: .macro)) g"
        }
    }
}
