import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Shared recipe portions & Leftovers sheet with live Both Budgets comparison.
/// Uses `meal.savePreparation` (and `meal.addRecipe` if attaching a fresh recipe) to assign
/// portions for one or both household members against their remaining calories and protein.
struct SharedPortionAndLeftoversSheet: View {
    let model: NutritionDiaryModel
    let initialSlot: DiaryMealSlot
    let initialMealID: String?
    let preselectedMealRecipeID: String?

    @Environment(\.dismiss) private var dismiss

    @State private var targetSlot: DiaryMealSlot
    @State private var selectedPrepID: String?
    @State private var portionUnit = "g"
    @State private var portionTexts: [String: String] = [:]
    @State private var yieldGramsText = ""
    @State private var sharedGramsText = "0"
    @State private var markBatchClosed = false
    @State private var weighedRemainingText = ""
    @State private var confirmed = false
    @State private var isSaving = false
    @State private var errorMessage: String?

    init(
        model: NutritionDiaryModel,
        initialSlot: DiaryMealSlot,
        initialMealID: String? = nil,
        preselectedMealRecipeID: String? = nil
    ) {
        self.model = model
        self.initialSlot = initialSlot
        self.initialMealID = initialMealID
        self.preselectedMealRecipeID = preselectedMealRecipeID
        let initialPrep = preselectedMealRecipeID ?? model.openPreparations.first?.id
        _targetSlot = State(initialValue: initialSlot)  // state-init-ok
        _selectedPrepID = State(initialValue: initialPrep)  // state-init-ok
    }

    private var selectedPrep: RecipePreparationCandidate? {
        guard let id = selectedPrepID else { return model.openPreparations.first }
        return model.openPreparations.first(where: { $0.id == id })
    }

    @State private var details: GetMealPreparationsOutPreparationsItem?

    private var targetMealID: String? {
        if targetSlot == initialSlot, let initialMealID { return initialMealID }
        return model.mealRows(in: targetSlot).first?.id ?? model.meals(in: targetSlot).first?.id
    }

    private var otherGrams: Double? {
        guard let details, details.mealRecipeId == selectedPrep?.id else { return nil }
        var grams = 0.0
        for portion in details.portions where portion.intakeState != .skipped {
            if portion.targetMeal.id == targetMealID
                && model.people.contains(where: { $0.id == portion.eater.id })
            {
                continue
            }
            guard let weight = portion.grams else { return nil }
            grams += weight
        }
        return grams
    }

    private var effectiveYieldGrams: Double? {
        if let entered = Double(yieldGramsText.trimmingCharacters(in: .whitespaces)), entered > 0 {
            return entered
        }
        return selectedPrep?.effectiveYieldGrams
    }

    private var sharedGramsValue: Double {
        max(0, Double(sharedGramsText.trimmingCharacters(in: .whitespaces)) ?? 0)
    }

    private var totalAssignedGramsHere: Double {
        guard portionUnit == "g" else { return 0 }
        return model.people.reduce(0) { sum, person in
            sum + max(0, Double(portionTexts[person.id] ?? "") ?? 0)
        }
    }

    private var liveBudgetImpacts: [BudgetImpactPreview] {
        guard let prep = selectedPrep else { return [] }
        var deltas: [String: (calories: Double, protein: Double, carbs: Double, fat: Double)] = [:]
        for person in model.people {
            guard let raw = Double(portionTexts[person.id]?.trimmingCharacters(in: .whitespaces) ?? ""),
                raw > 0,
                let macros = prep.macros(
                    for: raw, unit: portionUnit, overrideYieldGrams: effectiveYieldGrams)
            else { continue }
            // Subtract any existing portion of this same mealRecipeId on today's meal so the
            // preview reflects the net change rather than double-counting an edited portion.
            let existingFood = model.summary?.people
                .first(where: { $0.id == person.id })?
                .foods.first(where: { food in
                    if case .recipe(let r) = food {
                        return r.mealRecipeId == prep.mealRecipeID
                            && r.meal.id == targetMealID && food.countsAsProjected
                    }
                    return false
                })
            let oldKcal = existingFood?.totals?.macros.calories.knownLower ?? 0
            let oldProtein = existingFood?.totals?.macros.protein.knownLower ?? 0
            let oldCarbs = existingFood?.totals?.macros.carbs.knownLower ?? 0
            let oldFat = existingFood?.totals?.macros.fat.knownLower ?? 0
            deltas[person.id] = (
                calories: macros.calories - oldKcal,
                protein: macros.protein - oldProtein,
                carbs: macros.carbs - oldCarbs,
                fat: macros.fat - oldFat
            )
        }
        return model.budgetImpacts(deltasByPerson: deltas)
    }

    var body: some View {
        NavigationStack {
            Form {
                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .font(.callout)
                            .foregroundStyle(CubbyTokens.destructive)
                    }
                }

                if model.openPreparations.isEmpty {
                    Section {
                        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                            Text("No active cooked recipes from the last 7 days.")
                                .font(.subheadline.weight(.medium))
                            Text(
                                "Search for a recipe in Log food to add it to a meal, then adjust shared portions and leftovers against both budgets here."
                            )
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                        .padding(.vertical, CubbyTokens.Space.xs)
                    }
                } else {
                    preparationPickerSection
                    if let prep = selectedPrep {
                        if let details, details.mealRecipeId == prep.id {
                            provenanceSection(details)
                            if let warnings = details.warnings, !warnings.isEmpty {
                                Section("Nutrition") {
                                    ForEach(warnings, id: \.self) {
                                        NutritionWarningLine(message: $0.message)
                                    }
                                }
                            }
                            Section {
                                FoodEditImpactDisclosure(subject: .recipe(.init(recipeId: prep.recipeID)))
                            }
                        }
                        batchDetailsSection(prep: prep)
                        portionsEditorSection(prep: prep)
                        if !liveBudgetImpacts.isEmpty {
                            Section {
                                BothBudgetsImpactCard(impacts: liveBudgetImpacts)
                            }
                        }
                    }
                }
            }
            .navigationTitle("Shared portions & leftovers")
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save portions") {
                        Task { await savePortions() }
                    }
                    .disabled(selectedPrep == nil || details?.mealRecipeId != selectedPrep?.id || isSaving)
                }
            }
            .task(id: selectedPrep?.id) {
                details = nil
                guard let prep = selectedPrep else { return }
                seedFieldsFromSelectedPrep()
                do {
                    let result = try await model.preparation(prep)
                    guard !Task.isCancelled, selectedPrep?.id == prep.id else { return }
                    details = result
                    if result == nil { errorMessage = "This batch is no longer available." }
                } catch { if !Task.isCancelled { errorMessage = error.userMessage } }
            }
            .onChange(of: targetSlot) { _, _ in seedFieldsFromSelectedPrep() }
            .onChange(of: selectedPrepID) { _, _ in
                seedFieldsFromSelectedPrep()
            }
        }
    }

    private var preparationPickerSection: some View {
        Section("Recipe batch") {
            Picker("Serve at", selection: $targetSlot) {
                ForEach(DiaryMealSlot.allCases.filter { $0 != .unslotted }) { slot in
                    Label(slot.title, icon: slot.icon).tag(slot)
                }
            }
            ForEach(model.openPreparations) { prep in
                let isSelected = prep.id == (selectedPrep?.id)
                let isLeftover = prep.sourceMealDate != model.day
                Button {
                    selectedPrepID = prep.id
                } label: {
                    HStack(alignment: .center, spacing: CubbyTokens.Space.sm) {
                        Image(.recipe)
                            .foregroundStyle(
                                isSelected ? CubbyTokens.interaction : CubbyTokens.graphiteSecondary)
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: CubbyTokens.Space.xs) {
                                Text(prep.recipeName)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(CubbyTokens.foreground)
                                if isLeftover {
                                    StatusPill(text: "Leftovers", tone: .neutral, symbol: .history)
                                }
                            }
                            Text(prepSubtitle(prep))
                                .font(.caption)
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                        Spacer()
                        if isSelected {
                            Image(.check).foregroundStyle(CubbyTokens.positive)
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
    }

    private func prepSubtitle(_ prep: RecipePreparationCandidate) -> String {
        var parts: [String] = []
        if let dateText = DatePresentation.format(day: prep.sourceMealDate, as: .weekdayMonthDay) {
            parts.append(prep.sourceMealDate == model.day ? "Today" : dateText)
        }
        parts.append("\(ValueFormat.number(prep.scale))×")
        if let yield = prep.effectiveYieldGrams {
            parts.append("\(NutritionFormat.kcal(yield)) g yield")
        }
        if let kcal = prep.batchCalories {
            parts.append("\(NutritionFormat.kcal(kcal))\(prep.caloriesIsPartial ? "+" : "") kcal batch")
        }
        return parts.joined(separator: " · ")
    }

    // MARK: - Provenance & actual remaining

    private var physicalRemainingGrams: Double? {
        details?.sourceSummary?.physicalRemainingGrams.valueIfPresent ?? nil
    }

    /// Cooked yield implied by a weighed remainder: what has left the pot plus what is still in it.
    private var correctedYieldGrams: Int? {
        guard let weighed = Double(weighedRemainingText.trimmingCharacters(in: .whitespaces)), weighed >= 0,
            let yield = effectiveYieldGrams, let remaining = physicalRemainingGrams
        else { return nil }
        let taken = max(0, yield - remaining)
        return Int((taken + weighed).rounded())
    }

    private func provenanceSection(_ details: GetMealPreparationsOutPreparationsItem) -> some View {
        Section {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                Image(.history)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(cookedLine(details))
                        .font(.subheadline.weight(.medium))
                    if let note = details.cookNote.valueIfPresent ?? nil, !note.isEmpty {
                        Text(note)
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
            }
            .accessibilityElement(children: .combine)

            if let summary = details.sourceSummary {
                remainingFigures(summary)
            }

            ForEach(Array(details.portions.enumerated()), id: \.offset) { _, portion in
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(portion.eater.name)
                            .font(.subheadline)
                        Text(portionWhere(portion))
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                    Spacer(minLength: CubbyTokens.Space.sm)
                    VStack(alignment: .trailing, spacing: 2) {
                        Text(ValueFormat.amount(unit: portion.amount.unit, value: portion.amount.value))
                            .font(.subheadline.monospacedDigit())
                        Text(portion.intakeState.label)
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
                .accessibilityElement(children: .combine)
            }

            if physicalRemainingGrams != nil, effectiveYieldGrams != nil {
                LabeledContent("Weighed what's left (g)") {
                    TextField("Optional", text: $weighedRemainingText)
                        .multilineTextAlignment(.trailing)
                        #if os(iOS)
                            .keyboardType(.numberPad)
                        #endif
                        .frame(maxWidth: 110)
                }
                if let corrected = correctedYieldGrams {
                    Text(
                        "Saves a cooked yield of \(NutritionFormat.kcal(Double(corrected))) g so every portion's share stays true."
                    )
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            }
        } header: {
            Text("Where this batch came from")
        }
    }

    private func cookedLine(_ details: GetMealPreparationsOutPreparationsItem) -> String {
        let date =
            DatePresentation.format(day: details.sourceMeal.date.rawValue, as: .weekdayMonthDay)
            ?? details.sourceMeal.date.rawValue
        if let name = details.sourceMeal.name, !name.isEmpty {
            return "Cooked \(date) · \(name)"
        }
        return "Cooked \(date)"
    }

    private func portionWhere(_ portion: GetMealPreparationsOutPreparationsItemPortionsItem) -> String {
        let date =
            DatePresentation.format(day: portion.targetMeal.date.rawValue, as: .weekdayMonthDay)
            ?? portion.targetMeal.date.rawValue
        let meal = portion.targetMeal.name.flatMap { $0.isEmpty ? nil : $0 }
        return [date, meal].compactMap { $0 }.joined(separator: " · ")
    }

    private func remainingFigures(_ summary: GetMealPreparationsOutPreparationsItemSourceSummary) -> some View
    {
        let consumed = summary.consumedGrams.valueIfPresent ?? nil
        let remaining = summary.physicalRemainingGrams.valueIfPresent ?? nil
        let items: [(String, String)] = [
            consumed.map { ("Eaten", "\(NutritionFormat.kcal($0)) g") },
            summary.sharedGrams > 0
                ? ("Shared", "\(NutritionFormat.kcal(Double(summary.sharedGrams))) g") : nil,
            remaining.map { ("Left", "\(NutritionFormat.kcal(max(0, $0))) g") },
            summary.unassignedGrams.map { ("Unassigned", "\(NutritionFormat.kcal(max(0, $0))) g") },
        ].compactMap { $0 }
        return WrappingFactsLayout(spacing: CubbyTokens.Space.md) {
            ForEach(items, id: \.0) { label, value in
                VStack(alignment: .leading, spacing: 2) {
                    Text(label)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                    Text(value)
                        .font(.subheadline.weight(.semibold).monospacedDigit())
                        .foregroundStyle(CubbyTokens.foreground)
                }
                .accessibilityElement(children: .combine)
            }
        }
    }

    private func batchDetailsSection(prep: RecipePreparationCandidate) -> some View {
        Section("Cooked yield & batch balance") {
            LabeledContent("Cooked yield (g)") {
                TextField("e.g. 1200", text: $yieldGramsText)
                    .multilineTextAlignment(.trailing)
                    #if os(iOS)
                        .keyboardType(.numberPad)
                    #endif
                    .frame(maxWidth: 110)
            }
            LabeledContent("Shared / guests (g)") {
                TextField("0", text: $sharedGramsText)
                    .multilineTextAlignment(.trailing)
                    #if os(iOS)
                        .keyboardType(.numberPad)
                    #endif
                    .frame(maxWidth: 110)
            }
            if let yield = effectiveYieldGrams, yield > 0, portionUnit == "g", let otherGrams {
                let used = totalAssignedGramsHere + sharedGramsValue + otherGrams
                let left = yield - used
                VStack(alignment: .leading, spacing: 4) {
                    ProgressMeter(fraction: min(max(used / yield, 0), 1), variant: .block)
                    Text(
                        left >= 0
                            ? "\(NutritionFormat.kcal(left)) g left for future leftovers"
                            : "\(NutritionFormat.kcal(abs(left))) g above recorded yield"
                    )
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(left >= 0 ? CubbyTokens.graphiteSecondary : CubbyTokens.warningInk)
                }
            }
            Toggle("Mark batch finished (hide from leftovers)", isOn: $markBatchClosed)
        }
    }

    private func portionsEditorSection(prep: RecipePreparationCandidate) -> some View {
        Section("Diners' portions") {
            ChoiceStrip(
                "Portion unit",
                selection: $portionUnit,
                options: [("g", "Grams (g)"), ("serving", "Servings"), ("oz", "Ounces (oz)")]
            )

            if model.people.count >= 2 {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: CubbyTokens.Space.xs) {
                        CubbyButton("50 / 50 split", role: .quiet) {
                            applySplit(firstShare: 0.5, prep: prep)
                        }
                        CubbyButton("60 / 40 split", role: .quiet) {
                            applySplit(firstShare: 0.6, prep: prep)
                        }
                        CubbyButton("Fit both budgets", icon: .target, role: .quiet) {
                            applyBudgetFittedSplit(prep: prep)
                        }
                    }
                }
            }

            ForEach(model.people) { person in
                let binding = Binding<String>(
                    get: { portionTexts[person.id] ?? "" },
                    set: { portionTexts[person.id] = $0 }
                )
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: CubbyTokens.Space.sm) {
                        Text(person.name)
                            .font(.subheadline.weight(.semibold))
                        Spacer()
                        TextField("0", text: binding)
                            .multilineTextAlignment(.trailing)
                            #if os(iOS)
                                .keyboardType(.decimalPad)
                            #endif
                            .frame(width: 84)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(
                                CubbyTokens.well,
                                in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.well))
                        Text(portionUnit)
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                            .frame(width: 48, alignment: .leading)
                    }
                    if let val = Double(binding.wrappedValue.trimmingCharacters(in: .whitespaces)),
                        val > 0,
                        let macros = prep.macros(
                            for: val, unit: portionUnit, overrideYieldGrams: effectiveYieldGrams)
                    {
                        Text(
                            "\(NutritionFormat.kcal(macros.calories)) kcal · P \(NutritionFormat.grams(macros.protein))g · C \(NutritionFormat.grams(macros.carbs))g · F \(NutritionFormat.grams(macros.fat))g"
                        )
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                    } else if let val = Double(binding.wrappedValue), val > 0 {
                        NutritionWarningLine(
                            message:
                                "Calories are unavailable for this portion. You can still save the amount.")
                    }
                }
                .padding(.vertical, 2)
            }

            Toggle("Mark all portions eaten", isOn: $confirmed)
        }
    }

    private func seedFieldsFromSelectedPrep() {
        guard let prep = selectedPrep else { return }
        if let yield = prep.actualYieldGrams {
            yieldGramsText = "\(yield)"
        } else {
            yieldGramsText = ""
        }
        sharedGramsText = "\(prep.sharedGrams)"
        markBatchClosed = prep.isClosed
        weighedRemainingText = ""

        // Pre-populate any portions already served on today's diary for this preparation.
        var nextTexts: [String: String] = [:]
        var detectedUnit: String?
        for person in model.people {
            if let existing = model.summary?.people
                .first(where: { $0.id == person.id })?
                .foods.first(where: { food in
                    if case .recipe(let r) = food {
                        return r.mealRecipeId == prep.mealRecipeID && r.meal.id == targetMealID
                    }
                    return false
                }),
                let amount = existing.amount
            {
                nextTexts[person.id] = ValueFormat.number(amount.value)
                detectedUnit = detectedUnit ?? amount.unit
            } else {
                nextTexts[person.id] = ""
            }
        }
        portionTexts = nextTexts
        if let detectedUnit, ["g", "serving", "oz"].contains(detectedUnit) {
            portionUnit = detectedUnit
        } else if prep.effectiveYieldGrams != nil {
            portionUnit = "g"
        } else {
            portionUnit = "serving"
        }
    }

    private func applySplit(firstShare: Double, prep: RecipePreparationCandidate) {
        guard model.people.count >= 2 else { return }
        guard let otherGrams else { errorMessage = "Check the weight of earlier portions first."; return }
        let totalAvailable: Double
        if portionUnit == "g", let yield = effectiveYieldGrams {
            totalAvailable = max(0, yield - sharedGramsValue - otherGrams)
        } else if portionUnit == "oz", let yield = effectiveYieldGrams {
            totalAvailable = max(0, yield - sharedGramsValue - otherGrams) / 28.349523125
        } else {
            guard let servings = prep.recipeServings, let yield = effectiveYieldGrams, yield > 0 else {
                errorMessage = "Enter a batch weight and servings before splitting."
                return
            }
            totalAvailable = servings * prep.scale * max(0, yield - sharedGramsValue - otherGrams) / yield
        }
        let firstVal = (totalAvailable * firstShare * 10).rounded() / 10
        let secondVal = (totalAvailable * (1 - firstShare) * 10).rounded() / 10
        portionTexts[model.people[0].id] = ValueFormat.number(firstVal)
        portionTexts[model.people[1].id] = ValueFormat.number(secondVal)
    }

    /// Proportions a shared recipe across two diners to fit each person's remaining daily calories.
    private func applyBudgetFittedSplit(prep: RecipePreparationCandidate) {
        guard model.people.count >= 2 else { return }
        let p0 = model.progress(for: model.people[0])
        let p1 = model.progress(for: model.people[1])
        guard let first = p0.projectedRemainingCalories, let second = p1.projectedRemainingCalories,
            let batchKcal = prep.batchCalories, batchKcal > 0, !prep.caloriesIsPartial,
            let otherGrams, let yield = effectiveYieldGrams, yield > 0
        else {
            errorMessage = "Set both budgets and check the batch weight and calories before balancing."
            return
        }
        let rem0 = max(0, first)
        let rem1 = max(0, second)
        guard rem0 + rem1 > 0 else { errorMessage = "Neither budget has calories remaining."; return }
        let ratio = rem0 / (rem0 + rem1)
        let grams = min(max(0, yield - sharedGramsValue - otherGrams), yield * (rem0 + rem1) / batchKcal)
        let base: Double
        if portionUnit == "g" {
            base = grams
        } else if portionUnit == "oz" {
            base = grams / 28.349523125
        } else if let servings = prep.recipeServings {
            base = servings * prep.scale * grams / yield
        } else {
            errorMessage = "Use grams or enter the recipe servings."; return
        }
        portionTexts[model.people[0].id] = ValueFormat.number((base * ratio * 10).rounded(.down) / 10)
        portionTexts[model.people[1].id] = ValueFormat.number((base * (1 - ratio) * 10).rounded(.down) / 10)
    }

    private func savePortions() async {
        guard !isSaving, let prep = selectedPrep else { return }
        errorMessage = nil
        isSaving = true
        defer { isSaving = false }

        var portionUpdates: [(personID: String, amount: (value: Double, unit: String)?, confirmed: Bool?)] =
            []
        for person in model.people {
            let text = portionTexts[person.id]?.trimmingCharacters(in: .whitespaces) ?? ""
            let hadExisting =
                model.summary?.people.first(where: { $0.id == person.id })?.foods.contains(where: { food in
                    if case .recipe(let recipe) = food {
                        return recipe.mealRecipeId == prep.mealRecipeID && recipe.meal.id == targetMealID
                    }
                    return false
                }) ?? false
            if text.isEmpty {
                if hadExisting { portionUpdates.append((person.id, nil, nil)) }
                continue
            }
            guard let value = try? Double(text, format: .number), value.isFinite, value >= 0 else {
                errorMessage = "Enter a valid portion for " + person.name + "."
                return
            }
            if value == 0 {
                if hadExisting { portionUpdates.append((person.id, nil, nil)) }
                continue
            }
            // Editing an amount must preserve this person's logged, planned or skipped state.
            let markEaten: Bool? = confirmed ? true : (hadExisting ? nil : false)
            portionUpdates.append((person.id, (value, portionUnit), markEaten))
        }

        let parsedYield = correctedYieldGrams ?? Int(yieldGramsText.trimmingCharacters(in: .whitespaces))
        let parsedShared = Int(sharedGramsText.trimmingCharacters(in: .whitespaces))

        do {
            try await model.savePreparationPortions(
                mealRecipeID: prep.mealRecipeID,
                targetSlot: targetSlot,
                targetMealID: targetMealID,
                actualYieldGrams: parsedYield,
                sharedGrams: parsedShared,
                closed: markBatchClosed,
                portions: portionUpdates)
            dismiss()
        } catch {
            errorMessage = error.userMessage
        }
    }
}

private extension MeasureEstimate {
    var knownLower: Double {
        switch self {
        case .complete(let v): v.lower
        case .partial(let v): v.lower
        case .unavailable, .pending, .unrecognized: 0
        }
    }
}
