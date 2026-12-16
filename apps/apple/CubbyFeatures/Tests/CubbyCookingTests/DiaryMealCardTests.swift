import CubbyKit
import CubbyRecordWorkflows
import Testing

@testable import CubbyCooking

@MainActor
struct DiaryMealCardTests {
    private static func image(_ id: String, sourceClass: String) -> JSONValue {
        [
            "id": .string(id), "url": .string("https://example.com/\(id).jpg"),
            "sourceClass": .string(sourceClass),
        ]
    }

    private static func meal(_ raw: JSONValue) throws -> EntityRow {
        try #require(EntityCatalog[.meal].row(from: raw))
    }

    @Test func mealPhotosLeaveOutCatalogAndContextImages() throws {
        let row = try Self.meal([
            "id": "MEL-TEST", "name": "Example dinner",
            "displayImages": .array([
                Self.image("IMG-AAAA", sourceClass: "own"),
                Self.image("IMG-BBBB", sourceClass: "catalog-reference"),
                Self.image("IMG-CCCC", sourceClass: "subject-evidence"),
                Self.image("IMG-DDDD", sourceClass: "context"),
            ]),
        ])
        #expect(MealPhotos.attachments(in: row).map(\.id) == ["IMG-AAAA", "IMG-CCCC"])
    }

    @Test func cardsFollowTheClockAndKeepUnportionedRecipes() throws {
        let rows = [
            try Self.meal([
                "id": "MEL-DIN", "name": "Example dinner", "mealType": "dinner",
                "recipes": [["id": "batch-1", "recipe": ["id": "RCP-TEST", "name": "Example stew"]]],
            ]),
            try Self.meal(["id": "MEL-BRK", "name": "Breakfast", "mealType": "breakfast"]),
        ]
        let cards = DiaryMealCard.cards(rows: rows, meals: [], eaters: [], visible: [])
        #expect(cards.map(\.slot) == [.breakfast, .dinner])
        #expect(cards.first?.isBlank == true)
        #expect(cards.first?.name == nil)
        #expect(cards.last?.title == "Example dinner")
        #expect(cards.last?.unportioned.map(\.name) == ["Example stew"])
    }
}

@MainActor
struct MealYieldBalanceTests {
    @Test func aRangedYieldLeavesARangedRemainder() {
        let left = MealYieldBalance.remaining(
            of: MeasuredBounds(lower: 900, upper: 1100), consumed: 600, shared: 350)
        #expect(left.bounds == MeasuredBounds(lower: 0, upper: 150))
    }

    @Test func anUnknownYieldOrUnknownPortionLeavesAnUnknownRemainder() {
        #expect(MealYieldBalance.remaining(of: nil, consumed: 600, shared: 0).bounds == nil)
        #expect(
            MealYieldBalance.remaining(of: MeasuredBounds(900), consumed: nil, shared: 0).bounds == nil)
    }
}

@MainActor
struct FoodSourceEvidenceTests {
    private static func comparison(covered: Int, total: Int, reference: Int? = nil) -> JSONValue {
        [
            "unit": "g",
            "per100": [
                "kcal": [
                    "status": "complete", "lower": 120, "upper": .null,
                    "coverage": [
                        "alternativesCovered": .number(Double(covered)),
                        "alternativesTotal": .number(Double(total)),
                    ],
                ]
            ],
            "products": [
                [
                    "productId": "PRD-TEST", "name": "Example flour",
                    "referenceFdcId": reference.map { JSONValue.number(Double($0)) } ?? .null,
                ]
            ],
        ]
    }

    @Test func evidenceSeparatesProxyGenericAndMissing() {
        func evidence(_ comparison: JSONValue?) -> IngredientEvidence {
            let raw: JSONValue = ["nutritionComparison": comparison ?? .null]
            return IngredientEvidence(raw: raw)
        }
        #expect(evidence(Self.comparison(covered: 1, total: 1)) == .full)
        #expect(evidence(Self.comparison(covered: 1, total: 3)) == .proxy(covered: 1, total: 3))
        #expect(evidence(Self.comparison(covered: 1, total: 1, reference: 1234)) == .genericReference)
        #expect(evidence(nil) == .missing)
    }

    @Test func recipeIngredientsAreDistinctAndSubRecipesStayApart() {
        let raw: JSONValue = [
            "sections": [
                [
                    "ingredients": [
                        ["ingredient": ["id": "ING-A", "name": "Flour"]],
                        ["ingredient": ["id": "ING-A", "name": "Flour"]],
                        ["recipe": ["id": "RCP-B", "name": "Stock"]],
                    ]
                ]
            ]
        ]
        let found = FoodSourceModel.ingredients(inRecipe: raw)
        #expect(found.map(\.id) == ["ING-A", "RCP-B"])
        #expect(found.map(\.isRecipe) == [false, true])
    }

    @Test func coverageListsWhatIsProxiedAndWhatIsMissing() {
        let coverage = FoodCoverage { key in
            switch key {
            case "kcal": MeasuredAmount(MeasuredBounds(100), covered: 1, alternatives: 2)
            case "protein": MeasuredAmount(MeasuredBounds(5), isPartial: true)
            case "fiber": .pending
            case "sodium": .missing
            default: MeasuredAmount(MeasuredBounds(1))
            }
        }
        #expect(coverage.proxied.map(\.id) == ["kcal"])
        #expect(coverage.partial.map(\.id) == ["protein"])
        #expect(coverage.pending.map(\.id) == ["fiber"])
        #expect(coverage.missing.map(\.id) == ["sodium"])
        #expect(!coverage.isComplete)
    }
}
