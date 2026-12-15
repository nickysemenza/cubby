import CubbyKit
import Testing

@testable import CubbyCooking

/// Ranges, missing values and goal status. Every figure is synthetic.
@MainActor
struct MeasuredAmountTests {
    private func range(_ lower: Double, _ upper: Double, isPartial: Bool = false) -> MeasuredAmount {
        MeasuredAmount(MeasuredBounds(lower: lower, upper: upper), isPartial: isPartial)
    }

    // MARK: Arithmetic

    @Test func addingKeepsBothEndsAndRecordsWhatIsMissing() {
        #expect(range(250, 300) + range(300, 400) == range(550, 700))
        #expect(range(5, 6) + .missing == range(5, 6, isPartial: true))
        #expect(MeasuredAmount.empty + range(5, 6) == range(5, 6))
        #expect((MeasuredAmount.missing + .missing).total == nil)
        #expect(MeasuredAmount.empty.total == MeasuredBounds(0))
        #expect((range(5, 6) + .pending).isPartial)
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
        #expect(day[.calories] == range(500, 500))
        #expect(day[.protein] == range(0, 0, isPartial: true))
        #expect(day[.fat] == .missing)
        #expect(day.label(.fat) == "—")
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
        #expect(comparison.amount("kcal", quantity: 50) == range(50, 70))
        #expect(comparison.amount("protein", quantity: 50) == .missing)
        #expect(comparison.calorieCoverage?.known == 2)
        #expect(comparison.calorieCoverage?.total == 3)
        #expect(comparison.meanCalories == 120)
        #expect(comparison.lowestCalorieProduct == "Tofu by Example Mill")
        #expect(comparison.highestCalorieProduct == "Firm tofu")
        #expect(IngredientNutritionComparison(nil) == nil)
    }
}
