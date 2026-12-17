import CubbyKit
import Testing

@testable import CubbyCooking

struct IngredientProductComparisonTests {
    @Test func measuredServingAndLabelDensityKeepSeparateEndpointSuppliers() throws {
        let comparison = try #require(
            IngredientNutritionComparison([
                "unit": "g",
                "per100": ["kcal": ["status": "complete", "lower": 300, "upper": 400]],
                "products": [
                    [
                        "productId": "a", "name": "Dark Chocolate Oat Clusters, Family Pack",
                        "brandName": "Example Mill", "lowerFor": ["kcal"],
                        "display": [
                            "source": "label", "basis": "Per serving · 50 g",
                            "rows": [["key": "kcal", "amount": 150], ["key": "protein", "amount": 8]],
                        ],
                    ],
                    ["productId": "b", "name": "Honey Oat Clusters", "upperFor": ["kcal"]],
                ],
                "serving": [
                    "nutrition": ["kcal": ["status": "complete", "lower": 100, "upper": 150]],
                    "products": [
                        [
                            "productId": "a", "upperFor": ["kcal"],
                            "weight": ["status": "complete", "lower": 50],
                            "nutrition": [
                                "kcal": ["status": "complete", "lower": 150],
                                "protein": ["status": "partial", "lower": 8],
                            ],
                        ],
                        ["productId": "b", "lowerFor": ["kcal"]],
                    ],
                ],
            ]))
        let product = try #require(comparison.products.first)
        #expect(product.name == "Dark Chocolate Oat Clusters, Family Pack by Example Mill")
        #expect(product.source(for: "kcal") == "Package label")
        #expect(product.servingWeight?.bounds == MeasuredBounds(50))
        #expect(product.amount("kcal", quantity: 100, unit: "g").bounds == MeasuredBounds(300))
        let densityProtein = product.amount("protein", quantity: 100, unit: "g")
        #expect(densityProtein.bounds == MeasuredBounds(16))
        #expect(densityProtein.isPartial)
        #expect(comparison.evidence("kcal", quantity: 100)?.lowest.first?.packages.first?.id == "a")

        let serving = try #require(comparison.comparison(for: "serving"))
        let servingProduct = try #require(serving.products.first)
        #expect(servingProduct.name == product.name)
        #expect(servingProduct.amount("kcal", quantity: 1, unit: "serving").bounds == MeasuredBounds(150))
        #expect(serving.evidence("kcal", quantity: 1)?.lowest.first?.packages.first?.id == "b")
        #expect(serving.evidence("kcal", quantity: 1)?.highest.first?.packages.first?.id == "a")
    }

    @Test func usdaVolumeStaysOnItsPublishedBasis() throws {
        let product = try #require(
            IngredientNutritionComparison.Product([
                "productId": "a", "name": "Plain Oat Drink",
                "display": [
                    "source": "usda", "basis": "Per 100 mL",
                    "rows": [["key": "kcal", "amount": 54]],
                ],
            ]))
        #expect(product.amount("kcal", quantity: 50, unit: "ml").bounds == MeasuredBounds(27))
        #expect(product.amount("kcal", quantity: 100, unit: "g") == .missing)
        #expect(product.amount("kcal", quantity: 1, unit: "serving") == .missing)
        #expect(product.amount("protein", quantity: 100, unit: "ml") == .missing)
    }
}
