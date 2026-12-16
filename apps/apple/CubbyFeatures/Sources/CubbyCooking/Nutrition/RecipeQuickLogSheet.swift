import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The same confirmation form is used by Diary search and Food history.
struct RecipeQuickLogSheet: View {
    struct Recipe: Identifiable {
        let id: String
        let name: String
        var suggestion: DiaryRecipeSuggestion?
    }

    private struct Preparation {
        let id: String
        let caption: String
        let nutrition: BatchNutrition
        let warnings: [String]
    }

    let recipe: Recipe
    let day: String
    let initialSlot: DiaryMealSlot
    let targetMealID: String?
    let initialPersonID: String
    let people: [NutritionPersonOption]
    let candidates: [RecipePreparationCandidate]
    let showsCancelButton: Bool
    let onSave: () -> Void

    @Environment(AppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss
    @State private var slot: DiaryMealSlot?
    @State private var personID: String?
    @State private var logForBoth = false
    @State private var useNewBatch: Bool?
    @State private var preparation: Preparation?
    /// A new batch at 1×; nil until the recipe loads.
    @State private var recipeNutrition: BatchNutrition?
    @State private var recipeWarnings: [String] = []
    @State private var portions: [String: Portion] = [:]
    @State private var loadedUsualRequest: UsualRequest?
    @State private var editedPortions: Set<String> = []
    @State private var historyPeople: [NutritionPersonOption]?
    @State private var preparationError: String?
    @State private var editingYield = false
    @State private var isLoading = true
    @State private var isSaving = false
    @State private var errorMessage: String?
    @State private var retry = 0

    struct Portion: Equatable {
        var quantity = "1"
        var unit = "serving"

        init(amount: MealFoodAmount? = nil) {
            guard let amount else { return }
            quantity = amount.value.formatted(.number.precision(.fractionLength(0...6)))
            unit = amount.unit
        }

        var amount: MealFoodAmountInput? {
            guard let value = try? Double(quantity, format: .number), value.isFinite, value > 0 else {
                return nil
            }
            return .init(value: value, unit: unit)
        }
    }

    init(
        recipe: Recipe, day: String, initialSlot: DiaryMealSlot, targetMealID: String? = nil,
        initialPersonID: String, people: [NutritionPersonOption], logForBoth: Bool = false,
        candidates: [RecipePreparationCandidate] = [], showsCancelButton: Bool = false,
        onSave: @escaping () -> Void
    ) {
        self.recipe = recipe
        self.day = day
        self.initialSlot = initialSlot
        self.targetMealID = targetMealID
        self.initialPersonID = initialPersonID
        self.people = people
        self.candidates = candidates
        self.showsCancelButton = showsCancelButton
        self.onSave = onSave
        _logForBoth = State(initialValue: logForBoth)  // state-init-ok: inherited from quick log
    }

    private var effectiveSlot: DiaryMealSlot {
        slot ?? (initialSlot == .unslotted ? .defaultForCurrentTime() : initialSlot)
    }

    private var availablePeople: [NutritionPersonOption] { historyPeople ?? people }
    private var effectivePersonID: String { personID ?? initialPersonID }
    private var otherPerson: NutritionPersonOption? { availablePeople.first { $0.id != effectivePersonID } }
    private var diners: [NutritionPersonOption] {
        availablePeople.filter { $0.id == effectivePersonID || (logForBoth && $0.id == otherPerson?.id) }
    }

    static func defaultsToNewBatch(preparationID: String?) -> Bool { preparationID == nil }

    private var batchNutrition: BatchNutrition? { newBatch ? recipeNutrition : preparation?.nutrition }

    private var newBatch: Bool { useNewBatch ?? Self.defaultsToNewBatch(preparationID: preparation?.id) }

    var body: some View {
        Form {
            Section {
                Text(recipe.name).font(.headline)
                LabeledContent("Nutrition source", value: "Recipe")
                Picker("Meal", selection: Binding(get: { effectiveSlot }, set: { slot = $0 })) {
                    ForEach(DiaryMealSlot.allCases.filter { $0 != .unslotted }) {
                        Text($0.title).tag($0)
                    }
                }
                Picker("For", selection: Binding(get: { effectivePersonID }, set: { personID = $0 })) {
                    ForEach(availablePeople) { Text($0.name).tag($0.id) }
                }
                if let otherPerson {
                    Toggle("Also log for \(otherPerson.name)", isOn: $logForBoth)
                }
            }
            Section("Preparation") {
                if isLoading {
                    ProgressView("Checking for leftovers")
                } else if let preparation {
                    Picker("Use", selection: Binding(get: { newBatch }, set: { useNewBatch = $0 })) {
                        Text("Leftovers").tag(false)
                        Text("New batch").tag(true)
                    }
                    if !newBatch {
                        Text(preparation.caption).font(.footnote).foregroundStyle(.secondary)
                    }
                } else {
                    Text("New batch")
                }
                if let preparationError {
                    Text(preparationError).foregroundStyle(.secondary).font(.footnote)
                    Button("Retry leftovers lookup") { retry += 1 }
                    if preparation == nil {
                        Toggle(
                            "Use a new batch",
                            isOn: Binding(
                                get: { useNewBatch == true }, set: { useNewBatch = $0 ? true : nil }
                            ))
                    }
                }
                ForEach(newBatch ? recipeWarnings : preparation?.warnings ?? [], id: \.self) {
                    NutritionWarningLine(message: $0)
                }
                if !isLoading, let batchNutrition, batchNutrition.totals.calories.bounds == nil {
                    NutritionWarningLine(
                        message: "This recipe has no calorie total yet. You can still log the portions.")
                }
            }
            ForEach(diners) { diner in
                Section(diner.name) {
                    portionFields(for: diner.id)
                }
            }
            if let errorMessage {
                Section {
                    Text(errorMessage).foregroundStyle(CubbyTokens.destructive)
                }
            }
            Section {
                Button(isSaving ? "Logging…" : "Log portions") {
                    guard !isSaving, let input else { return }
                    isSaving = true
                    Task { await save(input) }
                }
                .disabled(
                    input == nil || isLoading || isSaving || (preparationError != nil && useNewBatch != true))
            }
        }
        .disabled(isSaving)
        .interactiveDismissDisabled(isSaving)
        .navigationTitle("Log recipe")
        .navigationBarBackButtonHidden(isSaving)
        .toolbar {
            if showsCancelButton {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }.disabled(isSaving)
                }
            }
        }
        .sheet(isPresented: $editingYield) {
            FoodIdentityEditorSheet(
                reference: .init(key: .recipe, id: recipe.id),
                subject: .recipe(.init(recipeId: recipe.id)), initialField: "yield"
            ) { retry += 1 }
        }
        .task(id: retry) { await loadPreparation() }
        .task(id: usualRequest) {
            await loadUsualAmounts(usualRequest)
        }
        .task {
            guard !showsCancelButton, let status = try? await appModel.client.healthStatus(.init()),
                !Task.isCancelled
            else { return }
            let members = status.members.map { NutritionPersonOption(id: $0.id, name: $0.name) }
            if members.contains(where: { $0.id == initialPersonID }) { historyPeople = members }
        }
    }

    private func portionFields(for id: String) -> some View {
        let portion = portions[id] ?? Portion()
        let units = ["serving", "g", "oz", "batch"]
        return Group {
            TextField(
                "Amount",
                text: Binding(
                    get: { portions[id]?.quantity ?? portion.quantity },
                    set: {
                        editedPortions.insert(id)
                        portions[id, default: portion].quantity = $0
                    }
                )
            )
            #if os(iOS)
                .keyboardType(.decimalPad)
            #endif
            Picker(
                "Unit",
                selection: Binding(
                    get: { portions[id]?.unit ?? portion.unit },
                    set: {
                        editedPortions.insert(id)
                        portions[id, default: portion].unit = $0
                    }
                )
            ) {
                ForEach(units.contains(portion.unit) ? units : [portion.unit] + units, id: \.self) {
                    Text($0).tag($0)
                }
            }
            if !isLoading, let value = portion.amount?.value, let batchNutrition {
                if let preview = batchNutrition.portion(value, unit: portion.unit) {
                    portionPreview(preview)
                } else if ["g", "oz"].contains(portion.unit.lowercased()) {
                    NutritionWarningLine(
                        message: "Calories need a cooked yield for this weight. You can still log the amount."
                    )
                    Button("Review recipe yield") { editingYield = true }
                } else if portion.unit == "serving" {
                    NutritionWarningLine(
                        message:
                            "Calories need a serving count for this recipe. You can still log the amount."
                    )
                }
            }
        }
    }

    private func portionPreview(_ preview: MacroRollup) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(preview.label(.calories))
                .font(.subheadline.weight(.semibold).monospacedDigit())
                .foregroundStyle(CubbyTokens.foreground)
            Text(preview.macroLabel)
                .font(.caption.monospacedDigit())
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("This portion: \(preview.spokenSummary())")
    }

    private var input: DiaryLogRecipeInput? {
        guard loadedUsualRequest == usualRequest, let wireType = effectiveSlot.wireMealType, !diners.isEmpty
        else { return nil }
        let entries = diners.compactMap { diner -> DiaryRecipePortion? in
            guard let amount = (portions[diner.id] ?? Portion()).amount else { return nil }
            return .init(ledgerPartyId: diner.id, amount: amount)
        }
        guard entries.count == diners.count else { return nil }
        let date = PlainDate(rawValue: day)
        let mealType = MealType(rawValue: wireType)
        let mealID = effectiveSlot == initialSlot ? targetMealID : nil
        if !newBatch, let preparation {
            return .existingPreparation(
                .init(
                    date: date, mealType: .value(mealType), targetMealId: mealID, portions: entries,
                    mealRecipeId: preparation.id))
        }
        return .newBatch(
            .init(
                date: date, mealType: .value(mealType), targetMealId: mealID, portions: entries,
                recipeId: recipe.id))
    }

    private struct UsualRequest: Equatable {
        let slot: DiaryMealSlot
        let people: [String]
    }

    private var usualRequest: UsualRequest {
        .init(slot: effectiveSlot, people: availablePeople.map(\.id))
    }

    private func loadUsualAmounts(_ request: UsualRequest) async {
        let people = availablePeople
        guard !people.isEmpty else { return }
        let response = try? await appModel.client.diaryUsualAmounts(
            .init(
                subjects: [.recipe(.init(recipeId: recipe.id))],
                ledgerPartyIds: request.people,
                mealType: request.slot.wireMealType.map { MealType(rawValue: $0) }))
        guard !Task.isCancelled, request == usualRequest else { return }
        for diner in people where !editedPortions.contains(diner.id) {
            if let amount = response?.amounts.first(where: { $0.ledgerPartyId == diner.id })?.usualAmount {
                portions[diner.id] = Portion(amount: amount)
            } else if diner.id == initialPersonID, portions[diner.id] == nil {
                portions[diner.id] = Portion(amount: recipe.suggestion?.usualAmount)
            }
        }
        loadedUsualRequest = request
    }

    private func loadPreparation() async {
        isLoading = true
        preparationError = nil
        defer { isLoading = false }
        do {
            let client = appModel.client
            var suggested = recipe.suggestion?.recentPreparation
            if suggested == nil, let mealType = effectiveSlot.wireMealType {
                let suggestions = try? await client.diarySuggestions(
                    .init(
                        ledgerPartyId: effectivePersonID, mealType: MealType(rawValue: mealType),
                        date: PlainDate(rawValue: day), limit: 12))
                suggested =
                    suggestions?.recipeSuggestions.first { $0.recipeId == recipe.id }?.recentPreparation
            }
            async let recipeRow = try? client.row(EntityCatalog[.recipe], id: recipe.id)
            let possibleBatches = try await candidateMeals(using: client, suggested: suggested)
            var next: Preparation?
            for mealID in possibleBatches {
                let preparations = try await client.mealPreparations(mealID: mealID).preparations
                let preparedHere = preparations.filter {
                    $0.recipe.id == recipe.id && $0.preparedHere && ($0.closedAt.valueIfPresent ?? nil) == nil
                }
                if let preferred = preparedHere.first(where: { $0.mealRecipeId == suggested?.mealRecipeId }) {
                    next = Self.leftovers(from: preferred, suggested: suggested)
                }
                if next == nil {
                    for batch in preparedHere where batch.mealRecipeId != suggested?.mealRecipeId {
                        if let leftovers = Self.leftovers(from: batch, suggested: nil) {
                            next = leftovers
                            break
                        }
                    }
                }
                if next != nil { break }
            }
            let row = await recipeRow
            guard !Task.isCancelled else { return }
            preparation = next
            if useNewBatch == false, next == nil { useNewBatch = nil }
            recipeNutrition = row.map { row in
                BatchNutrition(
                    totals: MacroRollup(json: row.raw["totals"]),
                    yieldGrams: RecipeSummaryModel.yieldGrams(in: row.raw)
                        ?? recipe.suggestion?.yieldGrams.map {
                            MeasuredBounds(lower: $0, upper: recipe.suggestion?.yieldGramsUpper)
                        },
                    servings: RecipeSummaryModel.servings(in: row.raw))
            }
            recipeWarnings = RecipeSummaryModel.warningMessages(in: row?.raw)
        } catch  where !Task.isCancelled {
            preparationError = error.userMessage
        } catch { return }
    }

    private static func leftovers(
        from batch: GetMealPreparationsOutPreparationsItem, suggested: DiaryRecentPreparation?
    ) -> Preparation? {
        let summary = batch.sourceSummary
        let grams = summary?.unassignedGrams.map { MeasuredBounds(max(0, $0)) } ?? suggested?.gramsLeft
        let batchServings = batch.recipeServings.map {
            MeasuredBounds(lower: $0, upper: batch.recipeServingsUpper).scaled(by: batch.scale)
        }
        let servings: MeasuredBounds?
        if let summary, summary.sharedGrams == 0, case .complete(let share) = summary.assignedShare {
            // The most that is left follows from the least that was assigned.
            servings =
                batchServings.map { count in
                    MeasuredBounds(
                        lower: count.lower * max(0, 1 - (share.upper ?? share.lower)),
                        upper: count.upper * max(0, 1 - share.lower)
                    )
                } ?? suggested?.servingsLeft
        } else {
            servings = suggested?.servingsLeft
        }
        if grams.map({ $0.upper <= 0 }) == true || servings.map({ $0.upper <= 0 }) == true { return nil }
        guard grams != nil || servings != nil || suggested != nil else { return nil }
        let yield: MeasuredBounds? =
            switch batch.yieldBasis {
            case .value1(let basis): MeasuredBounds(lower: basis.lowerGrams, upper: basis.upperGrams)
            case .value2, .unrecognized:
                suggested?.totalYieldGrams.map {
                    MeasuredBounds(lower: $0, upper: suggested?.totalYieldGramsUpper)
                }
            }
        var totals = MacroRollup()
        totals.add(totals: batch.totals)
        return Preparation(
            id: batch.mealRecipeId,
            caption: FoodIdentityPresentation.leftovers(
                cookedOn: batch.sourceMeal.date.rawValue, grams: grams, servings: servings),
            nutrition: BatchNutrition(
                totals: totals, yieldGrams: yield,
                servings: batchServings),
            warnings: batch.warnings?.map(\.message) ?? [])
    }

    private func candidateMeals(using client: CubbyClient, suggested: DiaryRecentPreparation?) async throws
        -> [String]
    {
        var ids = [suggested?.mealId].compactMap { $0 }
        var batches = candidates
        if batches.isEmpty, suggested == nil, let from = NutritionFormat.shiftDay(day, by: -7) {
            let page = try await client.list(
                EntityCatalog[.meal], page: 1, pageSize: 100, sort: "-date",
                filters: EntityFilterState(["from": [from], "to": [day]]))
            batches = MealHistoryExtractor.recipePreparations(from: page.items)
        }
        for batch in batches where batch.recipeID == recipe.id && !ids.contains(batch.sourceMealID) {
            ids.append(batch.sourceMealID)
        }
        return ids
    }

    private func save(_ input: DiaryLogRecipeInput) async {
        defer { isSaving = false }
        errorMessage = nil
        do {
            _ = try await appModel.client.logDiaryRecipe(input)
            appModel.recordEntityMutation(keys: [.meal])
            dismiss()
            onSave()
        } catch {
            errorMessage = error.userMessage
        }
    }
}
