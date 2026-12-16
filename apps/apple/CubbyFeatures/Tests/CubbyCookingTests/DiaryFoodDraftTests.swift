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
                 "meal":{"id":"MEL-0001","name":"Lunch","date":"2027-01-03","fields":{"mealType":"lunch"}},
                 "grams":null,"weight":\(unavailable),"batchShare":\(unavailable),
                 "totals":{"cost":\(unavailable),"nutrition":{},"macros":{
                   "calories":\(unavailable),"protein":\(unavailable),"carbs":\(unavailable),
                   "fat":\(unavailable),"partial":true}},
                 "intakeState":"logged","intakeIntent":null,"intakeSource":"explicit","nextTransitionAt":null,
                 "amount":{"value":100,"unit":"\(unit)"},"nutrients":{"kcal":80},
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
            #expect(entry["amount"]?["unit"] == .string(unit))
        }
        #expect(copy["id"] == nil)
        #expect(copy["ledgerPartyId"] == .string("person-b"))
        #expect(edit["id"] == .string("original-entry"))
        #expect(edit["amount"]?["value"] == .number(125))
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
}
