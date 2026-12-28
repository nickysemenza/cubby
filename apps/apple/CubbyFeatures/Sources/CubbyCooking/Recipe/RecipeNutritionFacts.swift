import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// A recipe's nutrition for one serving or the whole batch at the scale in view. A serving range
/// widens only the per-serving figures; the batch total keeps its own bounds.
struct RecipeNutritionFacts: View {
    private enum Basis: Hashable {
        case serving
        case batch
    }

    let raw: JSONValue
    let factor: Double

    @State private var basis: Basis = .serving
    @State private var showsAll = false

    private var servings: MeasuredBounds? { RecipeSummaryModel.servings(in: raw) }
    private var effectiveBasis: Basis { servings == nil ? .batch : basis }

    /// The source totals are at 1×. Per-serving nutrition uses the 1× serving count.
    private var multiplier: RecipePortion.Bounds? {
        switch effectiveBasis {
        case .serving:
            RecipePortion.factor(for: .init(unit: "serving", value: 1), servings: servings?.portionBounds)
        case .batch:
            .init(lower: factor)
        }
    }

    private func adjusted(_ amount: MeasuredAmount, by multiplier: RecipePortion.Bounds?) -> MeasuredAmount {
        guard let multiplier else { return .missing }
        return amount.scaled(by: multiplier.lower, upperFactor: multiplier.upper)
    }

    private func keyFacts(by multiplier: RecipePortion.Bounds?) -> [NutrientFact] {
        let totals = MacroRollup(json: raw["totals"])
        return [DiaryNutrient.calories, .protein, .carbs, .fat].map {
            NutrientFact(
                id: $0.manualKey, label: $0.label, amount: adjusted(totals[$0], by: multiplier),
                style: $0.style)
        }
    }

    var body: some View {
        if let totals = raw["totals"], totals != .null {
            let multiplier = multiplier
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                CubbySectionHeader("Nutrition", style: .editorial)
                if servings != nil {
                    ChoiceStrip(
                        "Nutrition basis", selection: $basis,
                        options: [(.serving, "Per serving"), (.batch, "Whole batch")]
                    )
                    .fixedSize()
                }
                Text(basisText)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                NutrientGrid(facts: keyFacts(by: multiplier), showsIcons: true)
                if totals["nutrition"]?["fiber"] != nil {
                    DisclosureGroup("All nutrients", isExpanded: $showsAll) {
                        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                            NutrientCatalogRows(excluding: ["kcal", "protein", "carbs", "fat"]) {
                                adjusted(MeasuredAmount(json: totals["nutrition"]?[$0.key]), by: multiplier)
                            }
                        }
                        .padding(.top, CubbyTokens.Space.xs)
                    }
                    .font(.subheadline)
                }
            }
        }
    }

    private var basisText: String {
        guard let servings else {
            return "Whole batch at \(ValueFormat.number(factor))×. Add a serving count to see one portion."
        }
        switch effectiveBasis {
        case .serving:
            let count = ValueFormat.amount(
                unit: "serving", value: servings.lower, upperValue: servings.isPoint ? nil : servings.upper)
            return "The batch makes \(count)."
        case .batch: return "Whole batch at \(ValueFormat.number(factor))×."
        }
    }
}
