import CubbyAppCore
import CubbyAppServices
import CubbyKit
import Foundation
import Observation

/// Unified state and write coordinator for the Diary-first Nutrition screen.
/// Uses only existing `CubbyClient` read operations and `WorkflowCommandCatalog` meal mutations
/// (`meal.saveFood`, `meal.removeFood`, `meal.duplicate`, `meal.copyRange`,
/// `meal.savePreparation`), notifying `AppModel.recordEntityMutation(keys: [.meal])` on writes.
@MainActor
@Observable
final class NutritionDiaryModel {
    enum DiaryScope: Hashable {
        case person(String)
        case both
    }

    struct FoodSearchHit: Identifiable, Hashable, Sendable {
        enum Kind: Hashable, Sendable {
            case product(id: String)
            case ingredient(id: String)
            case recipe(id: String)
            case usdaFood(
                fdcID: Int, basisUnit: String, kcalPer100: Double?, proteinPer100: Double?,
                carbsPer100: Double?, fatPer100: Double?)
        }

        let id: String
        let title: String
        let subtitle: String?
        let kind: Kind
        var usdaServingAmount: Double? = nil

        var badge: String {
            switch kind {
            case .product: "Product"
            case .ingredient: "Ingredient"
            case .recipe: "Recipe"
            case .usdaFood: "USDA"
            }
        }

        var icon: CubbyIcon {
            switch kind {
            case .product: .product
            case .ingredient: .ingredient
            case .recipe: .recipe
            case .usdaFood: .usdaFood
            }
        }
    }

    struct BarcodeMatchResult: Sendable {
        let code: String
        let existingProducts: [EntityRow]
        let upcLookup: UpcLookupOutputValue?
    }

    private(set) var day: String
    private(set) var state: TodaySectionState<MealNutritionOut> = .loading
    private(set) var isLoading = false
    private(set) var refreshError: String?
    private(set) var dayMealRows: [EntityRow] = []
    private(set) var people: [NutritionPersonOption] = []
    private(set) var recentFoods: [RecentFrequentFood] = []
    private(set) var openPreparations: [RecipePreparationCandidate] = []
    private(set) var recentMeals: [EntityRow] = []
    private(set) var isMutating = false
    private(set) var bannerMessage: String?

    // Week strip, food marks, and personalized suggestions (`diary.*`).
    private(set) var week: [DiaryWeekDaySummary] = []
    private(set) var weekStart: String?
    private(set) var weekPersonID: String?
    private(set) var weekError: String?
    private(set) var foodMarks: [DiaryFoodMarkKey: DiaryFoodMark] = [:]
    private(set) var suggestionRecipes: [DiaryRecipeSuggestion] = []
    private(set) var suggestionFoods: [DiaryFoodSuggestionItem] = []
    private(set) var suggestionCombinations: [DiaryCombinationItem] = []
    private(set) var suggestionsKey: String?
    private(set) var suggestionsError: String?
    private(set) var suggestionNutritionFacts: [String: String] = [:]
    private var requestedMarkKeys: Set<DiaryFoodMarkKey> = []

    var scope: DiaryScope = .both
    private var targets: [String: NutritionBudgetTarget] = [:]
    private var activeMemberID: String?
    private var scopeSelected = false

    let client: CubbyClient
    private let onMealMutation: () -> Void
    private(set) var generation = 0
    private var historyLoadedForDay: String?

    init(
        day: String,
        client: CubbyClient,
        onMealMutation: @escaping () -> Void
    ) {
        self.day = day
        self.client = client
        self.onMealMutation = onMealMutation
    }

    var summary: MealNutritionOut? {
        if case .loaded(let value) = state { return value }
        return nil
    }

    func target(for personID: String) -> NutritionBudgetTarget? { targets[personID] }

    var canReviewDay: Bool { activeMemberID != nil && activeMemberID == activePersonID }

    func selectScope(_ next: DiaryScope) {
        scope = next
        scopeSelected = true
        if let person = activePersonID, person != weekPersonID {
            week = []
            weekError = nil
            weekPersonID = nil
            Task { await loadWeek(generation: generation) }
        }
    }

    func setIntent(_ intent: MealIntakeIntent, food: MealNutritionFood, personID: String) async {
        guard let mealID = food.meal?.id, !isMutating else { return }
        isMutating = true
        defer { isMutating = false }
        do {
            let id: String
            switch food {
            case .recipe(let recipe):
                _ = try await client.setMealRecipePortionIntakeIntent(
                    mealRecipeID: recipe.mealRecipeId, mealID: mealID, ledgerPartyID: personID, intent: intent
                )
                onMealMutation()
                await load()
                return
            case .manual(let value): id = value.id
            case .ingredient(let value): id = value.id
            case .product(let value): id = value.id
            case .unrecognized: return
            }
            _ = try await client.setMealFoodIntakeIntent(mealID: mealID, foodEntryID: id, intent: intent)
            onMealMutation()
            await load()
        } catch { bannerMessage = error.userMessage }
    }

    var activePersonID: String? {
        switch scope {
        case .person(let id):
            if people.contains(where: { $0.id == id }) { return id }
            return people.first?.id
        case .both:
            return activeMemberID ?? people.first?.id
        }
    }

    var primaryPerson: NutritionPersonOption? {
        guard let id = activePersonID else { return people.first }
        return people.first(where: { $0.id == id }) ?? people.first
    }

    var secondaryPerson: NutritionPersonOption? {
        guard let primary = primaryPerson else { return nil }
        return people.first(where: { $0.id != primary.id })
    }

    func progress(for person: NutritionPersonOption) -> NutritionDayProgress {
        let nutritionPerson = summary?.people.first(where: { $0.id == person.id })
        return NutritionDayProgress.compute(
            personID: person.id,
            personName: person.name,
            person: nutritionPerson,
            target: target(for: person.id))
    }

    var allPeopleProgress: [NutritionDayProgress] {
        people.map { progress(for: $0) }
    }

    /// Computes live post-log budget impact for every household member receiving a portion.
    /// `replaces` names a diary entry the portion takes the place of, which is left out of the base.
    func budgetImpacts(
        portionsByPerson: [String: MacroRollup],
        replacing replaces: (MealNutritionFood) -> Bool = { _ in false }
    ) -> [BudgetImpactPreview] {
        people.compactMap { person in
            guard let portion = portionsByPerson[person.id] else { return nil }
            let foods = summary?.people.first(where: { $0.id == person.id })?.foods ?? []
            let projected = foods.filter(\.countsAsProjected)
            let kept = projected.filter { !replaces($0) }
            let isReplacing = kept.count != projected.count
            let base = isReplacing ? MacroRollup(foods: kept) : progress(for: person).projected
            return BudgetImpactPreview(
                personID: person.id, personName: person.name, portion: portion,
                isReplacing: isReplacing, resulting: base + portion, target: target(for: person.id))
        }
    }

    func clearBanner() {
        bannerMessage = nil
    }

    // MARK: - State Writes for Diary Extensions

    func applyWeek(start: String, personID: String, days: [DiaryWeekDaySummary]) {
        weekStart = start
        weekPersonID = personID
        week = days
        weekError = nil
    }

    func applyWeekFailure(start: String, personID: String, message: String) {
        if weekStart != start || weekPersonID != personID {
            week = []
        }
        weekStart = start
        weekPersonID = personID
        weekError = message
    }

    var requestedMarkKeysSnapshot: Set<DiaryFoodMarkKey> { requestedMarkKeys }

    func markRequested(_ keys: Set<DiaryFoodMarkKey>) {
        requestedMarkKeys.formUnion(keys)
    }

    func mergeMarks(_ marks: [DiaryFoodMarkKey: DiaryFoodMark]) {
        foodMarks.merge(marks) { _, new in new }
    }

    func applySuggestions(
        key: String?, foods: [DiaryFoodSuggestionItem], combinations: [DiaryCombinationItem],
        recipes: [DiaryRecipeSuggestion] = [], error: String?
    ) {
        suggestionRecipes = recipes
        suggestionsKey = key
        suggestionFoods = foods
        suggestionCombinations = combinations
        suggestionsError = error
    }

    func loadSuggestionNutritionFacts(_ foods: [DiaryFoodSuggestionItem], key: String) async {
        let pending = foods.filter { suggestionNutritionFacts[$0.key] == nil }
        await withTaskGroup(of: (String, String?).self) { group in
            for food in pending {
                guard let subject = food.draft.source.historySubject else { continue }
                group.addTask { [self] in
                    let nutrition = await catalogNutrition(for: subject)
                    return (food.key, nutrition.map { $0.facts.joined(separator: " · ") })
                }
            }
            for await (foodKey, facts) in group {
                guard !Task.isCancelled, suggestionsKey == key else { return }
                suggestionNutritionFacts[foodKey] = facts
            }
        }
    }

    func beginMutation() { isMutating = true }
    func endMutation() { isMutating = false }

    func onDiaryMutation(banner: String?) {
        onMealMutation()
        if let banner { bannerMessage = banner }
    }

    // MARK: - Loading

    func load(day newDay: String? = nil, forceHistory: Bool = false) async {
        if let newDay { day = newDay }
        generation += 1
        let currentGeneration = generation
        isLoading = true
        refreshError = nil
        let retained = summary
        let targetDay = day
        let client = client

        do {
            async let nutritionTask = client.mealNutrition(on: targetDay)
            async let mealsTask = client.list(
                EntityCatalog[.meal], page: 1, pageSize: 30, sort: "date",
                filters: EntityFilterState(["from": [targetDay], "to": [targetDay]]))
            async let statusTask = client.healthStatus(.init())
            let (nutritionOut, mealsPage, status) = try await (nutritionTask, mealsTask, statusTask)
            try Task.checkCancellation()
            guard currentGeneration == generation else { return }
            activeMemberID = status.member
            people = status.members.map { NutritionPersonOption(id: $0.id, name: $0.name) }
            state = .loaded(nutritionOut)
            dayMealRows = mealsPage.items
            ensureValidScope()
            targets = [:]
            isLoading = false
            if let start = DiaryWeekMath.weekStart(for: targetDay) {
                for person in people.sorted(by: { $0.id == activePersonID && $1.id != activePersonID }) {
                    let response = try? await client.diaryWeek(
                        .init(ledgerPartyId: person.id, from: PlainDate(rawValue: start)))
                    guard generation == currentGeneration, !Task.isCancelled else { return }
                    if let response, person.id == activePersonID {
                        applyWeek(
                            start: start, personID: person.id, days: response.days.map(Self.weekDay(from:)))
                    } else if response == nil && person.id == activePersonID {
                        applyWeekFailure(
                            start: start, personID: person.id,
                            message: "Couldn’t load this week. Pull to refresh.")
                    }
                    guard let t = response?.days.first(where: { $0.date.rawValue == targetDay })?.targets
                    else { continue }
                    targets[person.id] = NutritionBudgetTarget(t)
                }
            }
            await loadFoodMarks()

            if forceHistory || historyLoadedForDay != targetDay {
                await refreshHistory(around: targetDay, generation: currentGeneration)
            }
        } catch is CancellationError {
            // Superseded by a newer day or refresh.
        } catch {
            guard currentGeneration == generation else { return }
            let message = error.userMessage
            if let retained {
                state = .loaded(retained)
                refreshError = message
            } else {
                state = .failed(message)
            }
            isLoading = false
            Diagnostics.report(error, context: "nutrition.diary.load")
        }
    }

    private func ensureValidScope() {
        switch scope {
        case .person(let id):
            if !people.contains(where: { $0.id == id }) {
                if let active = activeMemberID,
                    people.contains(where: { $0.id == active })
                {
                    scope = .person(active)
                } else if let first = people.first {
                    scope = .person(first.id)
                } else {
                    scope = .both
                }
            }
        case .both:
            // Personal diary is the default landing when people are loaded for the first time
            // and the user has not explicitly picked a scope yet.
            if !scopeSelected,
                let preferred = activeMemberID ?? people.first?.id
            {
                scope = .person(preferred)
            }
        }
    }

    private func refreshHistory(around anchorDay: String, generation expectedGeneration: Int) async {
        guard let fromDay = NutritionFormat.shiftDay(anchorDay, by: -14) else { return }
        do {
            let page = try await client.list(
                EntityCatalog[.meal], page: 1, pageSize: 100, sort: "-date",
                filters: EntityFilterState(["from": [fromDay], "to": [anchorDay]]))
            try Task.checkCancellation()
            guard expectedGeneration == generation else { return }
            recentMeals = page.items
            recentFoods = MealHistoryExtractor.recentAndFrequentFoods(from: page.items)
            let leftoverCutoff = NutritionFormat.shiftDay(anchorDay, by: -7) ?? fromDay
            let leftoverRows = page.items.filter { row in
                (row.raw.recordValue("date")?.stringValue ?? "") >= leftoverCutoff
            }
            openPreparations = MealHistoryExtractor.recipePreparations(from: leftoverRows)
            historyLoadedForDay = anchorDay
        } catch is CancellationError {
            // Ignored.
        } catch {
            Diagnostics.report(error, context: "nutrition.diary.history")
        }
    }

    // MARK: - Meal Slot Helpers

    /// Meals on `day` belonging to a given slot, ordered by `sortOrder` / creation.
    func meals(in slot: DiaryMealSlot) -> [NutritionMeal] {
        let summaryMeals = summary?.meals ?? []
        return summaryMeals.filter { DiaryMealSlot.from(meal: $0) == slot }
    }

    /// Raw `EntityRow` meals on `day` in a given slot (includes meals with zero food entries yet).
    func mealRows(in slot: DiaryMealSlot) -> [EntityRow] {
        dayMealRows.filter { row in
            let type = row.raw.recordValue("mealType")?.stringValue
            return DiaryMealSlot.from(mealType: type) == slot
        }
    }

    /// Foods on `day` in a given slot for a specific person.
    func foods(in slot: DiaryMealSlot, for personID: String) -> [MealNutritionFood] {
        guard let person = summary?.people.first(where: { $0.id == personID }) else { return [] }
        return person.foods.filter { food in
            let foodSlot = food.meal.map(DiaryMealSlot.from(meal:)) ?? .unslotted
            return foodSlot == slot
        }
    }

    /// Finds an existing meal ID in `slot` on `day`, or creates a fresh `Meal` row via `entity.mutate`.
    func ensureMealID(
        for slot: DiaryMealSlot, on targetDay: String? = nil, mealKind: String = "cooked"
    ) async throws -> String {
        let targetDay = targetDay ?? day
        if targetDay == day {
            if let existing = mealRows(in: slot).first {
                return existing.id
            }
            if let existing = meals(in: slot).first {
                return existing.id
            }
        } else if let existing = try await previewMeals(on: targetDay).first(where: { row in
            DiaryMealSlot.from(mealType: row.raw.recordValue("mealType")?.stringValue) == slot
        }) {
            return existing.id
        }
        var body: [String: JSONValue] = [
            "date": .string(targetDay),
            "mealKind": .string(mealKind),
        ]
        if let wireType = slot.wireMealType {
            body["mealType"] = .string(wireType)
        }
        let mealID = try await client.create(EntityCatalog[.meal], body: body)
        onMealMutation()
        return mealID
    }

    // MARK: - Mutations (Existing Operations Only)

    func saveUsdaFoodEntries(
        slot: DiaryMealSlot,
        existingMealID: String?,
        editingID: String?,
        fdcID: Int,
        assignments: [(personID: String, amount: (value: Double, unit: String)?, scale: Double)],
        isEstimate: Bool
    ) async throws {
        isMutating = true
        defer { isMutating = false }

        let entries = assignments.compactMap { assignment -> JSONValue? in
            guard let amount = assignment.amount else { return nil }
            var body: [String: JSONValue] = [
                "sourceKind": .string("usda"),
                "fdcId": .number(Double(fdcID)),
                "ledgerPartyId": .string(assignment.personID),
                "amount": .object(["value": .number(amount.value), "unit": .string(amount.unit)]),
                "isEstimate": .bool(isEstimate),
            ]
            if let editingID, assignments.count == 1 {
                body["id"] = .string(editingID)
            }
            return .object(body)
        }
        try await saveBatch(entries, slot: slot, mealID: existingMealID)
    }

    /// Saves a product, ingredient, or manual food entry for one or multiple people in one flow.
    func saveFoodEntries(
        slot: DiaryMealSlot,
        existingMealID: String? = nil,
        editingID: String? = nil,
        sourceKind: String,
        productID: String? = nil,
        ingredientID: String? = nil,
        manualName: String? = nil,
        manualNutrients: [String: Double]? = nil,
        assignments: [(personID: String, amount: (value: Double, unit: String)?, scale: Double)],
        isEstimate: Bool
    ) async throws {
        isMutating = true
        defer { isMutating = false }

        var entries: [JSONValue] = []
        for assignment in assignments {
            var body: [String: JSONValue] = [
                "ledgerPartyId": .string(assignment.personID),
                "sourceKind": .string(sourceKind),
                "isEstimate": .bool(isEstimate),
            ]
            if let editingID, assignments.count == 1 {
                body["id"] = .string(editingID)
            }
            switch sourceKind {
            case "product":
                guard let productID, let amount = assignment.amount else { continue }
                body["productId"] = .string(productID)
                body["amount"] = .object([
                    "value": .number(amount.value),
                    "unit": .string(amount.unit),
                ])
            case "ingredient":
                guard let ingredientID, let amount = assignment.amount else { continue }
                body["ingredientId"] = .string(ingredientID)
                body["amount"] = .object([
                    "value": .number(amount.value),
                    "unit": .string(amount.unit),
                ])
            case "manual":
                guard let manualName, let manualNutrients else { continue }
                body["name"] = .string(manualName)
                var scaled: [String: JSONValue] = [:]
                for (key, value) in manualNutrients {
                    let adjusted = max(0, value * assignment.scale)
                    scaled[key] = .number((adjusted * 10).rounded() / 10)
                }
                body["nutrients"] = .object(scaled)
                body["amount"] = .null
                if let amount = assignment.amount {
                    body["amount"] = .object([
                        "value": .number(amount.value),
                        "unit": .string(amount.unit),
                    ])
                }
            default:
                continue
            }
            entries.append(.object(body))
        }
        try await saveBatch(entries, slot: slot, mealID: existingMealID)
    }

    func submitFoods(
        _ entries: [JSONValue], slot: DiaryMealSlot, date: String, mealID: String? = nil,
        planned: Bool = false
    ) async throws {
        if mealID == nil, let type = slot.wireMealType {
            var body: [String: JSONValue] = [
                "entries": .array(entries), "date": .string(date), "mealType": .string(type),
            ]
            if planned { body["intakeIntent"] = .string("planned") }
            _ = try await client.executeCommand(operation: "diary.log", body: .object(body))
            return
        }
        let destination: String
        if let mealID {
            destination = mealID
        } else {
            destination = try await ensureMealID(for: slot, on: date)
        }
        let foods = entries.map { entry -> JSONValue in
            var fields = entry.objectValue ?? [:]
            fields["mealId"] = .string(destination)
            if planned { fields["intakeIntent"] = .string("planned") }
            return .object(fields)
        }
        _ = try await client.executeCommand(
            operation: "meal.saveFoods", body: .object(["entries": .array(foods)]))
    }

    func saveBatch(_ entries: [JSONValue], slot: DiaryMealSlot, mealID: String?) async throws {
        try await submitFoods(entries, slot: slot, date: day, mealID: mealID)

        onMealMutation()
        await load(forceHistory: true)
    }

    func removeFood(mealID: String, entryID: String) async throws {
        isMutating = true
        defer { isMutating = false }
        let body: JSONValue = .object([
            "mealId": .string(mealID),
            "id": .string(entryID),
        ])
        _ = try await client.executeCommand(operation: "meal.removeFood", body: body)
        onMealMutation()
        await load(forceHistory: true)
    }

    /// Repeats a single meal onto `targetDay` via `meal.duplicate`.
    func repeatMeal(mealID: String, to targetDay: String) async throws {
        isMutating = true
        defer { isMutating = false }
        let body: JSONValue = .object([
            "mealId": .string(mealID),
            "date": .string(targetDay),
        ])
        _ = try await client.executeCommand(operation: "meal.duplicate", body: body)
        onMealMutation()
        bannerMessage =
            targetDay == day
            ? "Meal repeated onto this day."
            : "Meal copied to \(DatePresentation.format(day: targetDay, as: .weekdayMonthDay) ?? targetDay)."
        await load(forceHistory: true)
    }

    /// Repeats all meals from `sourceDay` onto `targetDay` via `meal.copyRange`.
    @discardableResult
    func repeatDay(from sourceDay: String, to targetDay: String) async throws -> Int {
        isMutating = true
        defer { isMutating = false }
        let body: JSONValue = .object([
            "from": .string(sourceDay),
            "to": .string(sourceDay),
            "targetFrom": .string(targetDay),
        ])
        let out = try await client.executeCommand(operation: "meal.copyRange", body: body)
        let copied = Int(out["copied"]?.doubleValue ?? 0)
        onMealMutation()
        if copied == 0 {
            bannerMessage = "No meals were recorded on that day to copy."
        } else {
            bannerMessage = "Copied \(copied) \(copied == 1 ? "meal" : "meals") as planned portions."
        }
        await load(forceHistory: true)
        return copied
    }

    /// Saves shared recipe portions or leftover portions via `meal.savePreparation`.
    func preparation(_ prep: RecipePreparationCandidate) async throws
        -> GetMealPreparationsOutPreparationsItem?
    {
        try await client.mealPreparations(mealID: prep.sourceMealID).preparations.first {
            $0.mealRecipeId == prep.mealRecipeID
        }
    }

    func savePreparationPortions(
        mealRecipeID: String,
        targetSlot: DiaryMealSlot,
        targetMealID: String? = nil,
        actualYieldGrams: Int? = nil,
        estimatedYieldGrams: Int? = nil,
        sharedGrams: Int? = nil,
        closed: Bool? = nil,
        portions: [(personID: String, amount: (value: Double, unit: String)?, confirmed: Bool?)]
    ) async throws {
        isMutating = true
        defer { isMutating = false }

        let slotType = targetMealID == nil ? targetSlot.wireMealType : nil
        let resolvedTargetMealID: String?
        if let targetMealID {
            resolvedTargetMealID = targetMealID
        } else if slotType == nil && portions.contains(where: { ($0.amount?.value ?? 0) > 0 }) {
            resolvedTargetMealID = try await ensureMealID(for: targetSlot, mealKind: "leftovers")
        } else {
            resolvedTargetMealID = nil
        }

        var changes: [JSONValue] = []
        for entry in portions {
            if let amount = entry.amount, amount.value > 0 {
                var change: [String: JSONValue] = [
                    "ledgerPartyId": .string(entry.personID),
                    "amount": .object([
                        "value": .number(amount.value),
                        "unit": .string(amount.unit),
                    ]),
                ]
                if let resolvedTargetMealID {
                    change["action"] = .string("set")
                    change["mealId"] = .string(resolvedTargetMealID)
                }
                if let confirmed = entry.confirmed { change["confirmed"] = .bool(confirmed) }
                changes.append(.object(change))
            } else if let resolvedTargetMealID {
                changes.append(
                    .object([
                        "action": .string("remove"),
                        "mealId": .string(resolvedTargetMealID),
                        "ledgerPartyId": .string(entry.personID),
                    ])
                )
            }
        }

        var body: [String: JSONValue] = [
            "mealRecipeId": .string(mealRecipeID)
        ]
        let operation: String
        if let slotType {
            operation = "diary.savePreparation"
            body["date"] = .string(day)
            body["mealType"] = .string(slotType)
            body["portions"] = .array(changes)
        } else {
            operation = "meal.savePreparation"
            body["changes"] = .array(changes)
        }
        if let actualYieldGrams, actualYieldGrams > 0 {
            body["actualYieldGrams"] = .number(Double(actualYieldGrams))
        }
        if let estimatedYieldGrams, estimatedYieldGrams > 0 {
            body["estimatedYieldGrams"] = .number(Double(estimatedYieldGrams))
        }
        if let sharedGrams, sharedGrams >= 0 {
            body["sharedGrams"] = .number(Double(sharedGrams))
        }
        if let closed {
            body["closed"] = .bool(closed)
        }
        _ = try await client.executeCommand(operation: operation, body: .object(body))
        onMealMutation()
        await load(forceHistory: true)
    }

    // MARK: - Search & Barcode Lookup (No Inventory Side Effects)

    func searchFoods(_ query: String, catalogOnly: Bool = false) async throws -> [FoodSearchHit] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [] }

        async let catalogHits = client.search(
            trimmed, kinds: catalogOnly ? [.product, .ingredient] : [.product, .ingredient, .recipe],
            limit: 20)
        async let usdaPage = try? client.list(
            EntityCatalog[.usdaFood], page: 1, pageSize: 10, sort: nil,
            filters: EntityFilterState(["nameFilter": [trimmed]]))

        let (hits, usda) = try await (catalogHits, usdaPage)
        var results: [FoodSearchHit] = []
        for hit in hits {
            guard let key = hit.key else { continue }
            let context = ([hit.subtitle].compactMap { $0 } + hit.facts)
                .filter { !$0.isEmpty }.joined(separator: " · ")
            let subtitle = context.isEmpty ? nil : context
            switch key {
            case .product:
                results.append(
                    FoodSearchHit(
                        id: "product:\(hit.id)", title: hit.title, subtitle: subtitle,
                        kind: .product(id: hit.id)))
            case .ingredient:
                results.append(
                    FoodSearchHit(
                        id: "ingredient:\(hit.id)", title: hit.title, subtitle: subtitle,
                        kind: .ingredient(id: hit.id)))
            case .recipe:
                results.append(
                    FoodSearchHit(
                        id: "recipe:\(hit.id)", title: hit.title, subtitle: subtitle,
                        kind: .recipe(id: hit.id)))
            default:
                continue
            }
        }

        for row in usda?.items ?? [] {
            guard let fdcID = Int(row.id), fdcID > 0 else { continue }
            let nutrients = row.raw["nutritionInfo"]?["nutrientsPer100"]
            let kcal = nutrients?["208"]?.doubleValue
            let protein = nutrients?["203"]?.doubleValue
            let carbs = nutrients?["205"]?.doubleValue
            let fat = nutrients?["204"]?.doubleValue
            let subtitleParts = FoodIdentityPresentation.usdaFacts(row.raw, kcalPer100: kcal)
            results.append(
                FoodSearchHit(
                    id: "usda:\(row.id)", title: row.title,
                    subtitle: subtitleParts.isEmpty
                        ? "USDA FoodData Central" : subtitleParts.joined(separator: " · "),
                    kind: .usdaFood(
                        fdcID: fdcID, basisUnit: FoodIdentityPresentation.usdaBasisUnit(row.raw),
                        kcalPer100: kcal, proteinPer100: protein, carbsPer100: carbs, fatPer100: fat),
                    usdaServingAmount: FoodIdentityPresentation.usdaServingAmount(row.raw)))
        }
        return results
    }

    func lookupBarcode(_ rawCode: String) async throws -> BarcodeMatchResult {
        let trimmed = rawCode.trimmingCharacters(in: .whitespacesAndNewlines)
        async let matching = client.products(matchingBarcode: trimmed)
        async let upc = try? client.lookupUPC(trimmed)
        return BarcodeMatchResult(code: trimmed, existingProducts: try await matching, upcLookup: await upc)
    }

    /// Creates or finds a Cubby Product by barcode without creating any inventory record.
    func findOrCreateProduct(forBarcode rawCode: String) async throws -> ProductFindOrCreateByUPCOut {
        let out = try await client.findOrCreateProduct(raw: rawCode)
        onMealMutation()
        return out
    }

    /// Fetches meals on an arbitrary date so Repeat Day can preview them before copying.
    func previewMeals(on targetDay: String) async throws -> [EntityRow] {
        try await client.list(
            EntityCatalog[.meal], page: 1, pageSize: 20, sort: "date",
            filters: EntityFilterState(["from": [targetDay], "to": [targetDay]])
        ).items
    }
}
