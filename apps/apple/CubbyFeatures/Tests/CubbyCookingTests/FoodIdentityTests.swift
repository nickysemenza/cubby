import CubbyAppCore
import CubbyKit
import Testing

@testable import CubbyCooking

@MainActor
struct FoodIdentityTests {
    @Test func explicitCountOverridesYieldButInheritedCountRetainsRange() {
        let yield: JSONValue = [
            "unit": "g", "value": 600, "equivalents": [["unit": "servings", "value": 4, "upperValue": 6]],
        ]
        let explicit: JSONValue = ["servings": 4, "yield": yield]
        #expect(RecipeSummaryModel.servings(in: explicit) == MeasuredBounds(4))
        #expect(RecipeSummaryModel.servings(in: ["yield": yield]) == MeasuredBounds(lower: 4, upper: 6))
        func record(_ assignment: String) -> JSONValue {
            [
                "yield": yield,
                "fields": [
                    "servings": [
                        "current": ["assignment": ["kind": .string(assignment)]],
                        "result": ["kind": "live", "decision": ["outcome": ["kind": "value", "value": 4]]],
                    ]
                ],
            ]
        }
        #expect(RecipeSummaryModel.servings(in: record("inherit")) == MeasuredBounds(lower: 4, upper: 6))
        #expect(RecipeSummaryModel.servings(in: record("explicit")) == MeasuredBounds(4))
        #expect(
            RecipeSummaryModel.servings(in: [
                "yield": yield, "fields": ["servings": ["result": ["kind": "missing"]]],
            ]) == nil)
    }

    @Test func servingCanFollowAStoredPackageConversion() {
        let raw: JSONValue = [
            "unitMappings": [
                ["a": ["value": 1, "unit": "serving"], "b": ["value": 2, "unit": "slice"]],
                ["a": ["value": 3, "unit": "slice"], "b": ["value": 90, "unit": "g"]],
            ]
        ]
        #expect(FoodIdentityPresentation.packageServingWeight(raw) == 60)
    }

    @Test func onlyCanonicalUsdaServingsDriveQuickLog() {
        let raw: JSONValue = [
            "portionInfoRaw": [
                ["amount": 1, "modifier": "medium", "gram_weight": 90],
                ["amount": 1, "modifier": "NLEA serving", "gram_weight": 120],
            ]
        ]
        #expect(FoodIdentityPresentation.usdaBasis(raw).serving == 120)
        #expect(FoodIdentityPresentation.usdaBasis([:]).serving == nil)
    }

    @Test func usdaUsesBrandedFoodInfoAndFallsBackToTheOwner() {
        let nameAndOwner: JSONValue = [
            "foodInfo": ["data_type": "branded_food"],
            "brandedFoodInfo": [
                "brand_name": "Example Mill", "brand_owner": "Example Foods",
                "serving": ["serving_size": 30, "serving_size_unit": "g"],
            ],
        ]
        let namedFacts = FoodIdentityPresentation.usdaFacts(nameAndOwner, kcalPer100: 200)
        #expect(namedFacts.first == "Example Mill")
        #expect(namedFacts.contains("Branded"))
        #expect(namedFacts.contains("200 kcal / 100 g"))
        #expect(namedFacts.last?.contains("30 g") == true)

        let ownerOnly: JSONValue = ["brandedFoodInfo": ["brand_name": .null, "brand_owner": "Example Foods"]]
        #expect(FoodIdentityPresentation.usdaFacts(ownerOnly, kcalPer100: nil) == ["Example Foods"])
    }

    @Test func usdaUsesTheVolumeBasisForLiquidFoods() {
        let raw: JSONValue = [
            "brandedFoodInfo": ["serving": ["serving_size_unit": "MLT"]]
        ]
        #expect(FoodIdentityPresentation.usdaFacts(raw, kcalPer100: 45).contains("45 kcal / 100 ml"))
    }

    @Test func recipeFamiliesKeepRankedChoicesAndSeparateMatchingNames() throws {
        let variant = try suggestion(id: "variation", name: "Seeded loaf", base: "base")
        let other = try suggestion(id: "unrelated", name: "Seeded loaf")
        let base = try suggestion(id: "base", name: "Test loaf", base: "base")
        let groups = RecipeSuggestionFamily.group([variant, other, base])
        #expect(groups.map(\.id) == ["base", "unrelated"])
        #expect(groups.map(\.title) == ["Test loaf", "Seeded loaf"])
        #expect(groups.first?.recipes.map(\.recipeId) == ["variation", "base"])
    }

    @Test func openCooksPreserveIdentityBoundsUnknownsAndLegacyFallback() throws {
        let newest: JSONValue = [
            "mealRecipeId": "cook-2", "mealId": "meal-1", "cookedOn": "2026-01-02",
            "remainingGrams": .null, "remainingServings": .null, "totalYieldGrams": .null,
        ]
        let older: JSONValue = [
            "mealRecipeId": "cook-1", "mealId": "meal-2", "cookedOn": "2026-01-01",
            "remainingGrams": .null, "remainingGramsUpper": 150,
            "remainingServings": 1, "remainingServingsUpper": 2, "totalYieldGrams": 500,
        ]
        let modern = try suggestion(id: "base", legacy: newest, cooks: [newest, older])
        #expect(modern.openCooks.map(\.mealRecipeId) == ["cook-2", "cook-1"])
        #expect(modern.openCooks.first?.gramsLeft == nil)
        #expect(modern.openCooks.last?.gramsLeft == MeasuredBounds(lower: 0, upper: 150))
        #expect(modern.openCooks.last?.servingsLeft == MeasuredBounds(lower: 1, upper: 2))
        let legacy = try suggestion(id: "base", legacy: older)
        #expect(legacy.openCooks.map(\.mealRecipeId) == ["cook-1"])
        let empty = try suggestion(id: "base", legacy: older, cooks: [])
        #expect(empty.openCooks.isEmpty)
    }

    private func suggestion(
        id: String, name: String = "Test loaf", base: String? = nil,
        legacy: JSONValue = .null, cooks: [JSONValue]? = nil
    ) throws -> DiaryRecipeSuggestion {
        var fields: [String: JSONValue] = [
            "recipeId": .string(id), "name": .string(name), "reason": "recent",
            "usualAmount": .null, "timesLogged": 1, "timesInMealType": 1, "lastLoggedOn": "2026-01-01",
            "servings": .null, "yieldGrams": .null, "kcalPerServing": .null, "recentPreparation": legacy,
        ]
        fields["baseRecipeId"] = base.map(JSONValue.string)
        fields["recentPreparations"] = cooks.map(JSONValue.array)
        return try JSONValue.object(fields).decoded()
    }

    @Test func quickAddsAndUSDASnapshotsKeepDifferentSourceLabels() {
        let manual = RecentFrequentFood(
            id: "manual-example", name: "Example food", source: .manual(nutrients: ["kcal": 100]),
            lastAmount: nil, lastEaterID: nil, count: 1, lastDate: "2026-01-01", isEstimate: false)
        var usda = manual
        usda.fdcID = 123
        #expect(manual.sourceLabel == "Quick Add")
        #expect(usda.sourceLabel == "USDA")
    }

    @Test func servingUsesLabelOrExplicitServingMappingAndNeverPackageCount() {
        #expect(
            FoodIdentityPresentation.packageServingWeight([
                "labelNutrition": ["servingGrams": 62]
            ]) == 62)
        #expect(
            FoodIdentityPresentation.packageServingWeight([
                "unitMappings": [
                    ["a": ["value": 2, "unit": "serving"], "b": ["value": 128, "unit": "g"]],
                    ["a": ["value": 1, "unit": "each"], "b": ["value": 312, "unit": "g"]],
                ]
            ]) == 64)
        #expect(
            FoodIdentityPresentation.packageServingWeight([
                "unitMappings": [
                    ["a": ["value": 1, "unit": "each"], "b": ["value": 312, "unit": "g"]]
                ]
            ]) == nil)
    }

    @Test func usdaPortionsUseTheSameWeightAsTheServingPicker() throws {
        let raw: JSONValue = [
            "food": [
                "portionInfoRaw": [["amount": 1, "modifier": "NLEA serving", "gram_weight": 120]],
                "nutritionInfo": ["nutrientsPer100": ["208": 50.5]],
            ],
            "nutritionDisplay": ["source": "usda", "rows": [["key": "kcal", "amount": 51]]],
        ]
        let nutrition = FoodIdentityPresentation.catalogNutrition(
            raw, reference: .init(key: .product, id: "example"))
        let one = try #require(nutrition.preview(quantity: 1, unit: "serving", estimated: false))
        let grams = try #require(nutrition.preview(quantity: 120, unit: "g", estimated: false))
        #expect(one[.calories].bounds == MeasuredBounds(50.5 * 1.2))
        #expect(one == grams)
        #expect(nutrition.preview(quantity: 1, unit: "each", estimated: false) == nil)
    }

    @Test func labelPortionsScaleTheSameServingForWeightAndCount() throws {
        let nutrition = CatalogFoodNutrition(
            source: "Label", basis: "Per serving", facts: [], hasCalories: true,
            servingWeight: 60, reference: nil, labelServingNutrients: ["kcal": 240, "protein": 12])
        let one = try #require(nutrition.preview(quantity: 1, unit: "serving", estimated: false))
        let half = try #require(nutrition.preview(quantity: 30, unit: "g", estimated: false))
        #expect(one[.calories].bounds == MeasuredBounds(240))
        #expect(half[.calories].bounds == MeasuredBounds(120))
        #expect(one[.fat].bounds == nil)
        #expect(nutrition.preview(quantity: 1, unit: "each", estimated: false) == nil)
    }

    @Test func recipePortionsDefaultToLeftoversWhenAPreparationExists() {
        let choice = RecipeQuickLogSheet.BatchChoice(preparationID: "example-preparation")
        #expect(choice == .existing("example-preparation"))
        #expect(RecipeQuickLogSheet.BatchChoice(preparationID: nil) == .new)
    }

    @Test func sameDayEditImpactShowsTheDateOnce() {
        let day = "2026-01-03"
        #expect(FoodIdentityPresentation.dateSpan(first: day, last: day) == FoodIdentityPresentation.day(day))
        let end = "2026-01-05"
        #expect(
            FoodIdentityPresentation.dateSpan(first: day, last: end).contains(
                FoodIdentityPresentation.day(end)))
    }

    @Test func recipeYieldCanUseAnAuthoredWeightEquivalent() {
        let raw: JSONValue = [
            "yield": [
                "value": 2, "unit": "loaves",
                "equivalents": [["value": 800, "unit": "g"]],
            ]
        ]
        #expect(RecipeSummaryModel.yieldGrams(in: raw) == MeasuredBounds(800))
    }

    @Test func variantCarriesIngredientReferencesAndOmitsChildIdentities() throws {
        let raw: JSONValue = [
            "sections": [
                [
                    "id": "source-section",
                    "name": "Dough",
                    "ingredients": [
                        [
                            "id": "source-line",
                            "type": "ingredient",
                            "ingredient": ["id": "example-ingredient"],
                            "amounts": [["value": 100, "unit": "g"]],
                            "modifier": "sifted",
                        ]
                    ],
                    "instructions": [["instruction": "Mix thoroughly."]],
                ]
            ]
        ]
        let draft = try RecipeVariantDraft.make(name: "Test bread", from: raw)
        let wire = try JSONValue(encoding: draft)
        let section = try #require(wire["sections"]?.arrayValue?.first)
        let line = try #require(section["ingredients"]?.arrayValue?.first)
        #expect(section["id"] == nil)
        #expect(line["id"] == nil)
        #expect(line["ingredientId"]?.stringValue == "example-ingredient")
        #expect(line["recipeId"] == .null)
        #expect(line["modifier"]?.stringValue == "sifted")
    }

}
