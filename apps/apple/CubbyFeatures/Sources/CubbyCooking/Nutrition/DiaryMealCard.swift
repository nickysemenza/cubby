import CubbyDesignSystem
import CubbyKit
import CubbyRecordWorkflows
import Foundation

extension MealNutritionFood {
    /// What this portion cost, with both ends and any missing prices kept.
    var cost: MeasuredAmount { totals.map { MeasuredAmount($0.cost) } ?? .missing }
}

/// One person's share of a meal: nutrients and cost over the same entries.
struct DiaryShare {
    let nutrition: MacroRollup
    let cost: MeasuredAmount

    /// Skipped entries count toward neither.
    init(foods: some Sequence<MealNutritionFood>) {
        let counted = foods.filter(\.countsAsProjected)
        nutrition = MacroRollup(foods: counted)
        cost = counted.reduce(.empty) { $0 + $1.cost }
    }

    /// Nil when no price is known, so a row never leads with a dash.
    var costLabel: String? {
        guard nutrition.entryCount > 0, cost.bounds != nil || cost.hasPending else { return nil }
        return MeasuredText.label(cost, style: .currency)
    }

    var spoken: String {
        let price =
            costLabel == nil ? "cost not known" : "cost \(MeasuredText.spoken(cost, style: .currency))"
        return "\(nutrition.spokenSummary()), \(price)"
    }
}

/// The same food across the people who ate it, so a shared dish is named once.
struct DiaryFoodGroup: Identifiable {
    let id: String
    let entries: [DiaryEntrySelection]

    static func groups(_ entries: [DiaryEntrySelection]) -> [DiaryFoodGroup] {
        var order: [String] = []
        var grouped: [String: [DiaryEntrySelection]] = [:]
        for entry in entries {
            let key = key(entry)
            if grouped[key] == nil { order.append(key) }
            grouped[key, default: []].append(entry)
        }
        return order.map { DiaryFoodGroup(id: $0, entries: grouped[$0] ?? []) }
    }

    private static func key(_ entry: DiaryEntrySelection) -> String {
        switch entry.food {
        case .recipe(let food): "recipe:\(food.mealRecipeId)"
        case .product(let food): "product:\(food.productId.rawValue)"
        case .ingredient(let food): "ingredient:\(food.ingredientId)"
        case .manual(let food): "manual:\(food.name.lowercased())"
        case .unrecognized: entry.id
        }
    }
}

/// One meal on the diary: its photos, the entries of the people in view, and what is still unassigned.
struct DiaryMealCard: Identifiable {
    struct UnportionedRecipe: Identifiable {
        let id: String
        let name: String
    }

    let id: String
    /// Nil only for entries whose meal this build cannot read.
    let mealID: String?
    let slot: DiaryMealSlot
    /// The meal's own name, when it says more than its slot.
    let name: String?
    let entries: [DiaryEntrySelection]
    /// People outside the current view who have food on this meal.
    let otherEaters: [String]
    let unportioned: [UnportionedRecipe]
    let photos: [PhotoAttachment]
    let meal: NutritionMeal?

    var title: String { name ?? slot.title }
    /// An unnamed everyday meal with nothing on it, which the "Add a meal" row stands in for.
    var isBlank: Bool {
        name == nil && DiaryMealSlot.primarySlots.contains(slot) && entries.isEmpty
            && otherEaters.isEmpty && unportioned.isEmpty && photos.isEmpty
    }

    /// Every meal of the day in clock order. `visible` limits entries to the people in view.
    static func cards(
        rows: [EntityRow], meals: [NutritionMeal],
        eaters: [(id: String, name: String, foods: [MealNutritionFood])], visible: Set<String>
    ) -> [DiaryMealCard] {
        let rowsByID = Dictionary(rows.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let mealsByID = Dictionary(meals.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var order: [String] = []
        for id in rows.map(\.id) + meals.map(\.id) where !order.contains(id) { order.append(id) }

        let entries = eaters.flatMap { eater in
            eater.foods.map { DiaryEntrySelection(food: $0, personID: eater.id) }
        }
        let byMeal = Dictionary(grouping: entries) { $0.food.meal?.id }
        for entry in entries {
            guard let id = entry.food.meal?.id, !order.contains(id) else { continue }
            order.append(id)
        }

        var cards = order.map { id -> DiaryMealCard in
            let row = rowsByID[id]
            let all = byMeal[id] ?? []
            let meal = mealsByID[id] ?? all.first?.food.meal
            let slot =
                row.map { DiaryMealSlot.from(mealType: $0.raw.recordValue("mealType")?.stringValue) }
                ?? meal.map(DiaryMealSlot.from(meal:)) ?? .unslotted
            let portioned = Set(
                all.compactMap { entry -> String? in
                    if case .recipe(let food) = entry.food { return food.mealRecipeId }
                    return nil
                })
            let name = row?.raw.recordValue("name")?.stringValue ?? meal?.name
            return DiaryMealCard(
                id: id, mealID: id, slot: slot,
                name: name.flatMap {
                    $0.isEmpty || $0.caseInsensitiveCompare(slot.title) == .orderedSame ? nil : $0
                },
                entries: all.filter { visible.contains($0.personID) },
                otherEaters: eaters.filter { eater in
                    !visible.contains(eater.id) && all.contains { $0.personID == eater.id }
                }.map(\.name),
                unportioned: (row?.raw["recipes"]?.arrayValue ?? []).compactMap { item in
                    guard let id = item["id"]?.stringValue, !portioned.contains(id) else { return nil }
                    return UnportionedRecipe(
                        id: id, name: item["recipe"]?["name"]?.stringValue ?? "Planned recipe")
                },
                photos: row.map(MealPhotos.attachments(in:)) ?? [], meal: meal)
        }
        let unread = (byMeal[nil] ?? []).filter { visible.contains($0.personID) }
        if !unread.isEmpty {
            cards.append(
                DiaryMealCard(
                    id: "unread", mealID: nil, slot: .unslotted, name: nil, entries: unread,
                    otherEaters: [], unportioned: [], photos: [], meal: nil))
        }
        let clock = DiaryMealSlot.allCases
        return cards.enumerated().sorted { lhs, rhs in
            let left = clock.firstIndex(of: lhs.element.slot) ?? clock.count
            let right = clock.firstIndex(of: rhs.element.slot) ?? clock.count
            return left != right ? left < right : lhs.offset < rhs.offset
        }.map(\.element)
    }
}

extension NutritionDiaryModel {
    var mealCards: [DiaryMealCard] {
        let visible: Set<String> =
            switch scope {
            case .person: Set([primaryPerson?.id].compactMap { $0 })
            case .both: Set(people.map(\.id))
            }
        return DiaryMealCard.cards(
            rows: dayMealRows, meals: summary?.meals ?? [],
            eaters: (summary?.people ?? []).map { ($0.id, $0.name, $0.foods) }, visible: visible)
    }
}
