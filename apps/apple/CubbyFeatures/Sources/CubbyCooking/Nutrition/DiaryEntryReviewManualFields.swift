import CubbyDesignSystem
import CubbyKit
import Foundation
import SwiftUI

struct DiaryEntryReviewManualDraft {
    var name: String
    var amount: DiaryEntryReviewAmountDraft?
    var nutrients: [String: String]
    let originalAmount: MealFoodAmount?
    let isUSDA: Bool

    init(food: MealNutritionFoodManual?) {
        name = food?.name ?? ""
        originalAmount = food?.amount
        isUSDA = food?.usda != nil
        nutrients = (food?.nutrients ?? [:]).mapValues { String($0) }
    }

    var canEditAmount: Bool {
        !isUSDA && (originalAmount.map { ["g", "ml"].contains($0.unit) } ?? true)
    }

    func input(for food: MealNutritionFoodManual, personID: String) -> SaveMealFoodInputManual? {
        let cleanedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanedName.isEmpty, cleanedName.count <= 200 else { return nil }

        var savedNutrients = food.nutrients
        if !isUSDA {
            for item in NutrientCatalogItem.all {
                let text = (nutrients[item.key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if text.isEmpty {
                    savedNutrients.removeValue(forKey: item.key)
                } else {
                    guard let value = DiaryEntryReviewFormat.number(from: text), value >= 0 else {
                        return nil
                    }
                    savedNutrients[item.key] = value
                }
            }
        }
        guard !savedNutrients.isEmpty else { return nil }
        let savedAmount: MealFoodAmount?
        if canEditAmount, let amount {
            guard let replacement = amount.input else { return nil }
            savedAmount = replacement
        } else {
            savedAmount = food.amount
        }
        guard cleanedName != food.name || savedNutrients != food.nutrients || savedAmount != food.amount
        else {
            return nil
        }

        // Keep USDA's immutable snapshot via the server's same-nutrients, same-amount manual edit path.
        // Sending fdcId would re-resolve the source and replace the edited name.
        return .init(
            id: food.id, mealId: food.meal.id, ledgerPartyId: personID, isEstimate: food.isEstimate,
            expectedRevision: food.revision, name: cleanedName, nutrients: savedNutrients,
            amount: .value(savedAmount))
    }
}

struct DiaryEntryReviewManualFields: View {
    @Binding var draft: DiaryEntryReviewManualDraft

    var body: some View {
        Section("Food") {
            TextField("Name", text: $draft.name)
            if draft.canEditAmount {
                DiaryEntryReviewAmountFields(
                    original: draft.originalAmount, draft: $draft.amount, replacesExisting: false)
            } else if !draft.isUSDA {
                Text("This entry’s original unit is kept.")
                    .foregroundStyle(.secondary)
            }
        }
        if draft.isUSDA {
            Section("USDA nutrition") {
                Text("You can rename this entry. Its USDA amount and nutrient values are kept.")
                    .foregroundStyle(.secondary)
            }
        } else {
            Section {
                ForEach(NutrientCatalogItem.all.filter { $0.group == .macros }) { item in
                    nutrientField(item)
                }
                DisclosureGroup("Other nutrients") {
                    ForEach(NutrientCatalogItem.all.filter { $0.group != .macros }) { item in
                        nutrientField(item)
                    }
                }
            } header: {
                Text("Nutrition for this entry")
            } footer: {
                Text(
                    "A blank field means unknown. Enter 0 for a known zero. Keep at least one nutrient. Changing the amount keeps the figures you enter here."
                )
            }
        }
    }

    private func nutrientField(_ item: NutrientCatalogItem) -> some View {
        let label = "\(item.label) (\(item.unit))"
        return VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(label)
                .font(.subheadline)
            TextField(
                label,
                text: Binding(
                    get: { draft.nutrients[item.key] ?? "" },
                    set: { draft.nutrients[item.key] = $0 }
                ),
                prompt: Text("Unknown")
            )
            #if os(iOS)
                .keyboardType(.decimalPad)
            #endif
        }
        .accessibilityElement(children: .contain)
    }
}

struct DiaryEntryReviewAmountDraft {
    var value = ""
    var unit = "g"

    var input: MealFoodAmountInput? {
        guard let amount = DiaryEntryReviewFormat.number(from: value), amount > 0 else { return nil }
        return .init(value: amount, unit: unit)
    }
}

struct DiaryEntryReviewAmountFields: View {
    let original: MealFoodAmount?
    @Binding var draft: DiaryEntryReviewAmountDraft?
    let replacesExisting: Bool

    var body: some View {
        Toggle(
            original == nil
                ? "Enter measured amount" : (replacesExisting ? "Replace recorded amount" : "Edit amount"),
            isOn: Binding(
                get: { draft != nil },
                set: { enabled in
                    draft =
                        enabled
                        ? DiaryEntryReviewAmountDraft(
                            value: replacesExisting ? "" : (original.map { String($0.value) } ?? ""),
                            unit: original?.unit == "ml" ? "ml" : "g") : nil
                }
            ))
        if let binding = Binding($draft) {
            TextField("Amount", text: binding.value)
                #if os(iOS)
                    .keyboardType(.decimalPad)
                #endif
            Picker("Unit", selection: binding.unit) {
                Text("Grams").tag("g")
                Text("Milliliters").tag("ml")
            }
        }
    }
}

struct DiaryEntryReviewManualSummary: View {
    let original: MealNutritionFoodManual
    let edited: SaveMealFoodInputManual

    var body: some View {
        Section("Selected entry") {
            if original.name != edited.name {
                DiaryEntryReviewComparison(label: "Name", before: original.name, after: edited.name)
            } else {
                Text(original.name)
            }
            if let savedAmount = edited.amount.valueIfPresent, original.amount != savedAmount {
                DiaryEntryReviewComparison(
                    label: "Amount", before: DiaryEntryReviewFormat.amount(original.amount),
                    after: DiaryEntryReviewFormat.amount(savedAmount))
            }
            DiaryEntryReviewEvidence(evidence: original.evidence.valueIfPresent ?? nil)
        }
        Section {
            let changed = NutrientCatalogItem.all.filter {
                original.nutrients[$0.key] != edited.nutrients[$0.key]
            }
            if changed.isEmpty {
                Text("Recorded nutrient values stay the same.")
            }
            ForEach(changed) { item in
                DiaryEntryReviewComparison(
                    label: item.label,
                    before: DiaryEntryReviewFormat.nutrient(original.nutrients[item.key], item: item),
                    after: DiaryEntryReviewFormat.nutrient(edited.nutrients[item.key], item: item))
            }
        } header: {
            Text("Nutrition for this entry")
        } footer: {
            Text("Saving updates only this food entry. The diary recalculates its day totals after saving.")
        }
    }
}
