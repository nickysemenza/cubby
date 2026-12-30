import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// Where one diary food's nutrition and cost come from, and what is missing or standing in for it.
/// Needs an enclosing stack that handles `Route`.
struct FoodSourceView: View {
    let entry: DiaryEntrySelection
    let client: CubbyClient

    @State private var model: FoodSourceModel?

    private var food: MealNutritionFood { entry.food }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.lg) {
                SheetCard { portion }
                SheetCard { source }
                if let totals = food.totals {
                    SheetCard { coverage(totals) }
                }
                evidence
                if let totals = food.totals {
                    SheetCard {
                        CubbySectionHeader("All nutrients", style: .editorial)
                        NutrientCatalogRows { MeasuredAmount(totals.nutrition[$0.key]) }
                    }
                }
            }
            .padding(CubbyTokens.Space.md)
            .frame(maxWidth: CubbyTokens.readingWidth, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .background(CubbyTokens.canvas)
        .navigationTitle("Nutrition source")
        #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
        #endif
        .task(id: entry.id) {
            let model = FoodSourceModel(client: client)
            self.model = model
            await model.load(food)
        }
        .accessibilityIdentifier("nutrition.source")
    }

    // MARK: - Portion

    @ViewBuilder private var portion: some View {
        DiaryFoodName(food: food).font(.cubbyTitle)
        WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
            StatusPill(
                text: food.diaryState.label, tone: food.diaryState.pillTone, symbol: food.diaryState.icon)
            if food.isEstimate { StatusPill(text: "Rough estimate", tone: .warning) }
        }
        fact("Amount", food.amountDescription)
        if let weight = food.weight, food.amount?.unit != "g" {
            fact("Weight", MeasuredText.weight(MeasuredAmount(weight)))
        }
        if case .recipe(let recipe) = food {
            let share = MeasuredAmount(recipe.batchShare).scaled(by: 100)
            fact(
                "Share of batch",
                share.bounds == nil ? "Not known" : "\(MeasuredText.value(share, style: .percent))%")
        }
        NutrientGrid(
            facts: DiaryNutrient.allCases.map { NutrientFact($0, in: MacroRollup(foods: [food])) } + [
                NutrientFact(id: "cost", label: "Food cost", amount: food.cost, style: .currency)
            ])
    }

    private func fact(_ label: String, _ value: String) -> some View {
        LabeledContent(label, value: value)
            .font(.subheadline)
    }

    // MARK: - Source

    @ViewBuilder private var source: some View {
        CubbySectionHeader("Source", style: .editorial)
        Text(sourceText)
            .font(.subheadline)
            .foregroundStyle(CubbyTokens.foreground)
            .fixedSize(horizontal: false, vertical: true)
        if let detail = food.provenance?.detail, !detail.isEmpty {
            Text(detail)
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        if let usda = food.provenance?.usda {
            fact("USDA food", usda.description)
            fact("Dataset", "\(usda.dataTypeLabel) · FDC \(String(usda.fdcId))")
        }
    }

    private var sourceText: String {
        switch food.provenance?.source {
        case .label: "Taken from the product's nutrition label."
        case .usda: "Taken from USDA FoodData Central."
        case .recipe: "Added up from the recipe's ingredients, then divided by this portion."
        case .manual: "Entered by hand."
        case .unrecognized, nil:
            switch food {
            case .recipe: "Added up from the recipe's ingredients, then divided by this portion."
            case .manual: "Entered by hand."
            case .product, .ingredient, .unrecognized: "No source is recorded for these figures."
            }
        }
    }

    // MARK: - Coverage

    @ViewBuilder private func coverage(_ totals: MealTotals) -> some View {
        let coverage = FoodCoverage { MeasuredAmount(totals.nutrition[$0]) }
        CubbySectionHeader("Coverage", style: .editorial)
        if coverage.isComplete {
            Text("Every nutrient has a figure.")
                .font(.subheadline)
                .foregroundStyle(CubbyTokens.foregroundSecondary)
        }
        if !coverage.proxied.isEmpty {
            coverageGroup(
                "Estimated from a proxy",
                note: "Only some alternatives state these, so they stand in for the rest."
            ) {
                ForEach(coverage.proxied) { item in
                    fact(item.nutrient.label, "\(item.amount.covered) of \(item.amount.alternatives)")
                }
            }
        }
        names("Known only in part", coverage.partial, note: "The true figure is at least the one shown.")
        names("Still calculating", coverage.pending, note: nil)
        names("Not known", coverage.missing, note: "Never counted as zero.")
        let ids = Set(coverage.supplemented.flatMap { $0.amount.bounds?.supplementFdcIds ?? [] })
        names(
            "USDA estimates", coverage.supplemented,
            note: "Label gaps filled from FDC " + ids.sorted().map(String.init).joined(separator: ", "))
        names("Zero inferred from a label", coverage.inferredZero, note: "The label leaves these out.")
    }

    @ViewBuilder private func names(
        _ title: String, _ items: [FoodCoverage.Item], note: String?
    ) -> some View {
        if !items.isEmpty {
            coverageGroup(title, note: note) {
                Text(items.map(\.nutrient.label).formatted(.list(type: .and)))
                    .font(.subheadline)
                    .foregroundStyle(CubbyTokens.foreground)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func coverageGroup(
        _ title: String, note: String?, @ViewBuilder content: () -> some View
    ) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(title).cubbyEyebrow().accessibilityAddTraits(.isHeader)
            content()
            if let note {
                Text(note)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    // MARK: - Catalog evidence

    @ViewBuilder private var evidence: some View {
        if let model {
            if let failure = model.failure {
                InlineLoadFailure(message: failure, isRetrying: model.isLoading) { await model.load(food) }
            }
            if let comparison = model.comparison {
                SheetCard {
                    CubbySectionHeader("Products behind this ingredient", style: .editorial)
                    IngredientNutritionFacts(
                        comparison: comparison, quantity: comparedQuantity(comparison) ?? 100,
                        estimated: food.isEstimate)
                }
            }
            if !model.ingredients.isEmpty {
                SheetCard { ingredients(model) }
            } else if model.isLoading {
                LoadingIndicator(label: "Loading sources")
            }
        }
    }

    /// The eaten weight, when the comparison is by weight and the weight is one figure.
    private func comparedQuantity(_ comparison: IngredientNutritionComparison) -> Double? {
        guard comparison.unit == "g" else {
            return food.amount.flatMap { $0.unit == comparison.unit ? $0.value : nil }
        }
        return food.grams
    }

    @ViewBuilder private func ingredients(_ model: FoodSourceModel) -> some View {
        CubbySectionHeader("Ingredients in this recipe", style: .editorial) {
            if model.isLoading { LoadingIndicator.spinner(label: "Loading ingredients") }
        }
        let ranked = model.ranked
        ForEach(ranked) { item in
            NavigationLink(
                value: Route.entityDetail(item.isRecipe ? .recipe : .ingredient, id: item.id)
            ) {
                ingredientRow(item)
            }
            .buttonStyle(.plain)
            if item.id != ranked.last?.id { SheetCardDivider(inset: 0) }
        }
        Text(
            "This is the recipe as written and what the catalog knows today. A batch cooked with swaps or omissions can differ."
        )
        .font(.caption)
        .foregroundStyle(CubbyTokens.graphiteSecondary)
        .fixedSize(horizontal: false, vertical: true)
    }

    private func ingredientRow(_ item: FoodSourceModel.Ingredient) -> some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(item.name).font(.subheadline).foregroundStyle(CubbyTokens.foreground)
                Text(status(item))
                    .font(.caption)
                    .foregroundStyle(
                        item.evidence.map { $0.rank < 2 } == true
                            ? CubbyTokens.warningInk : CubbyTokens.graphiteSecondary)
            }
            .multilineTextAlignment(.leading)
            Spacer(minLength: CubbyTokens.Space.sm)
            Image(.chevronRight)
                .font(.caption2)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .accessibilityHidden(true)
        }
        .frame(minHeight: CubbyTokens.hitTarget)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private func status(_ item: FoodSourceModel.Ingredient) -> String {
        if item.isRecipe { return "Recipe used as an ingredient" }
        if let evidence = item.evidence { return evidence.label }
        return item.didFail ? "Could not load" : "Checking"
    }
}
