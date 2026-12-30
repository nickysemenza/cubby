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
    /// Cooked batches older than this are not offered as leftovers.
    static let leftoverWindowDays = 7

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
        var usdaPortions: [RecipeScaling.FoodPortionOption] = []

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
    let summaryLoad = RetainedLoad<MealNutritionOut>(context: "nutrition.diary.load")
    private(set) var dayMealRows: [EntityRow] = []
    private(set) var people: [NutritionPersonOption] = []
    private(set) var recentFoods: [RecentFrequentFood] = []
    private(set) var openPreparations: [RecipePreparationCandidate] = []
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
    private var loadedMarkKeys: Set<DiaryFoodMarkKey> = []
    private var loadingMarkKeys: Set<DiaryFoodMarkKey> = []

    var scope: DiaryScope = .both
    private var targets: [String: NutritionBudgetTarget] = [:]
    private(set) var targetError: String?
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

    var summary: MealNutritionOut? { summaryLoad.value }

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

    /// The least calories that could remain without the diary entries a new portion replaces. Nil
    /// without a target or when the day's calories are estimated, incomplete or out of date.
    func remainingCalories(
        for person: NutritionPersonOption, replacing replaces: (MealNutritionFood) -> Bool
    ) -> Double? {
        guard let summary else { return nil }
        let foods = summary.people.first(where: { $0.id == person.id })?.foods ?? []
        return Self.remainingCalories(foods: foods, target: target(for: person.id), replacing: replaces)
    }

    static func remainingCalories(
        foods: [MealNutritionFood], target: NutritionBudgetTarget?,
        replacing replaces: (MealNutritionFood) -> Bool
    ) -> Double? {
        let kept = foods.filter { $0.countsAsProjected && !replaces($0) }
        let intake = MacroRollup(foods: kept)
        guard !intake.hasEstimates, !kept.contains(where: { $0.totals?.stale == true }) else { return nil }
        return DiaryNutrient.calories.goal(in: target).flatMap {
            GoalProgress(intake: intake.calories, goal: $0).supportedRemaining?.lower
        }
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

    func beginLoadingMarks(_ keys: Set<DiaryFoodMarkKey>) -> Set<DiaryFoodMarkKey> {
        let pending = keys.subtracting(loadedMarkKeys).subtracting(loadingMarkKeys)
        loadingMarkKeys.formUnion(pending)
        return pending
    }

    func endLoadingMarks(_ keys: Set<DiaryFoodMarkKey>) {
        loadingMarkKeys.subtract(keys)
    }

    func mergeMarks(_ marks: [DiaryFoodMarkKey: DiaryFoodMark], for keys: [DiaryFoodMarkKey]) {
        loadedMarkKeys.formUnion(keys)
        foodMarks.merge(marks) { _, new in new }
    }

    func applyRecentFoods(_ foods: [RecentFrequentFood]) { recentFoods = foods }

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
        if let newDay, newDay != day {
            day = newDay
            summaryLoad.reset()
            dayMealRows = []
            targets = [:]
            targetError = nil
            weekError = nil
            openPreparations = []
            historyLoadedForDay = nil
        }
        generation += 1
        let currentGeneration = generation
        let targetDay = day
        let client = client
        let loaded = await summaryLoad.refresh { [self] in
            async let nutritionTask = client.mealNutrition(on: targetDay)
            async let mealsTask = client.list(
                EntityCatalog[.meal], page: 1, pageSize: 30, sort: "date",
                filters: EntityFilterState(["from": [targetDay], "to": [targetDay]]))
            async let statusTask = client.healthStatus(.init())
            let (nutritionOut, mealsPage, status) = try await (nutritionTask, mealsTask, statusTask)
            try Task.checkCancellation()
            guard generation == currentGeneration else { throw CancellationError() }
            activeMemberID = status.member
            people = status.members.map { NutritionPersonOption(id: $0.id, name: $0.name) }
            dayMealRows = mealsPage.items
            ensureValidScope()
            targets = targets.filter { id, _ in people.contains { $0.id == id } }
            return nutritionOut
        }
        guard loaded, generation == currentGeneration, !Task.isCancelled else { return }
        if let start = DiaryWeekMath.weekStart(for: targetDay) {
            var failedTargets = false
            for person in people.sorted(by: { $0.id == activePersonID && $1.id != activePersonID }) {
                do {
                    let response = try await client.diaryWeek(
                        .init(ledgerPartyId: person.id, from: PlainDate(rawValue: start)))
                    guard generation == currentGeneration, !Task.isCancelled else { return }
                    if person.id == activePersonID {
                        applyWeek(
                            start: start, personID: person.id, days: response.days.map(Self.weekDay(from:)))
                    }
                    let dayTargets = response.days.first { $0.date.rawValue == targetDay }?.targets
                    targets[person.id] = dayTargets.map(NutritionBudgetTarget.init)
                } catch {
                    guard generation == currentGeneration, !Task.isCancelled, !error.isCancellation
                    else { return }
                    failedTargets = true
                    Diagnostics.report(error, context: "nutrition.diary.week")
                    if person.id == activePersonID {
                        applyWeekFailure(start: start, personID: person.id, message: error.userMessage)
                    }
                }
            }
            targetError = failedTargets ? "Couldn’t refresh all nutrition targets." : nil
        }
        await loadFoodMarks()

        if forceHistory || historyLoadedForDay != targetDay {
            await refreshHistory(around: targetDay, generation: currentGeneration)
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
            let leftoverCutoff = NutritionFormat.shiftDay(anchorDay, by: -Self.leftoverWindowDays) ?? fromDay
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

    func saveFoodDraft(
        _ draft: DiaryLogDraft,
        slot: DiaryMealSlot,
        existingMealID: String?,
        editingID: String? = nil,
        assignments: [DiaryLogDraft.Assignment]
    ) async throws {
        isMutating = true
        defer { isMutating = false }

        let entries = try draft.entries(for: assignments, editingID: editingID)
        try await saveBatch(entries, slot: slot, mealID: existingMealID, logged: editingID == nil)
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
        try await saveBatch(entries, slot: slot, mealID: existingMealID, logged: editingID == nil)
    }

    func submitFoods(
        _ entries: [JSONValue], slot: DiaryMealSlot, date: String, mealID: String? = nil,
        planned: Bool = false, logged: Bool = false
    ) async throws {
        let intakeIntent: JSONValue? =
            if planned || (logged && HouseholdDay.isFuture(date)) {
                .string("planned")
            } else if logged {
                .string("logged")
            } else {
                nil
            }
        if mealID == nil, let type = slot.wireMealType {
            var body: [String: JSONValue] = [
                "entries": .array(entries), "date": .string(date), "mealType": .string(type),
            ]
            body["intakeIntent"] = intakeIntent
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
            if let intakeIntent { fields["intakeIntent"] = intakeIntent }
            return .object(fields)
        }
        _ = try await client.executeCommand(
            operation: "meal.saveFoods", body: .object(["entries": .array(foods)]))
    }

    func saveBatch(_ entries: [JSONValue], slot: DiaryMealSlot, mealID: String?, logged: Bool = false)
        async throws
    {
        try await submitFoods(entries, slot: slot, date: day, mealID: mealID, logged: logged)

        onMealMutation()
        await load(forceHistory: true)
    }

    /// Copies meals as plans appended to the target days; nothing is logged. Returns how many.
    /// With nothing to copy, the diary is unchanged and the caller explains why.
    @discardableResult
    func repeatMeals(_ command: MealRepeat) async throws -> Int {
        isMutating = true
        defer { isMutating = false }
        let out = try await client.executeCommand(operation: command.operation, body: command.body)
        let copied = command.copiedCount(in: out)
        guard copied > 0 else { return 0 }
        onMealMutation()
        bannerMessage = command.feedback(copied: copied)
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
        expectedRevision: String,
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
            "mealRecipeId": .string(mealRecipeID),
            "expectedRevision": .string(expectedRevision),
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
        async let usdaPage: ListPage<EntityRow>? =
            catalogOnly
            ? nil
            : try? client.list(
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
            let basis = FoodIdentityPresentation.usdaBasis(row.raw)
            let nutrients = FoodIdentityPresentation.usdaNutrients(row.raw)
            let subtitleParts = FoodIdentityPresentation.usdaFacts(
                row.raw, kcalPer100: nutrients["kcal"], resolved: basis)
            results.append(
                FoodSearchHit(
                    id: "usda:\(row.id)", title: row.title,
                    subtitle: subtitleParts.isEmpty
                        ? "USDA FoodData Central" : subtitleParts.joined(separator: " · "),
                    kind: .usdaFood(
                        fdcID: fdcID, basisUnit: basis.unit,
                        kcalPer100: nutrients["kcal"], proteinPer100: nutrients["protein"],
                        carbsPer100: nutrients["carbs"], fatPer100: nutrients["fat"]),
                    usdaServingAmount: basis.serving,
                    usdaPortions: basis.unit == "g" ? basis.options : []))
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
        let filters = EntityFilterState(["from": [targetDay], "to": [targetDay]])
        var page = 1
        var meals: [EntityRow] = []
        var seen: Set<String> = []
        while true {
            try Task.checkCancellation()
            let result = try await client.list(
                EntityCatalog[.meal], page: page, pageSize: 20, sort: "date", filters: filters)
            meals.append(contentsOf: result.items.filter { seen.insert($0.id).inserted })
            guard result.meta.hasNextPage else { return meals }
            page += 1
        }
    }
}
