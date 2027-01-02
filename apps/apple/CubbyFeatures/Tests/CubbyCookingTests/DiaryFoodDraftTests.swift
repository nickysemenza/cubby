import CubbyKit
import Foundation
import Testing

@testable import CubbyCooking

struct DiaryFoodDraftTests {
    @Test(arguments: ["g", "ml"])
    func usdaSnapshotKeepsItsSourceAcrossCopyAndEdit(unit: String) throws {
        let unavailable = #"{"status":"unavailable","reason":"no_data"}"#
        let snapshot = try JSONDecoder.cubby().decode(
            MealNutritionFood.self,
            from: Data(
                """
                {"sourceKind":"manual","id":"original-entry","name":"Example food","isEstimate":false,
                 "meal":{"id":"MEL-0001","displayName":"Lunch","name":"Lunch","date":"2027-01-03","fields":{"mealType":"lunch"}},
                 "grams":null,"weight":\(unavailable),"batchShare":\(unavailable),
                 "totals":{"cost":\(unavailable),"nutrition":{},"macros":{
                   "calories":\(unavailable),"protein":\(unavailable),"carbs":\(unavailable),
                   "fat":\(unavailable),"partial":true}},
                 "intakeState":"logged","intakeIntent":null,"intakeSource":"explicit","nextTransitionAt":null,
                 "amount":{"value":100,"unit":"\(unit)"},"nutrients":{"kcal":80},
                 "usda":{"food":{"fdcId":1234,"dataType":"branded_food","dataTypeLabel":"Branded",
                   "description":"Example food"},"basis":{"value":100,"unit":"\(unit)"},
                   "nutritionInfo":{"nutrientSummary":[],"nutrientsPer100":{}},"portionDescription":"Example named portion"},
                 "nutritionProvenance":{"source":"usda","detail":null,"usda":{
                   "fdcId":1234,"dataType":"branded_food","dataTypeLabel":"Branded","description":"Example food"}}}
                """.utf8))
        let draft = try #require(DiaryLogDraft(food: snapshot, personID: "person-a"))
        let copy = try #require(draft.entries(for: [("person-b", (100, unit), 1)]).first)
        let edit = try #require(
            draft.entries(
                for: [("person-a", (125, unit), 1)], editingID: snapshot.foodEntryID
            ).first)

        for entry in [copy, edit] {
            #expect(entry["sourceKind"] == .string("usda"))
            #expect(entry["fdcId"] == .number(1234))
            #expect(entry["nutrients"] == nil)
            #expect(entry["portionDescription"] == .string("Example named portion"))
            #expect(entry["amount"]?["unit"] == .string(unit))
        }
        #expect(copy["id"] == nil)
        #expect(copy["ledgerPartyId"] == .string("person-b"))
        #expect(edit["id"] == .string("original-entry"))
        #expect(edit["amount"]?["value"] == .number(125))
    }

    @Test func usdaPortionsKeepDistinctWeightsAlongsideAnExplicitServing() {
        let portions: [(Double, String?, Double)] = [
            (2, "thin slice", 27),
            (1, "thick slice", 24),
            (1, nil, 16),
            (1, "slice", 15),
            (1, "slice", 20),
        ]
        let mass = RecipeScaling.foodBasis(size: 30, unit: "g", portions: portions)
        #expect(mass.unit == "g")
        #expect(mass.serving == 30)
        #expect(mass.options.map(\.label) == ["thick slice", "thin slice"])
        #expect(mass.options.map(\.grams) == [24, 13.5])
        if let thin = mass.options.last {
            #expect(RecipeScaling.servingAmount(thin.grams, unit: mass.unit, count: 1.5) == 20.25)
        }
        let volume = RecipeScaling.foodBasis(size: 80, unit: "ml", portions: portions)
        #expect(volume.unit == "ml")
        #expect(volume.serving == 80)
        #expect(volume.options.isEmpty)
    }

    @Test func recentUsdaRepeatKeepsTheStoredMassAndPortionName() throws {
        let out = try JSONDecoder.cubby().decode(
            DiaryRecentFoodsOut.self,
            from: Data(
                """
                {"windowFrom":"2026-12-14","windowTo":"2027-01-03","recent":[],"frequent":[
                  {"key":"usda:1234","name":"Example food",
                   "source":{"sourceKind":"manual","name":"Example food","nutrients":{},
                     "fdcId":1234,"portionDescription":"Thin slice"},
                   "amount":{"value":20.25,"unit":"g"},"amountLoggedBy":"person-a","isEstimate":false,
                   "evidence":null,"timesLogged":1,"lastLoggedOn":"2027-01-03"},
                  {"key":"product:PRD-0001","name":"Example product",
                   "source":{"sourceKind":"product","productId":"PRD-0001"},
                   "amount":{"value":75,"unit":"g"},"amountLoggedBy":null,"isEstimate":false,
                   "evidence":null,"timesLogged":1,"lastLoggedOn":"2027-01-03"},
                  {"key":"recipe:RCP-0001","name":"Example recipe",
                   "source":{"sourceKind":"recipe","recipeId":"RCP-0001"},
                   "amount":null,"amountLoggedBy":null,"isEstimate":false,
                   "evidence":null,"timesLogged":1,"lastLoggedOn":"2027-01-03"}]}
                """.utf8))
        let foods = out.frequent.compactMap(RecentFrequentFood.init)
        #expect(foods.map(\.id) == ["usda:1234", "product:PRD-0001"])
        let recent = try #require(foods.first)
        #expect(recent.lastEaterID == "person-a")
        let draft = recent.draft(for: "person-a")
        let entry = try #require(draft.entries(for: [("person-a", recent.lastAmount, 1)]).first)
        #expect(entry["sourceKind"] == .string("usda"))
        #expect(entry["amount"] == ["value": 20.25, "unit": "g"])
        #expect(entry["portionDescription"] == .string("Thin slice"))

        let product = try #require(foods.last)
        #expect(product.fdcID == nil)
    }

    @Test func amountLessRecentManualFoodKeepsNullAmountAndScalesForTheSecondPerson() throws {
        let recent = RecentFrequentFood(
            id: "manual:example", name: "Example", source: .manual(nutrients: ["kcal": 80]),
            lastAmount: nil, lastEaterID: "person-a", count: 2, lastDate: "2027-01-03", isEstimate: true)
        let draft = recent.draft(for: "person-a")
        let entries = try draft.entries(for: [("person-a", nil, 1), ("person-b", nil, 0.5)])
        #expect(entries.map { $0["amount"] } == [.null, .null])
        #expect(entries.map { $0["nutrients"]?["kcal"] } == [.number(80), .number(40)])
    }

    @Test func recentLinkedFoodKeepsTheProductAndUsesTheEditedPortion() throws {
        let recent = RecentFrequentFood(
            id: "product:PRD-0001", name: "Example", source: .product(id: "PRD-0001"),
            lastAmount: (100, "g"), lastEaterID: "person-a", count: 2, lastDate: "2027-01-03",
            isEstimate: false)
        let draft = recent.draft(for: "person-a")
        let entry = try #require(draft.entries(for: [("person-b", (75, "g"), 1)]).first)
        #expect(entry["productId"] == .string("PRD-0001"))
        #expect(entry["amount"]?["value"] == .number(75))
    }

    @Test(arguments: ["", "0", "-10", "abc"])
    func manualFoodWithOriginalAmountRejectsInvalidOrNonPositiveEdit(badInput: String) {
        let manual = DiaryLogDraft(
            id: "manual:1", name: "Synthetic bowl",
            source: .manual(nutrients: ["kcal": 200]),
            personID: "person-a",
            amount: DiaryAmount(value: 100, unit: "g"),
            isEstimate: false)

        let resolved = DiaryMoveCopySheet.resolveDrafts(
            [manual],
            included: [manual.id],
            amountTexts: [manual.id: badInput],
            diner: .person("person-a"),
            people: ["person-a"])
        #expect(resolved == nil)
    }

    @Test func manualFoodAmountAcceptsLocaleDecimalCommaAndScalesNutrients() throws {
        let original = DiaryAmount(value: 100, unit: "g")
        let manual = DiaryLogDraft(
            id: "manual:1", name: "Synthetic bowl",
            source: .manual(nutrients: ["kcal": 200]),
            personID: "person-a",
            amount: original,
            isEstimate: false)

        let resolved = try #require(
            DiaryMoveCopySheet.resolveDrafts(
                [manual],
                included: [manual.id],
                amountTexts: [manual.id: "125,5"],
                diner: .person("person-a"),
                people: ["person-a"],
                locale: Locale(identifier: "fr_FR")))
        let draft = try #require(resolved.first)
        #expect(draft.amount == DiaryAmount(value: 125.5, unit: "g"))
        let entry = draft.entry(originalAmount: original)
        #expect(entry["nutrients"]?["kcal"] == .number(251))
    }

    @Test func amountLessManualFoodStillResolvesInMoveCopySheet() throws {
        let manual = DiaryLogDraft(
            id: "manual:2", name: "Synthetic snack",
            source: .manual(nutrients: ["kcal": 150]),
            personID: "person-a",
            amount: nil,
            isEstimate: true)

        let resolved = try #require(
            DiaryMoveCopySheet.resolveDrafts(
                [manual],
                included: [manual.id],
                amountTexts: [manual.id: ""],
                diner: .person("person-a"),
                people: ["person-a"]))
        #expect(resolved.count == 1)
        #expect(resolved.first?.amount == nil)
    }
}
