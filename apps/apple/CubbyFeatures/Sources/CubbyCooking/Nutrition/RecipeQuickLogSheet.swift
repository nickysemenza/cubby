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

        static func retaining(
            _ chosen: Self?, firstAvailableID: String?, lookupIncomplete: Bool
        ) -> Self? {
            if let chosen { return chosen }
            if firstAvailableID == nil, lookupIncomplete { return nil }
            return Self(preparationID: firstAvailableID)
        }
    }

    @State private var batchChoice: BatchChoice?
    @State private var newBatchConfirmed = false
    @State private var preparations: [Preparation] = []
    /// A new batch at 1×; nil until the recipe loads.
    @State private var recipeNutrition: BatchNutrition?
    @State private var recipeWarnings: [String] = []
    @State private var portions: [String: Portion] = [:]
    @State private var loadedUsualRequest: FoodPortionHistoryRequest?
    @State private var editedPortions: Set<String> = []
    @State private var historyPeople: [NutritionPersonOption]?
    @State private var preparationError: String?
    @State private var recipeError: String?
    @State private var usualFailure: FoodPortionHistoryRequest?
    @State private var usualRetry = 0
    @State private var editingYield = false
    @State private var isLoading = true
    @State private var isSaving = false
    @State private var errorMessage: String?
    @State private var retry = 0

    struct Portion: Equatable {
        var quantity = "1"
        var unit = "serving"

        init(amount: DiaryAmount? = nil) {
            guard let amount else { return }
            quantity = amount.value.formatted(.number.grouping(.never).precision(.significantDigits(1...17)))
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
        batchChoice ?? .new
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
                MealSlotPicker(
                    selection: Binding(get: { effectiveSlot }, set: { slot = $0 }), showsIcons: false)
                DinerPicker(
                    people: availablePeople,
                    selection: Binding(get: { effectivePersonID }, set: { personID = $0 }))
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
                    Picker("Use", selection: Binding(get: { choice }, set: chooseBatch)) {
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
                    Button("Retry leftovers lookup", action: retryPreparation)
                    if choice == .new {
                        Toggle(
                            "Use a new batch",
                            isOn: Binding(
                                get: { newBatchConfirmed },
                                set: { confirmed in
                                    if confirmed {
                                        chooseBatch(.new)
                                    } else {
                                        newBatchConfirmed = false
                                    }
                                }
                            ))
                    }
                }
                if let recipeError {
                    NutritionWarningLine(message: recipeError)
                    Button("Retry recipe lookup", action: retryPreparation)
                }
                ForEach(choice == .new ? recipeWarnings : preparation?.warnings ?? [], id: \.self) {
                    NutritionWarningLine(message: $0)
                }
                if !isLoading, let batchNutrition, batchNutrition.totals.calories.bounds == nil {
                    NutritionWarningLine(
                        message: "This recipe has no calorie total yet. You can still log the portions.")
                }
            }
            if usualFailure == usualRequest {
                Section {
                    NutritionWarningLine(
                        message:
                            "Could not load usual portions for this meal. Check the amounts before logging.")
                    Button("Retry usual portions") {
                        loadedUsualRequest = nil
                        usualFailure = nil
                        usualRetry += 1
                    }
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
                    guard canLog, let input else { return }
                    isSaving = true
                    Task { await save(input) }
                }
                .disabled(!canLog)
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
            ) { retryPreparation() }
        }
        .task(id: retry) { await loadPreparation() }
        .task(id: UsualLoad(request: usualRequest, retry: usualRetry)) {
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

    private func chooseBatch(_ selection: BatchChoice) {
        batchChoice = selection
        newBatchConfirmed = selection == .new
    }

    private func batchButton(_ title: String, selection: BatchChoice) -> some View {
        Button {
            chooseBatch(selection)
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
        let portion =
            loadedUsualRequest == usualRequest || editedPortions.contains(id)
            ? portions[id] ?? Portion() : Portion()
        let units = ["serving", "g", "oz", "batch"]
        return Group {
            TextField(
                "Amount",
                text: Binding(
                    get: { portion.quantity },
                    set: {
                        editedPortions.insert(id)
                        var next = portion
                        next.quantity = $0
                        portions[id] = next
                    }
                )
            )
            #if os(iOS)
                .keyboardType(.decimalPad)
            #endif
            Picker(
                "Unit",
                selection: Binding(
                    get: { portion.unit },
                    set: {
                        guard $0 != portion.unit else { return }
                        editedPortions.insert(id)
                        if let amount = portion.amount {
                            let old = DiaryAmount(value: amount.value, unit: amount.unit)
                            if let converted = batchNutrition?.convert(old, to: $0) ?? old.converted(to: $0) {
                                portions[id] = Portion(amount: converted)
                                return
                            }
                        }
                        var next = portion
                        next.unit = $0
                        next.quantity = ""
                        portions[id] = next
                    }
                )
            ) {
                ForEach(units.contains(portion.unit) ? units : [portion.unit] + units, id: \.self) {
                    Text(batchNutrition?.portionUnitLabel($0) ?? $0).tag($0)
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
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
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

    private var canLog: Bool {
        guard input != nil, !isLoading, !isSaving else { return false }
        if choice == .new {
            return recipeNutrition != nil && (preparationError == nil || newBatchConfirmed)
        }
        return preparation != nil
    }

    private var input: DiaryLogRecipeInput? {
        guard loadedUsualRequest == usualRequest, let wireType = effectiveSlot.wireMealType, !diners.isEmpty
        else { return nil }
        let entries = diners.compactMap { diner -> DiaryRecipePortion? in
            guard let amount = (portions[diner.id] ?? Portion()).amount else { return nil }
            return .init(ledgerPartyId: diner.id, amount: amount, confirmed: !HouseholdDay.isFuture(day))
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

    private struct UsualLoad: Equatable {
        let request: FoodPortionHistoryRequest
        let retry: Int
    }

    private var usualRequest: FoodPortionHistoryRequest {
        .init(
            subject: .recipe(.init(recipeId: recipe.id)), personIDs: availablePeople.map(\.id),
            slot: effectiveSlot)
    }

    private func loadUsualAmounts(_ request: FoodPortionHistoryRequest) async {
        guard !request.personIDs.isEmpty else { return }
        let defaults = await request.fetch(using: appModel.client)
        guard !Task.isCancelled, request == usualRequest else { return }
        for personID in request.personIDs where !editedPortions.contains(personID) {
            portions[personID] = Portion(amount: defaults?[personID])
        }
        usualFailure = defaults == nil ? request : nil
        loadedUsualRequest = request
    }

    private func retryPreparation() {
        isLoading = true
        retry += 1
    }

    private func loadPreparation() async {
        isLoading = true
        preparationError = nil
        recipeNutrition = nil
        recipeWarnings = []
        recipeError = nil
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
        async let recipeRow = client.row(EntityCatalog[.recipe], id: recipe.id)
        do {
            let next = try await loadOpenCooks(using: client, suggestion: suggestion)
            guard !Task.isCancelled else { return }
            preparations = next.preparations
            batchChoice = BatchChoice.retaining(
                batchChoice, firstAvailableID: preparations.first?.id,
                lookupIncomplete: !next.failures.isEmpty)
            if !next.failures.isEmpty {
                preparationError = next.failures.joined(separator: "\n")
            }
        } catch {
            guard !Task.isCancelled else { return }
            preparations = []
            preparationError = error.userMessage
        }

        do {
            guard let row = try await recipeRow else {
                throw IntentContext.Failure.notFound("recipe")
            }
            guard !Task.isCancelled else { return }
            recipeNutrition = BatchNutrition(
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
            recipeWarnings = RecipeSummaryModel.warningMessages(in: row.raw)
        } catch {
            guard !Task.isCancelled else { return }
            recipeError = error.userMessage
        }
    }

    private func loadOpenCooks(using client: CubbyClient, suggestion: DiaryRecipeSuggestion?) async throws
        -> (preparations: [Preparation], failures: [String])
    {
        let suggested = suggestion?.openCooks ?? []
        let hasCompleteList = suggestion?.recentPreparations != nil
        var mealIDs = suggested.map(\.mealId)
        if !hasCompleteList {
            var batches = candidates
            if batches.isEmpty, suggested.isEmpty,
                let from = NutritionFormat.shiftDay(day, by: -SharedConstants.leftoverWindowDays)
            {
                let page = try await client.list(
                    EntityCatalog[.meal], page: 1, pageSize: 100, sort: "-date",
                    filters: EntityFilterState(["from": [from], "to": [day]]))
                batches = MealHistoryExtractor.recipePreparations(from: page.items)
            }
            mealIDs += batches.filter { $0.recipeID == recipe.id }.map(\.sourceMealID)
        }

        var seenMeals: Set<String> = []
        var loaded: [Preparation] = []
        var failures: [String] = []
        for mealID in mealIDs where seenMeals.insert(mealID).inserted {
            let result: GetMealPreparationsOut
            do {
                result = try await client.mealPreparations(mealID: mealID)
            } catch {
                try Task.checkCancellation()
                let date =
                    suggested.first(where: { $0.mealId == mealID })?.cookedOn.rawValue
                    ?? candidates.first(where: { $0.sourceMealID == mealID })?.sourceMealDate
                let label =
                    date.map { "the cook from " + FoodIdentityPresentation.day($0) } ?? "a previous cook"
                failures.append("Could not load " + label + ": " + error.userMessage)
                continue
            }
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
        let sorted =
            suggested.compactMap { byID[$0.mealRecipeId] }
            + loaded.filter { !suggestedIDs.contains($0.id) }
        return (sorted, failures)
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
                caption, batch.sourceMeal.displayName, batch.cookNote.valueIfPresent ?? nil,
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
