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

    private struct Preparation: Identifiable {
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
    enum BatchChoice: Hashable {
        case existing(String)
        case new

        init(preparationID: String?) {
            self = preparationID.map(Self.existing) ?? .new
        }
    }

    @State private var batchChoice: BatchChoice?
    @State private var preparations: [Preparation] = []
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

    private var choice: BatchChoice {
        batchChoice ?? BatchChoice(preparationID: preparations.first?.id)
    }

    private var preparation: Preparation? {
        guard case .existing(let id) = choice else { return nil }
        return preparations.first { $0.id == id }
    }

    private var batchNutrition: BatchNutrition? { choice == .new ? recipeNutrition : preparation?.nutrition }

    private func preparationLabel(_ batch: Preparation) -> String {
        let matching = preparations.filter { $0.caption == batch.caption }
        guard matching.count > 1, let index = matching.firstIndex(where: { $0.id == batch.id })
        else { return batch.caption }
        return "\(batch.caption) · Cook \(index + 1)"
    }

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
                } else if preparations.count > 1 {
                    ForEach(preparations) { batch in
                        batchButton(preparationLabel(batch), selection: .existing(batch.id))
                    }
                    batchButton("New batch", selection: .new)
                    if choice != .new, preparation == nil {
                        NutritionWarningLine(message: "The selected cook is no longer available.")
                    }
                } else if let batch = preparations.first {
                    Picker("Use", selection: Binding(get: { choice }, set: { batchChoice = $0 })) {
                        Text("Leftovers").tag(BatchChoice.existing(batch.id))
                        if choice != .new, preparation == nil {
                            Text("Selected cook is unavailable").tag(choice)
                        }
                        Text("New batch").tag(BatchChoice.new)
                    }
                    if preparation != nil {
                        Text(batch.caption).font(.footnote).foregroundStyle(.secondary)
                    }
                } else if choice != .new {
                    NutritionWarningLine(message: "The selected cook is no longer available.")
                    batchButton("New batch", selection: .new)
                } else {
                    Text("New batch")
                }
                if let preparationError {
                    Text(preparationError).foregroundStyle(.secondary).font(.footnote)
                    Button("Retry leftovers lookup") { retry += 1 }
                    if preparations.isEmpty, choice == .new {
                        Toggle(
                            "Use a new batch",
                            isOn: Binding(
                                get: { batchChoice == .new }, set: { batchChoice = $0 ? .new : nil }
                            ))
                    }
                }
                ForEach(choice == .new ? recipeWarnings : preparation?.warnings ?? [], id: \.self) {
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
                    input == nil || isLoading || isSaving || (preparationError != nil && batchChoice != .new))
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

    private func batchButton(_ title: String, selection: BatchChoice) -> some View {
        Button {
            batchChoice = selection
        } label: {
            HStack {
                Text(title)
                Spacer(minLength: 0)
                if choice == selection {
                    Image(.check)
                        .foregroundStyle(CubbyTokens.interaction)
                        .accessibilityHidden(true)
                }
            }
            .frame(minHeight: CubbyTokens.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(choice == selection ? .isSelected : [])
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
        if choice != .new {
            guard let preparation else { return nil }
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
        defer { if !Task.isCancelled { isLoading = false } }
        let client = appModel.client
        var suggestion = recipe.suggestion
        if (suggestion == nil || retry > 0), let mealType = effectiveSlot.wireMealType {
            let suggestions = try? await client.diarySuggestions(
                .init(
                    ledgerPartyId: effectivePersonID, mealType: MealType(rawValue: mealType),
                    date: PlainDate(rawValue: day), limit: 12))
            suggestion = suggestions?.recipeSuggestions.first { $0.recipeId == recipe.id } ?? suggestion
        }
        async let recipeRow = try? client.row(EntityCatalog[.recipe], id: recipe.id)
        do {
            let next = try await loadOpenCooks(using: client, suggestion: suggestion)
            guard !Task.isCancelled else { return }
            preparations = next
        } catch  where !Task.isCancelled {
            preparationError = error.userMessage
        } catch { return }

        let row = await recipeRow
        guard !Task.isCancelled else { return }
        recipeNutrition = row.map { row in
            BatchNutrition(
                totals: MacroRollup(json: row.raw["totals"]),
                yieldGrams: RecipeSummaryModel.yieldGrams(in: row.raw)
                    ?? suggestion?.yieldGrams.map {
                        MeasuredBounds(lower: $0, upper: suggestion?.yieldGramsUpper)
                    },
                servings: RecipeSummaryModel.servings(in: row.raw)
                    ?? suggestion?.servings.map {
                        MeasuredBounds(lower: $0, upper: suggestion?.servingsUpper)
                    },
                yields: RecipeSummaryModel.yieldAmounts(in: row.raw))
        }
        recipeWarnings = RecipeSummaryModel.warningMessages(in: row?.raw)
    }

    private func loadOpenCooks(using client: CubbyClient, suggestion: DiaryRecipeSuggestion?) async throws
        -> [Preparation]
    {
        let suggested = suggestion?.openCooks ?? []
        let hasCompleteList = suggestion?.recentPreparations != nil
        var mealIDs = suggested.map(\.mealId)
        if !hasCompleteList {
            var batches = candidates
            if batches.isEmpty, suggested.isEmpty, let from = NutritionFormat.shiftDay(day, by: -7) {
                let page = try await client.list(
                    EntityCatalog[.meal], page: 1, pageSize: 100, sort: "-date",
                    filters: EntityFilterState(["from": [from], "to": [day]]))
                batches = MealHistoryExtractor.recipePreparations(from: page.items)
            }
            mealIDs += batches.filter { $0.recipeID == recipe.id }.map(\.sourceMealID)
        }

        var seenMeals: Set<String> = []
        var loaded: [Preparation] = []
        for mealID in mealIDs where seenMeals.insert(mealID).inserted {
            let result = try await client.mealPreparations(mealID: mealID)
            for batch in result.preparations
            where batch.recipe.id == recipe.id && batch.preparedHere
                && (batch.closedAt.valueIfPresent ?? nil) == nil
            {
                let match = suggested.first { $0.mealRecipeId == batch.mealRecipeId }
                guard !hasCompleteList || match != nil else { continue }
                if let leftovers = Self.leftovers(from: batch, suggested: match) {
                    loaded.append(leftovers)
                }
            }
        }
        let byID = Dictionary(loaded.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let suggestedIDs = Set(suggested.map(\.mealRecipeId))
        return suggested.compactMap { byID[$0.mealRecipeId] }
            + loaded.filter { !suggestedIDs.contains($0.id) }
    }

    private static func leftovers(
        from batch: GetMealPreparationsOutPreparationsItem, suggested: DiaryRecentPreparation?
    ) -> Preparation? {
        let summary = batch.sourceSummary
        var nutrition = batch.batchNutrition
        if nutrition.yieldGrams == nil {
            nutrition.yieldGrams = suggested?.totalYieldGrams.map {
                MeasuredBounds(lower: $0, upper: suggested?.totalYieldGramsUpper)
            }
        }

        let grams = suggested?.gramsLeft ?? summary?.unassignedGrams.map { MeasuredBounds(max(0, $0)) }
        var servings = suggested?.servingsLeft
        if servings == nil, suggested == nil, let summary, summary.sharedGrams == 0,
            case .complete(let share) = summary.assignedShare
        {
            if share.lower >= 1 { return nil }
            servings = nutrition.servings.map { count in
                MeasuredBounds(
                    lower: count.lower * max(0, 1 - (share.upper ?? share.lower)),
                    upper: count.upper * max(0, 1 - share.lower))
            }
        }
        if grams.map({ $0.upper <= 0 }) == true || servings.map({ $0.upper <= 0 }) == true { return nil }

        let caption = FoodIdentityPresentation.leftovers(
            cookedOn: batch.sourceMeal.date.rawValue, grams: grams, servings: servings)
        return Preparation(
            id: batch.mealRecipeId,
            caption: [
                caption, batch.sourceMeal.name, batch.cookNote.valueIfPresent ?? nil,
                grams == nil && servings == nil ? "Amount left unknown" : nil,
            ]
            .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · "),
            nutrition: nutrition,
            warnings: batch.warnings?.map(\.message) ?? [])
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
