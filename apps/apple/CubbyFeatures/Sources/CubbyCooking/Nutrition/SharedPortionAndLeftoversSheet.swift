import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Shared portions and leftovers with a live budget for each diner.
/// Uses `meal.savePreparation` (and `meal.addRecipe` if attaching a fresh recipe) to assign
/// portions based on each diner’s remaining calories and protein.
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
    /// Until someone edits, the fields follow the suggested fit.
    @State private var followsSuggestion = false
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

    /// Portions of this batch the sheet is not editing. Nil until they load.
    private var committedPortions: [PortionPlanRequest.CommittedPortion]? {
        guard let details, details.mealRecipeId == selectedPrep?.id else { return nil }
        return details.portions.compactMap { portion in
            let isEdited =
                portion.targetMeal.id == targetMealID
                && model.people.contains(where: { $0.id == portion.eater.id })
            guard portion.intakeState != .skipped, !isEdited else { return nil }
            let weight: MeasuredBounds? =
                if case .complete(let known) = portion.weight {
                    MeasuredBounds(lower: known.lower, upper: known.upper)
                } else {
                    nil
                }
            return .init(
                amount: .init(value: portion.amount.value, unit: portion.amount.unit), weight: weight)
        }
    }

    private func replacesEditedPortion(_ food: MealNutritionFood) -> Bool {
        guard case .recipe(let recipe) = food else { return false }
        return recipe.mealRecipeId == selectedPrep?.mealRecipeID && recipe.meal.id == targetMealID
    }

    private func planRequest(unit: String) -> PortionPlanRequest? {
        guard let batchNutrition else { return nil }
        return PortionPlanRequest(
            unit: unit, batch: batchNutrition, committed: committedPortions, sharedGrams: sharedGramsValue,
            isStale: details?.totals.stale == true,
            remainingCalories: model.people.map {
                model.remainingCalories(for: $0, replacing: replacesEditedPortion)
            })
    }

    /// Portions that fit, shown until someone edits. Nothing is saved until Save portions.
    private var suggestion: [String: String]? {
        guard followsSuggestion, model.people.count >= 2, details != nil,
            case .planned(let amounts, _) = planRequest(unit: portionUnit)?.plan(.fitBudgets)
        else { return nil }
        return texts(for: amounts)
    }

    private var shownTexts: [String: String] { suggestion ?? portionTexts }

    private func texts(for amounts: [Double]) -> [String: String] {
        Dictionary(
            uniqueKeysWithValues: zip(model.people, amounts).map { person, amount in
                (person.id, amount > 0 ? DiaryAmount(value: amount, unit: portionUnit).editingText : "")
            })
    }

    private func editPortions(_ texts: [String: String]) {
        portionTexts = texts
        followsSuggestion = false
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

    /// The portions on screen, each in its own unit; nil when one is not a number.
    private var shownAmounts: [DiaryAmount]? {
        var amounts: [DiaryAmount] = []
        let texts = shownTexts
        for person in model.people {
            let text = texts[person.id]?.trimmingCharacters(in: .whitespaces) ?? ""
            if text.isEmpty { continue }
            guard let value = portionValue(text) else { return nil }
            if value > 0 { amounts.append(.init(value: value, unit: unit(for: person.id))) }
        }
        return amounts
    }

    /// What the shown portions add up to in `target`; nil when one cannot be converted.
    private func totalAssigned(in target: String) -> Double? {
        guard let shownAmounts else { return nil }
        var total = 0.0
        for amount in shownAmounts {
            guard let converted = batchNutrition?.convert(amount, to: target) else { return nil }
            total += converted.value
        }
        return total
    }

    private var batchBalance: BatchBalance? {
        guard let batchNutrition, let shownAmounts else { return nil }
        return BatchBalance(
            serving: shownAmounts, unit: portionUnit, batch: batchNutrition, committed: committedPortions,
            sharedGrams: sharedGramsValue)
    }

    private var liveBudgetImpacts: [BudgetImpactPreview] {
        guard selectedPrep != nil else { return [] }
        var portions: [String: MacroRollup] = [:]
        let texts = shownTexts
        for person in model.people {
            guard let raw = portionValue(texts[person.id] ?? ""), raw > 0,
                let macros = batchNutrition?.portion(raw, unit: unit(for: person.id))
            else { continue }
            portions[person.id] = macros
        }
        // An edited portion takes the place of the one this preparation already has on the meal.
        return model.budgetImpacts(portionsByPerson: portions, replacing: replacesEditedPortion)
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
                                "Add a recipe to a meal in Log food, then return here to divide the batch."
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
            MealSlotPicker(title: "Serve at", selection: $targetSlot)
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
                        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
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
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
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
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Text(portion.eater.name)
                            .font(.subheadline)
                        Text(portionWhere(portion))
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                    Spacer(minLength: CubbyTokens.Space.sm)
                    VStack(alignment: .trailing, spacing: CubbyTokens.Space.xs) {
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
        return "Cooked \(date) · \(details.sourceMeal.displayName)"
    }

    private func portionWhere(_ portion: GetMealPreparationsOutPreparationsItemPortionsItem) -> String {
        let date =
            DatePresentation.format(day: portion.targetMeal.date.rawValue, as: .weekdayMonthDay)
            ?? portion.targetMeal.date.rawValue
        return "\(date) · \(portion.targetMeal.displayName)"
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
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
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
            if let balance = batchBalance {
                let left = balance.left
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    if balance.batch.upper == nil, left.upper == nil {
                        ProgressMeter(
                            fraction: min(max(1 - left.lower / balance.batch.lower, 0), 1), variant: .block)
                    }
                    Text(
                        batchBalanceLabel(
                            MeasuredBounds(lower: left.lower, upper: left.upper), unit: balance.unit)
                    )
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(
                        left.lower >= 0 ? CubbyTokens.graphiteSecondary : CubbyTokens.warningInk)
                }
            } else if details != nil {
                Text("Leftovers are unknown until the batch and its earlier portions have amounts.")
                    .font(.caption).foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            Toggle("Mark batch finished (hide from leftovers)", isOn: $markBatchClosed)
        }
    }

    private func batchBalanceLabel(_ left: MeasuredBounds, unit: String) -> String {
        func label(_ bounds: MeasuredBounds) -> String {
            unit == "g"
                ? weightLabel(bounds)
                : ValueFormat.amount(
                    unit: unit, value: bounds.lower, upperValue: bounds.isPoint ? nil : bounds.upper)
        }
        if left.lower >= 0 { return "\(label(left)) left for future leftovers" }
        if left.upper <= 0 { return "\(label(left.scaled(by: -1))) above recorded yield" }
        return
            "Up to \(label(MeasuredBounds(left.upper))) left or \(label(MeasuredBounds(-left.lower))) over yield"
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
                portionPlanActions
            }

            ForEach(model.people) { person in
                let binding = Binding<String>(
                    get: { shownTexts[person.id] ?? "" },
                    set: { text in
                        // Focusing a field writes its text back; only a change takes over the suggestion.
                        var texts = shownTexts
                        guard texts[person.id, default: ""] != text else { return }
                        texts[person.id] = text
                        editPortions(texts)
                    }
                )
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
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
                            .padding(.horizontal, CubbyTokens.Space.sm)
                            .padding(.vertical, CubbyTokens.Space.xs)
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
                .padding(.vertical, CubbyTokens.Space.xs)
            }

            Toggle("Mark all portions eaten", isOn: $confirmed)
        }
    }

    @ViewBuilder private var portionPlanActions: some View {
        let request = planRequest(unit: portionUnit)
        let fit = request?.plan(.fitBudgets)
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: CubbyTokens.Space.xs) {
                CubbyButton("Fit remaining budgets", icon: .target, role: .primary) {
                    apply(.fitBudgets)
                }
                CubbyButton("Divide all", role: .quiet) { apply(.divideByBudget) }
                CubbyButton("Split evenly", role: .quiet) {
                    applyShares(model.people.map { _ in 1 })
                }
                if model.people.count == 2 {
                    CubbyButton("60 / 40 split", role: .quiet) { applyShares([60, 40]) }
                }
            }
        }
        if suggestion != nil {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                Text(
                    "Suggested to fit everyone’s remaining calories. Nothing is saved until you save portions."
                )
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: CubbyTokens.Space.sm)
                CubbyButton("Clear", role: .quiet) { editPortions([:]) }
            }
        } else if details != nil, case .unsupported(let message) = fit {
            Text(message)
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
    }

    private func apply(_ intent: PortionPlanRequest.Intent) {
        guard let request = planRequest(unit: portionUnit) else { return }
        switch request.plan(intent) {
        case .planned(let amounts, _):
            storedPortionUnits = [:]
            editPortions(texts(for: amounts))
            errorMessage = nil
        case .unsupported(let message):
            errorMessage = message
        }
    }

    /// Splits what is on the plates, or the whole batch when they are empty.
    private func applyShares(_ shares: [Double]) {
        guard let entered = totalAssigned(in: portionUnit) else {
            errorMessage = "Enter portions that convert to \(portionUnit) before splitting them."
            return
        }
        apply(.divideByShare(shares, entered: entered > 0 ? entered : nil))
    }

    private func changePortionUnit(_ target: String) {
        if suggestion != nil {
            // The suggestion is planned again in the new unit.
            portionUnit = target
            return
        }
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
        // Never offer to replace portions that were already chosen.
        let hasPortions = model.people.contains { person in
            model.summary?.people.first(where: { $0.id == person.id })?.foods
                .contains(where: replacesEditedPortion) == true
        }
        followsSuggestion = !hasPortions && !prep.isClosed
        storedPortionUnits = nextUnits
        if let detectedUnit, ["g", "serving", "oz"].contains(detectedUnit) {
            portionUnit = detectedUnit
        } else if prep.effectiveYieldGrams != nil {
            portionUnit = "g"
        } else {
            portionUnit = "serving"
        }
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
        let texts = shownTexts
        for person in model.people {
            let text = texts[person.id]?.trimmingCharacters(in: .whitespaces) ?? ""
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
