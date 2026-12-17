import CubbyKit
import Testing

@testable import CubbyCooking

@MainActor
struct PreparationProductDecisionsTests {
    @Test func clearingProductPreservesAmountOverridesAndOtherPaths() throws {
        let originals: [String: JSONValue] = [
            "line-a": .object([
                "productId": .string("product-a"), "optionIndex": .number(0), "excluded": .bool(false),
                "amountsOverride": .array([.object(["value": .number(80), "unit": .string("g")])]),
                "retainedFraction": .number(0.5),
            ]),
            "parent/child": .object(["productId": .string("product-b")]),
        ]
        let batch = try snapshot(.object(originals))
        let next = batch.replacingProduct(at: "line-a", with: nil)
        var expected = try #require(originals["line-a"]?.objectValue)
        expected["productId"] = nil
        #expect(next["line-a"] == .object(expected))
        #expect(next["parent/child"] == originals["parent/child"])
        #expect(next.count == originals.count)
        #expect(batch.replacingProduct(at: "parent/child", with: nil)["parent/child"] == nil)
        let body = try batch.updateBody(current: batch, decisions: next)
        #expect(body["id"] == .string("occurrence-a"))
        #expect(body["decisions"] == .object(next))
        #expect(body["expectedBatch"] == .object(["scale": .number(2), "decisions": .object(originals)]))
    }

    @Test func requiresFreshOccurrenceScaleAndEverySavedDecisionToMatch() throws {
        let previous = try snapshot(.null)
        let next = previous.replacingProduct(at: "line-a", with: "product-a")
        let empty = try snapshot(.object([:]))
        #expect(try previous.updateBody(current: empty, decisions: next)["id"] == .string("occurrence-a"))

        let changedDecisions = try snapshot(.object(["other-path": .object(["excluded": .bool(true)])]))
        let changedScale = try snapshot(.null, scale: 3)
        let otherBatch = try snapshot(.null, occurrenceID: "occurrence-b")
        for changed in [changedDecisions, changedScale, otherBatch, nil] {
            #expect(throws: PreparationProductError.self) {
                try previous.updateBody(current: changed, decisions: next)
            }
        }
    }

    @Test func editableRootLinesFollowExplicitChoicesAndKeepRepeatedIngredientsSeparate() throws {
        let amount: JSONValue = .object(["value": .number(80), "unit": .string("g")])
        let ingredient: JSONValue = .object(["id": .string("ingredient-a")])
        let recipe: JSONValue = .object([
            "sections": .array([
                .object([
                    "name": .string("Filling"),
                    "ingredients": .array([
                        .object([
                            "id": .string("line-a"), "ingredient": ingredient,
                            "optional": .bool(true),
                            "options": .array([
                                .object(["ingredient": .object(["id": .string("ingredient-b")])])
                            ]),
                        ]),
                        .object(["id": .string("line-b"), "ingredient": ingredient]),
                        .object(["id": .string("line-c"), "ingredient": ingredient, "optional": .bool(true)]),
                        .object(["id": .string("sub-recipe"), "recipe": .object(["id": .string("recipe-b")])]
                        ),
                    ]),
                ])
            ])
        ])
        let batch = try snapshot(
            .object([
                "line-a": .object([
                    "excluded": .bool(false), "optionIndex": .number(1),
                    "substituteIngredientId": .string("ingredient-a"), "amountsOverride": .array([amount]),
                ])
            ]))
        let lines = batch.lines(in: recipe)
        #expect(lines.map(\.id) == ["line-a", "line-b"])
        #expect(lines.map(\.ingredientID) == ["ingredient-a", "ingredient-a"])
        #expect(lines.first?.amounts == [amount])
    }

    @Test func serverPreviewScalesCaloriesAndPartialProteinBoundsOnce() throws {
        let batch = try snapshot(.null)
        let coverage: JSONValue = .object(["covered": .number(1), "total": .number(2)])
        let response: JSONValue = .object([
            "computed": .object([
                "totals": .object([
                    "nutrition": .object([
                        "kcal": .object([
                            "status": .string("complete"), "lower": .number(40), "upper": .number(60),
                        ]),
                        "protein": .object([
                            "status": .string("partial"), "lower": .number(3), "upper": .number(5),
                            "coverage": coverage,
                        ]),
                    ])
                ])
            ])
        ])
        let totals = batch.preview(MacroRollup(json: response["computed"]?["totals"]))
        #expect(totals.calories.bounds == MeasuredBounds(lower: 80, upper: 120))
        #expect(totals.protein.bounds == MeasuredBounds(lower: 6, upper: 10))
        #expect(totals.protein.isPartial)
    }

    private func snapshot(_ saved: JSONValue, scale: Double = 2, occurrenceID: String = "occurrence-a")
        throws -> PreparationProductDecisions
    {
        try .init(occurrenceID: occurrenceID, recipeID: "recipe-a", scale: scale, decisions: saved)
    }
}
