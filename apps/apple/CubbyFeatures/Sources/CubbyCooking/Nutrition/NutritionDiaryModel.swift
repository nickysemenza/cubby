import CubbyAppCore
import CubbyAppServices
import CubbyKit
import Foundation
import Observation

/// Unified state and write coordinator for the Diary-first Nutrition screen.
/// Uses only existing `CubbyClient` read operations and `WorkflowCommandCatalog` meal mutations
/// (`meal.saveFood`, `meal.removeFood`, `meal.addRecipe`, `meal.duplicate`, `meal.copyRange`,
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
                fdcID: String, kcalPer100g: Double?, proteinPer100g: Double?, carbsPer100g: Double?,
                fatPer100g: Double?)
        }

        let id: String
        let title: String
        let subtitle: String?
        let kind: Kind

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

    var scope: DiaryScope = .both
    private var targets: [String: NutritionBudgetTarget] = [:]
    private var activeMemberID: String?
    private var scopeSelected = false

    private let client: CubbyClient
    private let onMealMutation: () -> Void
    private var generation = 0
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

    func selectScope(_ next: DiaryScope) {
        scope = next
        scopeSelected = true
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

    /// Computes live post-log budget impact for every household member receiving a delta.
    func budgetImpacts(
        deltasByPerson: [String: (calories: Double, protein: Double, carbs: Double, fat: Double)]
    ) -> [BudgetImpactPreview] {
        people.compactMap { person in
            guard let delta = deltasByPerson[person.id] else { return nil }
            let current = progress(for: person)
            let baseKcal = current.projected.calories
            let baseProtein = current.projected.protein
            return BudgetImpactPreview(
                personID: person.id,
                personName: person.name,
                deltaCalories: delta.calories,
                deltaProtein: delta.protein,
                deltaCarbs: delta.carbs,
                deltaFat: delta.fat,
                resultingCalories: baseKcal + delta.calories,
                resultingProtein: baseProtein + delta.protein,
                target: target(for: person.id))
        }
    }

    func clearBanner() {
        bannerMessage = nil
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
            for person in people {
                let program = try? await client.coachingProgram(
                    .init(memberId: person.id, includeHistory: true))
                guard generation == currentGeneration, !Task.isCancelled else { return }
                guard
                    let days = program?.history.first(where: {
                        $0.effectiveFrom.rawValue <= targetDay
                            && ($0.effectiveTo?.rawValue ?? "9999-12-31") >= targetDay
                    })?.activeMacroTargets?.byDay, let date = HouseholdDay.date(from: targetDay)
                else { continue }
                var calendar = Calendar(identifier: .gregorian)
                calendar.timeZone = HouseholdDay.timeZone
                let macros = [days.sun, days.mon, days.tue, days.wed, days.thu, days.fri, days.sat][
                    calendar.component(.weekday, from: date) - 1]
                targets[person.id] = NutritionBudgetTarget(
                    calories: Double(macros.kcal), protein: Double(macros.proteinG),
                    carbs: Double(macros.carbsG), fat: Double(macros.fatG))
            }
            isLoading = false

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
    func ensureMealID(for slot: DiaryMealSlot, mealKind: String = "cooked") async throws -> String {
        if let existing = mealRows(in: slot).first {
            return existing.id
        }
        if let existing = meals(in: slot).first {
            return existing.id
        }
        var body: [String: JSONValue] = [
            "date": .string(day),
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

        let mealID: String
        if let existingMealID {
            mealID = existingMealID
        } else {
            mealID = try await ensureMealID(for: slot)
        }

        var entries: [JSONValue] = []
        for assignment in assignments {
            var body: [String: JSONValue] = [
                "mealId": .string(mealID),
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
        try await saveBatch(entries)
    }

    func saveBatch(_ entries: [JSONValue]) async throws {
        _ = try await client.executeCommand(
            operation: "meal.saveFoods", body: .object(["entries": .array(entries)]))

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

    /// Adds a recipe to a meal via `meal.addRecipe` and returns the created `mealRecipeId`.
    func addRecipeToMeal(
        slot: DiaryMealSlot,
        existingMealID: String? = nil,
        recipeID: String,
        scale: Double = 1,
        estimatedYieldGrams: Int? = nil
    ) async throws -> (mealID: String, mealRecipeID: String?) {
        isMutating = true
        defer { isMutating = false }
        let mealID: String
        if let existingMealID {
            mealID = existingMealID
        } else {
            mealID = try await ensureMealID(for: slot)
        }

        let beforeIDs = Set(
            dayMealRows
                .first(where: { $0.id == mealID })?
                .raw["recipes"]?.arrayValue?
                .compactMap { $0["id"]?.stringValue } ?? []
        )
        var body: [String: JSONValue] = [
            "mealId": .string(mealID),
            "recipeId": .string(recipeID),
            "scale": .number(scale),
        ]
        if let estimatedYieldGrams, estimatedYieldGrams > 0 {
            body["estimatedYieldGrams"] = .number(Double(estimatedYieldGrams))
        }
        let result = try await client.executeCommand(operation: "meal.addRecipe", body: .object(body))
        let newMealRecipeID = result["recipes"]?.arrayValue?
            .compactMap { item -> String? in
                guard let id = item["id"]?.stringValue,
                    !beforeIDs.contains(id),
                    item["recipeId"]?.stringValue == recipeID
                        || item["recipe"]?["id"]?.stringValue == recipeID
                else { return nil }
                return id
            }
            .last
        onMealMutation()
        await load(forceHistory: true)
        return (mealID, newMealRecipeID)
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

        let resolvedTargetMealID: String
        if let targetMealID {
            resolvedTargetMealID = targetMealID
        } else {
            resolvedTargetMealID = try await ensureMealID(for: targetSlot, mealKind: "leftovers")
        }

        var changes: [JSONValue] = []
        for entry in portions {
            if let amount = entry.amount, amount.value > 0 {
                var change: [String: JSONValue] = [
                    "action": .string("set"),
                    "mealId": .string(resolvedTargetMealID),
                    "ledgerPartyId": .string(entry.personID),
                    "amount": .object([
                        "value": .number(amount.value),
                        "unit": .string(amount.unit),
                    ]),
                ]
                if let confirmed = entry.confirmed { change["confirmed"] = .bool(confirmed) }
                changes.append(.object(change))
            } else {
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
            "changes": .array(changes),
        ]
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
        _ = try await client.executeCommand(operation: "meal.savePreparation", body: .object(body))
        onMealMutation()
        await load(forceHistory: true)
    }

    // MARK: - Search & Barcode Lookup (No Inventory Side Effects)

    func searchFoods(_ query: String) async throws -> [FoodSearchHit] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [] }

        async let catalogHits = client.search(
            trimmed, kinds: [.product, .ingredient, .recipe], limit: 20)
        async let usdaPage = try? client.list(
            EntityCatalog[.usdaFood], page: 1, pageSize: 10, sort: nil,
            filters: EntityFilterState(["nameFilter": [trimmed]]))

        let (hits, usda) = try await (catalogHits, usdaPage)
        var results: [FoodSearchHit] = []
        for hit in hits {
            guard let key = hit.key else { continue }
            switch key {
            case .product:
                results.append(
                    FoodSearchHit(
                        id: "product:\(hit.id)", title: hit.title, subtitle: hit.context,
                        kind: .product(id: hit.id)))
            case .ingredient:
                results.append(
                    FoodSearchHit(
                        id: "ingredient:\(hit.id)", title: hit.title, subtitle: hit.context,
                        kind: .ingredient(id: hit.id)))
            case .recipe:
                results.append(
                    FoodSearchHit(
                        id: "recipe:\(hit.id)", title: hit.title, subtitle: hit.context,
                        kind: .recipe(id: hit.id)))
            default:
                continue
            }
        }

        for row in usda?.items ?? [] {
            let nutrients = row.raw["nutritionInfo"]?["nutrientsPer100"]
            let kcal = nutrients?["208"]?.doubleValue
            let protein = nutrients?["203"]?.doubleValue
            let carbs = nutrients?["205"]?.doubleValue
            let fat = nutrients?["204"]?.doubleValue
            var subtitleParts: [String] = []
            if let brand = row.raw["foodInfo"]?["brand_owner"]?.stringValue, !brand.isEmpty {
                subtitleParts.append(brand)
            }
            if let kcal {
                subtitleParts.append("\(NutritionFormat.kcal(kcal)) kcal / 100 g")
            }
            results.append(
                FoodSearchHit(
                    id: "usda:\(row.id)", title: row.title,
                    subtitle: subtitleParts.isEmpty
                        ? "USDA FoodData Central" : subtitleParts.joined(separator: " · "),
                    kind: .usdaFood(
                        fdcID: row.id, kcalPer100g: kcal, proteinPer100g: protein,
                        carbsPer100g: carbs, fatPer100g: fat)))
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
