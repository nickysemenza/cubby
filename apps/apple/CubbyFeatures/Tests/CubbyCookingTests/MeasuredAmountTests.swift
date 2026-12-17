import CubbyKit
import Testing

@testable import CubbyCooking

/// Ranges, missing values and goal status. Every figure is synthetic.
@MainActor
struct MeasuredAmountTests {
    private func range(_ lower: Double, _ upper: Double, isPartial: Bool = false) -> MeasuredAmount {
        MeasuredAmount(MeasuredBounds(lower: lower, upper: upper), isPartial: isPartial)
    }

    @Test func usdaSupplementSurvivesScalingAndAggregation() {
        let amount = MeasuredAmount(MeasuredBounds(lower: 6, upper: nil, supplementFdcIds: [1234]))
        let combined = amount.scaled(by: 0.5) + amount
        #expect(GoalProgress(intake: combined, goal: .minimum(8)) == .unknown)
        #expect(combined.bounds?.lower == 9)
        #expect(combined.bounds?.supplementFdcIds == [1234])
        #expect(MeasuredText.label(combined, style: .grams).hasPrefix("~"))
        #expect(MeasuredText.spoken(combined, style: .grams).contains("USDA"))
    }

    // MARK: Arithmetic

    @Test func addingKeepsBothEndsAndRecordsWhatIsMissing() {
        let complete = range(250, 300) + range(300, 400)
        #expect(complete.bounds == MeasuredBounds(lower: 550, upper: 700))
        #expect(complete.coverage?.covered == 2)
        #expect(complete.coverage?.total == 2)
        #expect(!complete.isPartial)

        let partial = range(5, 6) + .missing
        #expect(partial.bounds == MeasuredBounds(lower: 5, upper: 6))
        #expect(partial.isPartial)
        #expect(partial.coverage?.covered == 1)
        #expect(partial.coverage?.total == 2)
        #expect(MeasuredAmount.empty + range(5, 6) == range(5, 6))
        #expect((MeasuredAmount.missing + .missing).total == nil)
        #expect(MeasuredAmount.empty.total == MeasuredBounds(0))
        let calculating = range(5, 6) + .pending
        #expect(calculating.isPartial)
        #expect(calculating.hasPending)
        #expect(!calculating.hasMissing)
    }

    @Test func spokenPortionUsesSingularUnit() {
        #expect(MeasuredText.spoken(range(4, 4).scaled(by: 0.25), style: .grams) == "1 gram")
    }

    @Test func proxyCannotConfirmGoalOrBalance() {
        let proxy = MeasuredAmount(MeasuredBounds(166), covered: 1, alternatives: 4).scaled(by: 0.5)
        #expect(MeasuredText.value(proxy, style: .calories) == "Proxy 1/4 · 83")
        #expect(GoalProgress(intake: proxy, goal: .minimum(80)) == .unknown)
        #expect(GoalProgress(intake: proxy, goal: .budget(200)).supportedRemaining == nil)
    }

    @Test func dividingByAServingRangeWidensTheShare() {
        #expect(range(1_200, 1_200).divided(by: MeasuredBounds(lower: 4, upper: 6)) == range(200, 300))
        #expect(range(1_200, 1_200).divided(by: MeasuredBounds(lower: 0, upper: 6)) == .missing)
    }

    @Test func oneMissingNutrientLeavesTheOthersComplete() {
        let day = MacroRollup(manual: ["kcal": 300, "protein": 0]) + MacroRollup(manual: ["kcal": 200])
        #expect(day[.calories].bounds == MeasuredBounds(500))
        #expect(day[.calories].coverage?.covered == 2)
        #expect(day[.calories].coverage?.total == 2)
        #expect(day[.protein].bounds == MeasuredBounds(0))
        #expect(day[.protein].isPartial)
        #expect(day[.protein].coverage?.covered == 1)
        #expect(day[.protein].coverage?.total == 2)
        #expect(day[.fat].bounds == nil)
        #expect(day[.fat].coverage?.covered == 0)
        #expect(day[.fat].coverage?.total == 2)
        #expect(day.label(.fat) == "—")
    }

    @Test func rollupScalesBoundsAndMeanWithTheSameFactor() {
        let alternatives = MacroRollup(json: [
            "macros": [
                "calories": [
                    "status": "complete", "lower": 100, "upper": 160,
                    "coverage": [
                        "covered": 1, "total": 1, "mean": 130,
                        "alternativesCovered": 2, "alternativesTotal": 3,
                    ],
                ],
                "protein": ["status": "unavailable", "reason": "not_applicable"],
            ]
        ])
        let total = alternatives + MacroRollup(manual: ["kcal": 20, "protein": 5], isEstimate: true)
        let exact = total.scaled(by: 0.5)
        #expect(exact.calories.bounds == MeasuredBounds(lower: 60, upper: 90))
        #expect(exact.calories.coverage?.mean == 75)
        #expect(exact.calories.coverage?.covered == 2)
        #expect(exact.calories.covered == 2)
        #expect(exact.calories.alternatives == 3)
        #expect(exact.protein.bounds == MeasuredBounds(2.5))
        #expect(!exact.protein.isPartial)
        #expect(exact.entryCount == 2)
        #expect(exact.hasEstimates)

        let ranged = total.scaled(by: 0.5, upperFactor: 0.75)
        #expect(ranged.calories.bounds == MeasuredBounds(lower: 60, upper: 135))
        #expect(ranged.calories.coverage?.mean == nil)
        #expect(ranged.calories.coverage?.alternativesTotal == 3)
    }

    @Test func aPortionTakesItsShareOfTheBatch() throws {
        let batch = BatchNutrition(
            totals: MacroRollup(manual: ["kcal": 1_200]), yieldGrams: MeasuredBounds(800),
            servings: MeasuredBounds(lower: 4, upper: 6))
        #expect(try #require(batch.portion(1, unit: "serving"))[.calories] == range(200, 300))
        #expect(try #require(batch.portion(200, unit: "g"))[.calories] == range(300, 300))
        #expect(try #require(batch.portion(1, unit: "batch"))[.protein] == .missing)
        #expect(batch.portion(1, unit: "cup") == nil)
    }

    @Test func cookHistoryPreservesEachDinersRangeAndMissingNutrients() throws {
        let meal = EntityRow(
            id: "meal-example", title: "Example meal", subtitle: nil, imageURL: nil,
            raw: [
                "date": "2026-01-01",
                "recipes": [
                    [
                        "id": "cook-example", "scale": 2,
                        "recipe": [
                            "id": "recipe-example", "name": "Test loaf", "servings": .null,
                            "yield": [
                                "unit": "g", "value": 300, "upperValue": 400,
                                "servings": ["min": 2, "max": 3],
                            ],
                        ],
                        "scaledTotals": ["macros": ["calories": ["status": "complete", "lower": 1_200]]],
                    ]
                ],
            ])
        let candidate = try #require(MealHistoryExtractor.recipePreparations(from: [meal]).first)
        let nutrition = candidate.nutrition
        #expect(nutrition.yieldGrams == MeasuredBounds(lower: 600, upper: 800))
        #expect(nutrition.servings == MeasuredBounds(lower: 4, upper: 6))
        let first = try #require(nutrition.portion(1, unit: "serving"))
        let second = try #require(nutrition.portion(200, unit: "g"))
        #expect(first.calories == range(200, 300))
        #expect(second.calories == range(300, 400))
        #expect(first.protein == .missing)
        #expect(second.protein == .missing)
    }

    // MARK: Goals

    @Test(arguments: [
        (550.0, 700.0, false, GoalProgress.left(MeasuredBounds(lower: 1_300, upper: 1_450))),
        (550, 700, true, .leftAtMost(1_450)),
        (1_900, 2_100, false, .mayBeOver(left: 100, over: 100)),
        (1_900, 2_100, true, .mayBeOver(left: 100, over: nil)),
        (2_100, 2_200, false, .over(MeasuredBounds(lower: 100, upper: 200))),
        (2_100, 2_200, true, .overAtLeast(100)),
        (2_000, 2_000, false, .left(MeasuredBounds(0))),
    ])
    func budgetStatus(lower: Double, upper: Double, isPartial: Bool, expected: GoalProgress) {
        #expect(
            GoalProgress(intake: range(lower, upper, isPartial: isPartial), goal: .budget(2_000)) == expected)
    }

    @Test(arguments: [
        (94.0, 106.0, false, GoalProgress.mayHaveReached),
        (100, 110, true, .reached),
        (80, 90, false, .short(MeasuredBounds(lower: 10, upper: 20))),
        (80, 90, true, .shortAtMost(20)),
    ])
    func minimumStatus(lower: Double, upper: Double, isPartial: Bool, expected: GoalProgress) {
        #expect(
            GoalProgress(intake: range(lower, upper, isPartial: isPartial), goal: .minimum(100)) == expected)
    }

    @Test func nothingKnownIsNotZeroProgress() {
        #expect(GoalProgress(intake: .missing, goal: .budget(2_000)) == .unknown)
        #expect(GoalProgress(intake: .pending, goal: .budget(2_000)) == .pending)
        #expect(
            GoalProgress(intake: .empty, goal: .budget(2_000)) == .left(MeasuredBounds(2_000)))
    }

    @Test func onlyCompleteIntakeSupportsBalancing() {
        func remaining(_ intake: MeasuredAmount) -> MeasuredBounds? {
            GoalProgress(intake: intake, goal: .budget(2_000)).supportedRemaining
        }
        #expect(remaining(range(550, 700)) == MeasuredBounds(lower: 1_300, upper: 1_450))
        #expect(remaining(range(1_900, 2_100)) == MeasuredBounds(lower: 0, upper: 100))
        #expect(remaining(range(550, 700, isPartial: true)) == nil)
        #expect(remaining(range(1_900, 2_100, isPartial: true)) == nil)
    }

    // MARK: Text

    @Test func textSeparatesRangesUnknownsAndZero() {
        #expect(MeasuredText.label(range(550, 700), style: .calories) == "550–700 kcal")
        #expect(MeasuredText.label(range(82.6, 83.4), style: .calories) == "≈83 kcal")
        #expect(MeasuredText.label(range(12, 12, isPartial: true), style: .grams) == "12+ g")
        #expect(MeasuredText.label(range(0, 0), style: .grams) == "0 g")
        #expect(MeasuredText.label(range(0.4, 0.4), style: .calories) == "<1 kcal")
        #expect(MeasuredText.label(.missing, style: .grams) == "—")
        #expect(MeasuredText.label(.pending, style: .grams) == "Pending")
        #expect(MeasuredText.label(range(99.97, 100.03), style: .grams, target: 100) == "99.97–100.03 g")
    }

    @Test func spokenTextExplainsWhyAFigureIsUncertain() {
        #expect(MeasuredText.spoken(range(550, 700), style: .calories) == "550 to 700 calories")
        #expect(
            MeasuredText.spoken(range(12, 12, isPartial: true), style: .grams)
                == "12 grams known, some values missing")
        #expect(MeasuredText.spoken(.missing, style: .grams) == "not known")
    }

    @Test func goalTextStatesTheDirection() {
        func text(_ intake: MeasuredAmount) -> String {
            GoalProgress(intake: intake, goal: .budget(2_000)).label(style: .calories)
        }
        #expect(text(range(550, 700)) == "1,300–1,450 kcal left")
        #expect(text(range(2_100, 2_200)) == "100–200 kcal over")
        #expect(text(range(550, 700, isPartial: true)) == "1,450 kcal or less left")
        #expect(text(.missing) == "No value recorded")
    }

    // MARK: Contributions

    @Test func contributionsRankKnownFoodsAndListMissingOnesApart() {
        let contributions = NutrientContributions([
            .init(id: 1, name: "Rice", amount: range(200, 200)),
            .init(id: 2, name: "Sauce", amount: range(40, 160)),
            .init(id: 3, name: "Oil", amount: .missing),
            .init(id: 4, name: "Beans", amount: range(200, 210, isPartial: true)),
        ])
        #expect(contributions.ranked.map(\.name) == ["Beans", "Rice", "Sauce"])
        #expect(contributions.widest.map(\.name) == ["Sauce", "Beans"])
        #expect(contributions.incomplete.map(\.name) == ["Beans", "Oil"])
        let leading = NutrientContributions.leading(contributions.ranked, count: 1, by: \.lower)
        #expect(leading.map(\.name) == ["Beans", "Rice"])
    }

    // MARK: Ingredient comparison

    @Test func packageServingPreviewUsesTheServerRangeAndItsOwnEndpointSources() throws {
        let comparison = try #require(
            IngredientNutritionComparison([
                "unit": "g",
                "per100": ["kcal": ["status": "complete", "lower": 400, "upper": 450]],
                "products": [
                    ["productId": "product-a", "name": "Oat clusters", "lowerFor": ["kcal"]],
                    ["productId": "product-b", "name": "Honey clusters", "upperFor": ["kcal"]],
                ],
                "serving": [
                    "nutrition": [
                        "kcal": [
                            "status": "complete", "lower": 240, "upper": 260,
                            "coverage": [
                                "covered": 1, "total": 1, "alternativesCovered": 2, "alternativesTotal": 2,
                                "mean": 250, "lowerProductId": "product-b", "upperProductId": "product-a",
                            ],
                        ]
                    ],
                    "products": [
                        ["productId": "product-a", "upperFor": ["kcal"]],
                        ["productId": "product-b", "lowerFor": ["kcal"]],
                    ],
                ],
            ]))
        let serving = try #require(comparison.comparison(for: "servings"))
        let evidence = try #require(serving.evidence("kcal", quantity: 2))
        #expect(evidence.bounds == MeasuredBounds(lower: 480, upper: 520))
        #expect(evidence.mean == 500)
        #expect(evidence.lowest.flatMap(\.packages).map(\.id) == ["product-b"])
        #expect(evidence.highest.flatMap(\.packages).map(\.id) == ["product-a"])
        let preview = try #require(comparison.preview(quantity: 1, unit: "serving", estimated: false))
        #expect(preview[.calories].bounds == MeasuredBounds(lower: 240, upper: 260))
        #expect(comparison.preview(quantity: 1, unit: "each", estimated: false) == nil)
    }

    @Test func ingredientProductsBoundOneAmountInsteadOfAddingUp() throws {
        let comparison = try #require(
            IngredientNutritionComparison([
                "unit": "g",
                "per100": [
                    "kcal": [
                        "status": "complete", "lower": 100, "upper": 140,
                        "coverage": [
                            "covered": 1, "total": 1, "alternativesCovered": 2, "alternativesTotal": 3,
                            "mean": 120, "lowerProductId": "product-a", "upperProductId": "product-b",
                        ],
                    ],
                    "protein": ["status": "unavailable", "reason": "no_data"],
                ],
                "products": [
                    ["productId": "product-a", "name": "Tofu", "brandName": "Example Mill", "stocked": true],
                    ["productId": "product-b", "name": "Firm tofu", "brandName": .null, "stocked": false],
                    ["productId": "product-c", "name": "Silken tofu", "brandName": .null, "stocked": false],
                ],
            ]))
        let evidence = try #require(comparison.evidence("kcal", quantity: 50))
        #expect(evidence.bounds == MeasuredBounds(lower: 50, upper: 70))
        #expect(comparison.amount("protein", quantity: 50) == .missing)
        #expect(evidence.covered == 2)
        #expect(evidence.total == 3)
        #expect(evidence.mean == 60)
        #expect(evidence.lowest.flatMap(\.packages).map(\.name) == ["Tofu by Example Mill"])
        #expect(evidence.highest.flatMap(\.packages).map(\.name) == ["Firm tofu"])
        #expect(IngredientNutritionComparison(nil) == nil)
    }

    @Test func ingredientEndpointsUseExactMatchesAndGroupPackagesByFormulation() throws {
        let comparison = try #require(
            IngredientNutritionComparison([
                "unit": "ml",
                "per100": [
                    "kcal": [
                        "status": "complete", "lower": 12.004, "upper": 12.0045,
                        "coverage": [
                            "covered": 1, "total": 1, "alternativesCovered": 4, "alternativesTotal": 5,
                            "mean": 12.0042, "lowerProductId": "product-a", "upperProductId": "product-d",
                        ],
                    ],
                    "sodium": [
                        "status": "complete", "lower": 8,
                        "coverage": [
                            "covered": 1, "total": 1, "alternativesCovered": 2, "alternativesTotal": 5,
                        ],
                    ],
                ],
                "products": [
                    [
                        "productId": "product-a", "formulationKey": "product-a",
                        "lowerFor": ["kcal", "sodium"], "upperFor": ["sodium"],
                    ],
                    [
                        "productId": "product-b", "formulationKey": "product-a",
                        "lowerFor": ["kcal", "sodium"], "upperFor": ["sodium"],
                    ],
                    ["productId": "product-c", "formulationKey": "product-c", "lowerFor": ["kcal"]],
                    ["productId": "product-d", "formulationKey": "product-d", "upperFor": ["kcal"]],
                    [
                        "productId": "product-e", "formulationKey": "product-e",
                        "lowerFor": ["sodium"],
                        "display": ["rows": [["key": "kcal", "label": "Calories", "amount": 12.004]]],
                    ],
                ],
            ]))
        let calories = try #require(comparison.evidence("kcal", quantity: 50))
        #expect(calories.bounds == MeasuredBounds(lower: 6.002, upper: 6.00225))
        #expect(
            calories.lowest.map { $0.packages.map(\.id) } == [["product-a", "product-b"], ["product-c"]])
        #expect(calories.highest.flatMap(\.packages).map(\.id) == ["product-d"])
        let sodium = try #require(comparison.evidence("sodium", quantity: 50))
        #expect(sodium.isPoint)
        #expect(sodium.highest.isEmpty)
        #expect(sodium.lowest.map { $0.packages.map(\.id) } == [["product-a", "product-b"], ["product-e"]])

        let preview = try #require(comparison.preview(quantity: 50, unit: "mL", estimated: true))
        #expect(preview.calories.bounds == calories.bounds)
        #expect(preview.calories.hasProxy)
        #expect(preview.hasEstimates)
        #expect(comparison.preview(quantity: 50, unit: "g", estimated: false) == nil)
    }

    @Test func ingredientRecipePresetRequiresOneCommonPointAmountInTheComparisonUnit() throws {
        let comparison = try #require(
            IngredientNutritionComparison([
                "unit": "g", "per100": [:], "products": [["productId": "product-a"]],
            ]))
        let single: JSONValue = ["amounts": [["value": 23.5, "unit": "g", "upperValue": .null]]]
        #expect(comparison.recipeQuantity(from: .array([single, single])) == 23.5)
        #expect(comparison.recipeQuantity(from: .array([single, ["amounts": []]])) == nil)
        let range: JSONValue = ["amounts": [["value": 23.5, "unit": "g", "upperValue": 30]]]
        #expect(comparison.recipeQuantity(from: .array([range])) == nil)
        let volume: JSONValue = ["amounts": [["value": 23.5, "unit": "ml"]]]
        #expect(comparison.recipeQuantity(from: .array([volume])) == nil)
    }
}
