import CubbyKit
import Foundation
import Testing

@testable import CubbyCooking

@MainActor
struct SharedPortionPlanningTests {
    private func batch(yield: MeasuredBounds? = MeasuredBounds(600), kcal: Double? = 1_200) -> BatchNutrition
    {
        BatchNutrition(
            totals: MacroRollup(manual: kcal.map { ["kcal": $0] } ?? [:]), yieldGrams: yield,
            servings: MeasuredBounds(4))
    }

    private func request(
        unit: String = "g", batch: BatchNutrition? = nil,
        committed: [PortionPlanRequest.CommittedPortion]? = [], shared: Double = 0, isStale: Bool = false,
        remaining: [Double?] = [300, 300]
    ) -> PortionPlanRequest {
        PortionPlanRequest(
            unit: unit, batch: batch ?? self.batch(), committed: committed, sharedGrams: shared,
            isStale: isStale, remainingCalories: remaining)
    }

    private func amounts(_ plan: PortionPlanRequest.Plan) -> [Double]? {
        if case .planned(let amounts, _) = plan { amounts } else { nil }
    }

    @Test func eachUnitDescribesTheSamePortions() throws {
        #expect(request().plan(.fitBudgets) == .planned([150, 150], leftover: 300))
        #expect(request(unit: "serving").plan(.fitBudgets) == .planned([1, 1], leftover: 2))
        // 150 g is 5.29 oz; rounding down keeps both people inside their budgets.
        #expect(try #require(amounts(request(unit: "oz").plan(.fitBudgets))) == [5.2, 5.2])
    }

    @Test func earlierPortionsAndGuestsAreHeldBackInEveryUnit() {
        let earlier = PortionPlanRequest.CommittedPortion(
            amount: .init(value: 1, unit: "serving"), weight: MeasuredBounds(150))
        for (unit, left) in [("g", 300.0), ("serving", 2.0)] {
            let plan = request(unit: unit, committed: [earlier], shared: 150)
            #expect(plan.leftover(assigned: 0) == .init(lower: left))
        }
    }

    /// Two thirds of the batch is gone, so a third is left whether it made 4 servings or 6.
    @Test func weighedPortionsKeepTheirShareOfARangedServingCount() throws {
        let batch = BatchNutrition(
            totals: MacroRollup(manual: ["kcal": 1_200]), yieldGrams: MeasuredBounds(600),
            servings: MeasuredBounds(lower: 4, upper: 6))
        func left(grams: Double) -> RecipePortion.Bounds? {
            let earlier = PortionPlanRequest.CommittedPortion(
                amount: .init(value: grams, unit: "g"), weight: MeasuredBounds(grams))
            return request(unit: "serving", batch: batch, committed: [earlier]).leftover(assigned: 0)
        }
        #expect(left(grams: 450) == .init(lower: 1, upper: 1.5))
        let third = try #require(left(grams: 400))
        #expect(abs(third.lower - 4.0 / 3) < 1e-5)
        let most = try #require(third.upper)
        #expect(abs(most - 2) < 1e-5)

        let earlier = PortionPlanRequest.CommittedPortion(
            amount: .init(value: 400, unit: "g"), weight: MeasuredBounds(400))
        let plan = request(
            unit: "serving", batch: batch, committed: [earlier], remaining: [150, 150]
        ).plan(.fitBudgets)
        #expect(try #require(amounts(plan)) == [0.5, 0.5])
    }

    @Test func earlierServingsKeepTheirShareOfARangedYield() {
        let earlier = PortionPlanRequest.CommittedPortion(
            amount: .init(value: 3, unit: "serving"), weight: MeasuredBounds(lower: 375, upper: 525))
        let plan = request(
            batch: batch(yield: MeasuredBounds(lower: 500, upper: 700)), committed: [earlier])
        #expect(plan.leftover(assigned: 0) == .init(lower: 125, upper: 175))
    }

    @Test func theBalanceUsesTheChosenUnitWhenWeightCannotConvert() throws {
        let rangedYield = batch(yield: MeasuredBounds(lower: 500, upper: 700))
        let served = [DiaryAmount(value: 1, unit: "serving"), DiaryAmount(value: 1, unit: "serving")]
        func balance(_ unit: String, _ batch: BatchNutrition, loaded: Bool = true) -> BatchBalance? {
            BatchBalance(
                serving: served, unit: unit, batch: batch, committed: loaded ? [] : nil, sharedGrams: 0)
        }
        let servings = try #require(balance("serving", rangedYield))
        #expect(servings.unit == "serving")
        #expect(servings.left == .init(lower: 2))
        // The same plates weigh half of whatever the batch made.
        #expect(balance("g", rangedYield)?.left == .init(lower: 250, upper: 350))
        // Without a cooked weight, grams fall back to servings.
        #expect(balance("g", batch(yield: nil))?.unit == "serving")
        #expect(balance("serving", rangedYield, loaded: false) == nil)
    }

    @Test func missingWeightsYieldsAndCaloriesDoNotProduceAFit() {
        let unweighed = PortionPlanRequest.CommittedPortion(
            amount: .init(value: 1, unit: "bowl"), weight: nil)
        for blocked in [
            request(committed: nil), request(committed: [unweighed]), request(batch: batch(yield: nil)),
            request(batch: batch(kcal: nil)), request(isStale: true), request(remaining: [300, nil]),
        ] {
            #expect(amounts(blocked.plan(.fitBudgets)) == nil)
        }
        // Servings still work without a cooked weight.
        #expect(
            request(unit: "serving", batch: batch(yield: nil)).plan(.fitBudgets)
                == .planned([1, 1], leftover: 2))
    }

    @Test func aReplacedPortionDoesNotCountAgainstItsOwnBudget() throws {
        let foods = try [food("saved", kcal: 500), food("lunch", kcal: 700)]
        let target = NutritionBudgetTarget(calories: 2_000, protein: 0, carbs: 0, fat: 0)
        func remaining(_ foods: [MealNutritionFood], without id: String? = nil) -> Double? {
            NutritionDiaryModel.remainingCalories(foods: foods, target: target) { $0.foodEntryID == id }
        }
        #expect(remaining(foods) == 800)
        #expect(remaining(foods, without: "saved") == 1_300)
        #expect(remaining([]) == 2_000)
        #expect(try remaining(foods + [food("guess", kcal: 100, isEstimate: true)]) == nil)
        #expect(try remaining([food("big", kcal: 2_500)]) == 0)
        #expect(
            NutritionDiaryModel.remainingCalories(foods: foods, target: nil, replacing: { _ in false }) == nil
        )
    }

    private func food(_ id: String, kcal: Int, isEstimate: Bool = false) throws -> MealNutritionFood {
        let none = #"{"status":"unavailable","reason":"no_data"}"#
        let known =
            #"{"status":"complete","lower":\#(kcal),"upper":null,"coverage":{"covered":1,"total":1}}"#
        return try JSONDecoder.cubby().decode(
            MealNutritionFood.self,
            from: Data(
                """
                {"sourceKind":"manual","id":"\(id)","name":"Example food","isEstimate":\(isEstimate),
                 "meal":{"id":"MEL-0001","displayName":"Lunch","name":"Lunch","date":"2027-01-03","fields":{"mealType":"lunch"}},
                 "grams":null,"weight":\(none),"batchShare":\(none),"amount":null,
                 "totals":{"cost":\(none),"nutrition":{},"macros":{
                   "calories":\(known),"protein":\(none),"carbs":\(none),"fat":\(none),"partial":true}},
                 "intakeState":"planned","intakeIntent":"planned","intakeSource":"explicit",
                 "nextTransitionAt":null,"nutrients":{"kcal":\(kcal)}}
                """.utf8))
    }
}
