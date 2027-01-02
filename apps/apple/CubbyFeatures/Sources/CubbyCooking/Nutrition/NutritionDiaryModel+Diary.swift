import CubbyAppCore
import CubbyAppServices
import CubbyKit
import Foundation

/// Week strip, food marks, suggestions, moves, batch copies, and day reviews over the typed
/// `diary.*` and `coaching.*DayReview` operations.
extension NutritionDiaryModel {
    // MARK: - Week

    /// Seven days around `day` for the person being viewed, with stored day reviews and targets.
    func loadWeek(generation expected: Int) async {
        guard let personID = activePersonID,
            let start = DiaryWeekMath.weekStart(for: day)
        else { return }
        do {
            let out = try await client.diaryWeek(
                DiaryWeekInput(ledgerPartyId: personID, from: PlainDate(rawValue: start)))
            guard personID == activePersonID, expected == generation, !Task.isCancelled else { return }
            applyWeek(start: start, personID: personID, days: out.days.map(Self.weekDay(from:)))
        } catch is CancellationError {
            // Superseded.
        } catch {
            guard personID == activePersonID, expected == generation else { return }
            applyWeekFailure(start: start, personID: personID, message: error.userMessage)
            Diagnostics.report(error, context: "nutrition.diary.week")
        }
    }

    func weekDay(_ date: String) -> DiaryWeekDaySummary? {
        guard activePersonID == weekPersonID else { return nil }
        return week.first(where: { $0.date == date })
    }

    /// The selected day's summary for the person being viewed.
    var selectedWeekDay: DiaryWeekDaySummary? { weekDay(day) }

    /// Calorie target for one strip day: only the program active on that date.
    func stripCalorieTarget(for date: String) -> Double? {
        if let kcal = weekDay(date)?.targetKcal, kcal > 0 { return kcal }
        return nil
    }

    static func weekDay(from day: DiaryWeekDay) -> DiaryWeekDaySummary {
        let status: DiaryWeekDaySummary.Status =
            switch day.status {
            case .planned: .planned
            case .logged: .logged
            case .partial: .partial
            default: .empty
            }
        // With nothing eaten there is no contribution, rather than a missing one.
        var actual = MacroRollup()
        if day.eaten > 0 {
            actual.calories = MeasuredAmount(day.nutrition.kcal)
            actual.protein = MeasuredAmount(day.nutrition.protein)
            actual.carbs = MeasuredAmount(day.nutrition.carbs)
            actual.fat = MeasuredAmount(day.nutrition.fat)
            actual.fiber = MeasuredAmount(day.nutrition.fiber)
            actual.hasEstimates = day.hasEstimates
            actual.entryCount = day.eaten
        }
        var projected = MacroRollup()
        if day.eaten + day.planned > 0 {
            projected.calories = MeasuredAmount(day.projectedNutrition.kcal)
            projected.protein = MeasuredAmount(day.projectedNutrition.protein)
            projected.carbs = MeasuredAmount(day.projectedNutrition.carbs)
            projected.fat = MeasuredAmount(day.projectedNutrition.fat)
            projected.fiber = MeasuredAmount(day.projectedNutrition.fiber)
            projected.hasEstimates = day.projectedHasEstimates
            projected.entryCount = day.eaten + day.planned
        }
        return DiaryWeekDaySummary(
            date: day.date.rawValue, status: status, entries: day.entries, eaten: day.eaten,
            planned: day.planned, skipped: day.skipped, actual: actual, projected: projected,
            review: day.review?.completeness, reviewNote: day.review?.note,
            target: day.targets.map(NutritionBudgetTarget.init), recordState: day.recordState,
            nutrients: day.nutrients ?? [], certainNutrition: day.certainNutrition,
            actualGapCount: day.contributors?.actual.gapCount,
            projectedGapCount: day.contributors?.projected.gapCount)
    }

    // MARK: - Day review

    /// Stores the viewed person's completeness review for `day` (`coaching.saveDayReview`).
    func saveDayReview(_ completeness: DayCompletenessReview, note: String?) async throws {
        guard canReviewDay, let personID = activePersonID else { return }
        let trimmed = note?.trimmingCharacters(in: .whitespacesAndNewlines)
        _ = try await client.saveCoachingDayReview(
            SaveCoachingDayReviewInput(
                memberId: personID, date: PlainDate(rawValue: day), completeness: completeness,
                note: .value(trimmed?.isEmpty == false ? trimmed : nil)))
        onDiaryMutation(banner: "Day marked \(CoachingFormat.reviewOptionLabel(completeness).lowercased()).")
        await loadWeek(generation: generation)
    }

    /// Removes the stored review so the day's completeness is inferred again.
    func clearDayReview() async throws {
        guard canReviewDay, let personID = activePersonID else { return }
        _ = try await client.clearCoachingDayReview(
            ClearCoachingDayReviewInput(memberId: personID, date: PlainDate(rawValue: day)))
        onDiaryMutation(banner: "Day review cleared.")
        await loadWeek(generation: generation)
    }

    // MARK: - Food marks

    /// Loads covers and emoji for every product, ingredient, and recipe on the day in one read per kind.
    func loadFoodMarks(extra: [DiaryFoodMarkKey] = []) async {
        var keys = Set(extra)
        for person in summary?.people ?? [] {
            for food in person.foods {
                if let key = food.markKey { keys.insert(key) }
            }
        }
        let missing = beginLoadingMarks(keys)
        guard !missing.isEmpty else { return }
        defer { endLoadingMarks(missing) }
        let grouped = Dictionary(grouping: missing, by: \.entity)
        for (entity, entityKeys) in grouped {
            guard !Task.isCancelled else { return }
            let descriptor = EntityCatalog[entity]
            let fields = ["displayCover", descriptor.recordEmojiField].compactMap { $0 }
            do {
                let rows = try await client.rows(
                    descriptor, ids: entityKeys.map(\.id), fields: fields)
                var marks: [DiaryFoodMarkKey: DiaryFoodMark] = [:]
                for row in rows {
                    marks[DiaryFoodMarkKey(entity: entity, id: row.id)] = DiaryFoodMark(
                        imageURL: row.imageURL, emoji: descriptor.recordEmoji(in: row))
                }
                try Task.checkCancellation()
                mergeMarks(marks, for: entityKeys)
            } catch  where Task.isCancelled || error.isCancellation {
                return
            } catch {
                Diagnostics.report(error, context: "nutrition.diary.marks")
            }
        }
    }

    func mark(for key: DiaryFoodMarkKey?) -> DiaryFoodMark? {
        key.flatMap { foodMarks[$0] }
    }

    // MARK: - Suggestions

    /// Personalized foods and combinations for `slot` on the selected day.
    func loadSuggestions(slot: DiaryMealSlot, personID: String) async {
        guard let mealType = slot.wireMealType else {
            applySuggestions(key: nil, foods: [], combinations: [], error: nil)
            return
        }
        let typed = MealType(rawValue: mealType)
        let key = "\(personID)|\(mealType)|\(day)"
        do {
            let out = try await client.diarySuggestions(
                DiarySuggestionsInput(
                    ledgerPartyId: personID, mealType: typed, date: PlainDate(rawValue: day), limit: 12))
            guard !Task.isCancelled else { return }
            let foods = out.foods.compactMap(Self.suggestion(from:))
            let combinations = out.combinations.compactMap(Self.combination(from:))
            applySuggestions(
                key: key, foods: foods, combinations: combinations, recipes: out.recipeSuggestions,
                error: nil)
            let markKeys =
                foods.compactMap(\.draft.markKey)
                + combinations.flatMap { $0.drafts.compactMap(\.markKey) }
            async let marks: Void = loadFoodMarks(extra: markKeys)
            await loadSuggestionNutritionFacts(foods, key: key)
            await marks
        } catch is CancellationError {
            // Superseded.
        } catch  where !Task.isCancelled {
            Diagnostics.report(error, context: "nutrition.diary.suggestions")
            applySuggestions(key: key, foods: [], combinations: [], error: error.userMessage)
        } catch { return }
    }

    /// Foods the household logs often, with `personID`'s own portions first (`diary.recentFoods`).
    func loadRecentFoods(personID: String) async {
        do {
            let out = try await client.diaryRecentFoods(
                DiaryRecentFoodsInput(ledgerPartyId: personID, date: PlainDate(rawValue: day)))
            guard !Task.isCancelled else { return }
            applyRecentFoods(out.frequent.compactMap(RecentFrequentFood.init))
        } catch is CancellationError {
            // Superseded.
        } catch  where !Task.isCancelled {
            Diagnostics.report(error, context: "nutrition.diary.recentFoods")
        } catch { return }
    }

    private static func suggestion(from item: DiaryFoodSuggestion) -> DiaryFoodSuggestionItem? {
        guard let draft = draft(from: item.draft, key: item.key, name: item.name) else { return nil }
        return DiaryFoodSuggestionItem(
            key: item.key, name: item.name,
            usualAmount: item.usualAmount.map { DiaryAmount(value: $0.value, unit: $0.unit) },
            timesLogged: item.timesLogged, timesInMealType: item.timesInMealType,
            lastLoggedOn: item.lastLoggedOn.rawValue,
            onHand: item.inventory?.onHand,
            draft: draft)
    }

    private static func combination(from item: DiaryCombinationSuggestion) -> DiaryCombinationItem? {
        let drafts = zip(item.foods, item.drafts).compactMap { food, draft in
            Self.draft(from: draft, key: "\(item.key)|\(food.key)", name: food.name)
        }
        guard drafts.count >= 2 else { return nil }
        return DiaryCombinationItem(
            key: item.key, name: item.name, timesLogged: item.timesLogged, drafts: drafts)
    }

    private static func draft(from draft: DiaryFoodDraft, key: String, name: String) -> DiaryLogDraft? {
        switch draft {
        case .product(let value):
            return DiaryLogDraft(
                id: key, name: name, source: .product(id: value.productId.rawValue),
                personID: value.ledgerPartyId,
                amount: DiaryAmount(value: value.amount.value, unit: value.amount.unit),
                isEstimate: value.isEstimate)
        case .ingredient(let value):
            return DiaryLogDraft(
                id: key, name: name, source: .ingredient(id: value.ingredientId),
                personID: value.ledgerPartyId,
                amount: DiaryAmount(value: value.amount.value, unit: value.amount.unit),
                isEstimate: value.isEstimate)
        case .manual(let value):
            return DiaryLogDraft(
                id: key, name: value.name, source: .manual(nutrients: value.nutrients),
                personID: value.ledgerPartyId,
                amount: value.amount.map { DiaryAmount(value: $0.value, unit: $0.unit) },
                isEstimate: value.isEstimate, fdcID: value.fdcId, portionDescription: value.portionDescription
            )
        default:
            return nil
        }
    }

    // MARK: - Move, copy, delete

    struct InterruptedMove: LocalizedError {
        let movedCount: Int
        let destinationID: String?
        let underlying: any Error

        var errorDescription: String? { underlying.userMessage }

        var outcomeNeedsVerification: Bool {
            if underlying is UnmovableEntry { return false }
            guard let response = underlying as? CubbyAPIError, response.detail != nil else { return true }
            return response.status >= 500 && !response.isServerAdvisedRetry
        }
    }

    private struct UnmovableEntry: LocalizedError {
        var errorDescription: String? { "This entry has no movable source." }
    }

    /// Moves diary lines to `slot` on `targetDay`, keeping amounts and intake intent (`diary.move`).
    func moveEntries(
        _ entries: [DiaryEntrySelection], to targetDay: String, slot: DiaryMealSlot, targetMealID: String?
    ) async throws {
        guard let wireType = slot.wireMealType else { return }
        let mealType = MealType(rawValue: wireType)
        beginMutation()
        defer { endMutation() }
        var moved = 0
        var destinationID = targetMealID
        do {
            for selection in entries {
                try Task.checkCancellation()
                guard let mealID = selection.food.meal?.id else {
                    throw UnmovableEntry()
                }
                let entry: DiaryEntryRef
                switch selection.food {
                case .recipe(let r):
                    entry = .recipePortion(
                        .init(mealRecipeId: r.mealRecipeId, mealId: mealID, ledgerPartyId: selection.personID)
                    )
                default:
                    guard let id = selection.food.foodEntryID else {
                        throw UnmovableEntry()
                    }
                    entry = .food(.init(mealId: mealID, id: id))
                }
                let result = try await client.moveDiaryEntry(
                    DiaryMoveInput(
                        entry: entry, date: PlainDate(rawValue: targetDay), mealType: mealType,
                        targetMealId: destinationID))
                destinationID = result.toMealId
                moved += 1
            }
        } catch {
            let interruption = InterruptedMove(
                movedCount: moved, destinationID: destinationID, underlying: error)
            if moved > 0 {
                onDiaryMutation(
                    banner:
                        "Moved \(moved) of \(entries.count) entries. Check the remaining entries before retrying."
                )
            }
            if moved > 0 || interruption.outcomeNeedsVerification { await load(forceHistory: true) }
            throw interruption
        }
        onDiaryMutation(
            banner: moved == 1
                ? "Moved to \(Self.destination(slot: slot, day: targetDay, from: day))."
                : "Moved \(moved) entries to \(Self.destination(slot: slot, day: targetDay, from: day)).")
        await load(forceHistory: true)
    }

    /// Logs drafts into `slot` on `targetDay` in one `diary.log` batch.
    func saveDrafts(
        _ drafts: [DiaryLogDraft], originals: [String: DiaryAmount] = [:], to targetDay: String,
        slot: DiaryMealSlot, planned: Bool, targetMealID: String?, banner: String? = nil
    ) async throws {
        let ready = drafts.filter(\.isComplete)
        guard !ready.isEmpty else { return }
        beginMutation()
        defer { endMutation() }
        let entries = ready.map { $0.entry(originalAmount: originals[$0.id]) }
        try await submitFoods(
            entries, slot: slot, date: targetDay, mealID: targetMealID, planned: planned, logged: !planned)
        onDiaryMutation(
            banner: banner ?? (planned ? "Copied as planned." : nil)
                ?? (ready.count == 1
                    ? "Logged to \(Self.destination(slot: slot, day: targetDay, from: day))."
                    : "Logged \(ready.count) foods to \(Self.destination(slot: slot, day: targetDay, from: day)).")
        )
        await load(forceHistory: true)
    }

    /// Removes direct food entries; recipe portions are removed through their preparation.
    func removeEntries(_ entries: [DiaryEntrySelection]) async throws {
        beginMutation()
        defer { endMutation() }
        var removed = 0
        do {
            for selection in entries {
                if case .recipe(let r) = selection.food {
                    _ = try await client.executeCommand(
                        operation: "meal.savePreparation",
                        body: .object([
                            "mealRecipeId": .string(r.mealRecipeId),
                            "changes": .array([
                                .object([
                                    "action": .string("remove"),
                                    "mealId": .string(r.meal.id),
                                    "ledgerPartyId": .string(selection.personID),
                                ])
                            ]),
                        ]))
                    removed += 1
                    continue
                }
                guard let mealID = selection.food.meal?.id, let id = selection.food.foodEntryID else {
                    continue
                }
                _ = try await client.executeCommand(
                    operation: "meal.removeFood",
                    body: .object(["mealId": .string(mealID), "id": .string(id)]))
                removed += 1
            }
        } catch {
            if removed > 0 {
                onDiaryMutation(
                    banner:
                        "Removed \(removed) of \(entries.count) entries. Check the remaining entries before retrying."
                )
                await load(forceHistory: true)
            }
            throw error
        }
        onDiaryMutation(banner: removed == 1 ? "Removed 1 entry." : "Removed \(removed) entries.")
        await load(forceHistory: true)
    }

    static func destination(slot: DiaryMealSlot, day target: String, from current: String) -> String {
        if target == current { return slot.title.lowercased() }
        let date = DatePresentation.format(day: target, as: .weekdayMonthDay) ?? target
        return "\(slot.title.lowercased()), \(date)"
    }
}

extension NutritionBudgetTarget {
    /// A macro the program leaves unset is stored as zero, which reads as "no goal".
    init(_ targets: DiaryTargets) {
        self.init(
            calories: targets.kcal, protein: targets.protein ?? 0, carbs: targets.carbs ?? 0,
            fat: targets.fat ?? 0)
    }
}

extension RecentFrequentFood {
    /// Nil for recipes, which are logged from their own suggestions, and for unknown sources.
    init?(_ food: DiaryRecentFood) {
        let source: Source
        var fdcID: Int?
        var portionDescription: String?
        switch food.source {
        case .product(let value): source = .product(id: value.productId.rawValue)
        case .ingredient(let value): source = .ingredient(id: value.ingredientId)
        case .manual(let value):
            source = .manual(nutrients: value.nutrients)
            fdcID = value.fdcId
            portionDescription = value.portionDescription
        case .recipe, .unrecognized: return nil
        }
        self.init(
            id: food.key, name: food.name, source: source, fdcID: fdcID,
            portionDescription: portionDescription,
            lastAmount: food.amount.map { ($0.value, $0.unit) }, lastEaterID: food.amountLoggedBy,
            count: food.timesLogged, lastDate: food.lastLoggedOn.rawValue, isEstimate: food.isEstimate)
    }
}
