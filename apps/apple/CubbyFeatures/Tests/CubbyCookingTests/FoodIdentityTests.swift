import CubbyKit
import Testing

@testable import CubbyCooking

@MainActor
struct FoodIdentityTests {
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
        #expect(!RecipeQuickLogSheet.defaultsToNewBatch(preparationID: "example-preparation"))
        #expect(RecipeQuickLogSheet.defaultsToNewBatch(preparationID: nil))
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
