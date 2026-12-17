import CubbyAppCore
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

    @Environment(AppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss

    @State private var targetSlot: DiaryMealSlot
    @State private var selectedPrepID: String?
    @State private var portionUnit = "g"
    @State private var portionTexts: [String: String] = [:]
    @State private var storedPortionUnits: [String: String] = [:]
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

    private var otherGrams: MeasuredBounds? {
        guard let details, details.mealRecipeId == selectedPrep?.id else { return nil }
        var grams = MeasuredBounds(0)
        for portion in details.portions where portion.intakeState != .skipped {
            if portion.targetMeal.id == targetMealID
                && model.people.contains(where: { $0.id == portion.eater.id })
            {
                continue
            }
            guard case .complete(let weight) = portion.weight else { return nil }
            grams = grams + MeasuredBounds(lower: weight.lower, upper: weight.upper)
        }
        return grams
    }

    private var exactOtherGrams: Double? {
        guard let otherGrams, otherGrams.isPoint else { return nil }
        return otherGrams.lower
    }

    private var batchNutrition: BatchNutrition? {
        guard let prep = selectedPrep else { return nil }
        var nutrition =
            details.flatMap { $0.mealRecipeId == prep.id ? $0.batchNutrition : nil } ?? prep.nutrition
        if let entered = correctedYieldGrams ?? Int(yieldGramsText.trimmingCharacters(in: .whitespaces)),
            entered > 0
        {
            nutrition.yieldGrams = MeasuredBounds(Double(entered))
        }
        return nutrition
    }

    private var exactYieldGrams: Double? {
        guard let yield = batchNutrition?.yieldGrams, yield.isPoint else { return nil }
        return yield.lower
    }

    private var sharedGramsValue: Double {
        max(0, Double(sharedGramsText.trimmingCharacters(in: .whitespaces)) ?? 0)
    }

    private func portionValue(_ text: String) -> Double? {
        let trimmed = text.trimmingCharacters(in: .whitespaces)
        guard let value = Double(trimmed) ?? (try? Double(trimmed, format: .number)),
            value.isFinite, value >= 0
        else { return nil }
        return value
    }

    private func unit(for personID: String) -> String { storedPortionUnits[personID] ?? portionUnit }

    private var totalAssignedGramsHere: Double? {
        var grams = 0.0
        for person in model.people {
            let text = portionTexts[person.id]?.trimmingCharacters(in: .whitespaces) ?? ""
            if text.isEmpty { continue }
            guard let value = portionValue(text) else { return nil }
            if value == 0 { continue }
            guard let weight = RecipePortion.convert(.init(unit: unit(for: person.id), value: value), to: "g")
            else { return nil }
            grams += weight.value
        }
        return grams
    }

    private var liveBudgetImpacts: [BudgetImpactPreview] {
        guard let prep = selectedPrep else { return [] }
        var portions: [String: MacroRollup] = [:]
        for person in model.people {
            guard let raw = portionValue(portionTexts[person.id] ?? ""), raw > 0,
                let macros = batchNutrition?.portion(raw, unit: unit(for: person.id))
            else { continue }
            portions[person.id] = macros
        }
        // An edited portion takes the place of the one this preparation already has on the meal.
        return model.budgetImpacts(portionsByPerson: portions) { food in
            guard case .recipe(let recipe) = food else { return false }
            return recipe.mealRecipeId == prep.mealRecipeID && recipe.meal.id == targetMealID
        }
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
                            Section {
                                if let snapshot = try? PreparationProductDecisions(details) {
                                    PreparationProductChoices(
                                        snapshot: snapshot, before: details.batchNutrition.totals,
                                        client: model.client
                                    ) { baseline, decisions in
                                        try await saveBatchProducts(
                                            prep, baseline: baseline, decisions: decisions)
                                    }
                                    .id(prep.id)
                                } else {
                                    NutritionWarningLine(message: "Could not read the saved batch choices.")
                                }
                            }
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
                        batchDetailsSection
                        portionsEditorSection
                        if !liveBudgetImpacts.isEmpty {
                            Section {
                                BothBudgetsImpactCard(impacts: liveBudgetImpacts)
                            }
                        }
                    }
                }
            }
            .disabled(isSaving)
            .interactiveDismissDisabled(isSaving)
            .navigationTitle("Shared portions & leftovers")
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .disabled(isSaving)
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
                    .frame(minHeight: CubbyTokens.touchTarget)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(isSelected ? .isSelected : [])
            }
        }
    }

    private func prepSubtitle(_ prep: RecipePreparationCandidate) -> String {
        var parts: [String] = []
        if let dateText = DatePresentation.format(day: prep.sourceMealDate, as: .weekdayMonthDay) {
            parts.append(dateText)
        }
        if !prep.sourceMealName.isEmpty { parts.append(prep.sourceMealName) }
        parts.append("\(ValueFormat.number(prep.scale))×")
        if let yield = prep.effectiveYieldGrams {
            parts.append("\(weightLabel(yield)) yield")
        }
        if prep.batch.calories.bounds != nil {
            parts.append("\(prep.batch.label(.calories)) batch")
        }
        return parts.joined(separator: " · ")
    }

    // MARK: - Provenance & actual remaining

    private func weightLabel(_ bounds: MeasuredBounds) -> String {
        MeasuredText.label(MeasuredAmount(bounds), style: .grams)
    }

    private var physicalRemainingGrams: Double? {
        details?.sourceSummary?.physicalRemainingGrams.valueIfPresent ?? nil
    }

    /// Cooked yield implied by a weighed remainder: what has left the pot plus what is still in it.
    private var correctedYieldGrams: Int? {
        guard let weighed = Double(weighedRemainingText.trimmingCharacters(in: .whitespaces)), weighed >= 0,
            let yield = details?.batchNutrition.yieldGrams, yield.isPoint,
            let remaining = physicalRemainingGrams
        else { return nil }
        let taken = max(0, yield.lower - remaining)
        return Int(exactly: (taken + weighed).rounded())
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

            ForEach(details.portions, id: \.portionIdentity) { portion in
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

            if physicalRemainingGrams != nil, details.batchNutrition.yieldGrams?.isPoint == true {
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

    private var batchDetailsSection: some View {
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
            if let yield = batchNutrition?.yieldGrams, !yield.isPoint {
                Text("Estimated yield: \(weightLabel(yield))")
                    .font(.caption).foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            if let yield = batchNutrition?.yieldGrams, yield.lower > 0, let otherGrams,
                let totalAssignedGramsHere
            {
                let used = otherGrams + MeasuredBounds(totalAssignedGramsHere + sharedGramsValue)
                let left = MeasuredBounds(lower: yield.lower - used.upper, upper: yield.upper - used.lower)
                VStack(alignment: .leading, spacing: 4) {
                    if yield.isPoint, used.isPoint {
                        ProgressMeter(fraction: min(max(used.lower / yield.lower, 0), 1), variant: .block)
                    }
                    Text(batchBalanceLabel(left))
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(
                            left.lower >= 0 ? CubbyTokens.graphiteSecondary : CubbyTokens.warningInk)
                }
            }
            Toggle("Mark batch finished (hide from leftovers)", isOn: $markBatchClosed)
        }
    }

    private func batchBalanceLabel(_ left: MeasuredBounds) -> String {
        if left.lower >= 0 { return "\(weightLabel(left)) left for future leftovers" }
        if left.upper <= 0 { return "\(weightLabel(left.scaled(by: -1))) above recorded yield" }
        return
            "Up to \(weightLabel(MeasuredBounds(left.upper))) left or \(weightLabel(MeasuredBounds(-left.lower))) over yield"
    }

    private var portionsEditorSection: some View {
        Section("Diners' portions") {
            ChoiceStrip(
                "Portion unit",
                selection: Binding(
                    get: { portionUnit },
                    set: changePortionUnit),
                options: [
                    ("g", "Grams (g)"),
                    ("serving", batchNutrition?.portionUnitLabel("serving") ?? "Servings"),
                    ("oz", "Ounces (oz)"),
                ]
            )

            if model.people.count >= 2 {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: CubbyTokens.Space.xs) {
                        CubbyButton("50 / 50 split", role: .quiet) {
                            applySplit(firstShare: 0.5)
                        }
                        CubbyButton("60 / 40 split", role: .quiet) {
                            applySplit(firstShare: 0.6)
                        }
                        CubbyButton("Fit both budgets", icon: .target, role: .quiet) {
                            applyBudgetFittedSplit()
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
                        Text(unit(for: person.id))
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                            .frame(width: 48, alignment: .leading)
                    }
                    if let val = portionValue(binding.wrappedValue), val > 0,
                        let macros = batchNutrition?.portion(val, unit: unit(for: person.id))
                    {
                        Text("\(macros.label(.calories)) · \(macros.macroLabel)")
                            .accessibilityLabel(macros.spokenSummary())
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                    } else if let val = portionValue(binding.wrappedValue), val > 0 {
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

    private func changePortionUnit(_ target: String) {
        var converted = portionTexts
        for person in model.people {
            let text = portionTexts[person.id]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !text.isEmpty, unit(for: person.id) != target else { continue }
            if portionValue(text) == 0 { continue }
            guard let value = portionValue(text) else {
                errorMessage = "Enter a valid portion for \(person.name) before changing units."
                return
            }
            let amount = DiaryAmount(value: value, unit: unit(for: person.id))
            guard let next = amount.converted(to: target) ?? batchNutrition?.convert(amount, to: target)
            else {
                errorMessage = "A single conversion to \(target) is unavailable for \(person.name)'s portion."
                return
            }
            converted[person.id] = next.editingText
        }
        portionTexts = converted
        portionUnit = target
        storedPortionUnits = [:]
        errorMessage = nil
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
        var nextUnits: [String: String] = [:]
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
                nextTexts[person.id] = DiaryAmount(value: amount.value, unit: amount.unit).editingText
                nextUnits[person.id] = amount.unit
                detectedUnit = detectedUnit ?? amount.unit
            } else {
                nextTexts[person.id] = ""
            }
        }
        portionTexts = nextTexts
        storedPortionUnits = nextUnits
        if let detectedUnit, ["g", "serving", "oz"].contains(detectedUnit) {
            portionUnit = detectedUnit
        } else if prep.effectiveYieldGrams != nil {
            portionUnit = "g"
        } else {
            portionUnit = "serving"
        }
    }

    private func applySplit(firstShare: Double) {
        guard model.people.count >= 2 else { return }
        guard let otherGrams = exactOtherGrams, let yield = exactYieldGrams, yield > 0 else {
            errorMessage =
                "Splitting the full remainder needs a single cooked weight and weight for earlier portions."
            return
        }
        let grams = max(0, yield - sharedGramsValue - otherGrams)
        let totalAvailable: Double
        if let weight = RecipePortion.convert(.init(unit: "g", value: grams), to: portionUnit) {
            totalAvailable = weight.value
        } else {
            guard let servings = batchNutrition?.servings, servings.isPoint else {
                errorMessage = "Use grams or enter a single serving count before splitting."
                return
            }
            totalAvailable = servings.lower * grams / yield
        }
        storedPortionUnits = [:]
        let firstVal = (totalAvailable * firstShare * 10).rounded(.down) / 10
        let secondVal = (totalAvailable * (1 - firstShare) * 10).rounded(.down) / 10
        portionTexts[model.people[0].id] = ValueFormat.number(firstVal)
        portionTexts[model.people[1].id] = ValueFormat.number(secondVal)
    }

    /// Fits both portions using the least budget and yield and the highest earlier allocation.
    private func applyBudgetFittedSplit() {
        guard model.people.count >= 2 else { return }
        let remaining = model.people.prefix(2).map {
            model.progress(for: $0).goalProgress(.calories)?.supportedRemaining
        }
        guard let first = remaining[0]?.lower, let second = remaining[1]?.lower,
            let nutrition = batchNutrition, let batchKcal = nutrition.totals.calories.bounds?.upper,
            batchKcal > 0, !nutrition.totals.calories.isPartial, let otherGrams = otherGrams?.upper,
            let yield = nutrition.yieldGrams?.lower, yield > 0
        else {
            errorMessage =
                "Balancing needs both budgets, the batch weight, and complete calories for the batch and today's food."
            return
        }
        let rem0 = max(0, first)
        let rem1 = max(0, second)
        guard rem0 + rem1 > 0 else { errorMessage = "Neither budget has calories remaining."; return }
        let ratio = rem0 / (rem0 + rem1)
        let grams = min(max(0, yield - sharedGramsValue - otherGrams), yield * (rem0 + rem1) / batchKcal)
        let base: Double
        if let weight = RecipePortion.convert(.init(unit: "g", value: grams), to: portionUnit) {
            base = weight.value
        } else if let servings = nutrition.servings {
            base = servings.lower * grams / yield
        } else {
            errorMessage = "Use grams or enter the recipe servings."; return
        }
        storedPortionUnits = [:]
        portionTexts[model.people[0].id] = ValueFormat.number((base * ratio * 10).rounded(.down) / 10)
        portionTexts[model.people[1].id] = ValueFormat.number((base * (1 - ratio) * 10).rounded(.down) / 10)
    }

    private func saveBatchProducts(
        _ prep: RecipePreparationCandidate,
        baseline: PreparationProductDecisions,
        decisions: [String: JSONValue]
    ) async throws {
        guard !isSaving, selectedPrep?.id == prep.id else {
            throw PreparationProductError.batchChanged
        }
        isSaving = true
        errorMessage = nil
        defer { isSaving = false }

        // The native client reads the source meal directly using authoritative operation routing.
        let current = try await model.preparation(prep)
        let body = try baseline.updateBody(
            current: current.map { try PreparationProductDecisions($0) }, decisions: decisions)
        try Task.checkCancellation()
        _ = try await model.client.executeCommand(operation: "meal.updateRecipe", body: body)

        do {
            details = try await model.preparation(prep)
            let saved = try details.map { try PreparationProductDecisions($0) }
            if saved?.saved != decisions {
                errorMessage = "The batch changed while saving. Review the latest saved choices."
            }
        } catch {
            details = nil
            errorMessage = "Product choice saved. Reopen this batch to refresh its nutrition."
        }
        await model.load(forceHistory: true)
        appModel.recordEntityMutation(keys: [.meal])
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
            guard let value = portionValue(text) else {
                errorMessage = "Enter a valid portion for " + person.name + "."
                return
            }
            if value == 0 {
                if hadExisting { portionUpdates.append((person.id, nil, nil)) }
                continue
            }
            // Editing an amount must preserve this person's logged, planned or skipped state.
            let markEaten: Bool? = confirmed ? true : (hadExisting ? nil : false)
            portionUpdates.append((person.id, (value, unit(for: person.id)), markEaten))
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
