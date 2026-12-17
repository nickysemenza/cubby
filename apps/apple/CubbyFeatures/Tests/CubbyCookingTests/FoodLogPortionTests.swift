import CubbyKit
import Testing

@testable import CubbyCooking

@MainActor
struct FoodLogPortionTests {
    @Test func switchingNamedServingAndPackageUnitsKeepsTheEnteredMass() throws {
        let options = RecipeScaling.foodBasis(
            size: 30, unit: "g", portions: [(1, "Thin slice", 13.5)]
        ).options
        let named = try #require(options.first)
        let context = FoodPortionContext(
            serving: .init(value: 30, unit: "g"), servingDescription: "2 crackers",
            mappedUnits: ["pack": .init(value: 135, unit: "g")], namedOptions: options)
        let editable = FoodPortionContext.Draft(.init(value: 20.25, unit: "g"))
        let namedDraft = context.changing(editable, to: .named(named))
        #expect(namedDraft.count == 1.5)
        #expect(context.stored(namedDraft) == .init(value: 20.25, unit: "g"))
        let serving = context.changing(namedDraft, to: .custom("serving"))
        #expect(serving.count == 0.675)
        #expect(context.label(for: .custom("serving")).contains("2 crackers"))
        let package = context.changing(serving, to: .custom("pack"))
        #expect(context.resolved(package)?.value == 20.25)
        #expect(context.stored(package)?.unit == "pack")
        #expect(context.changing(package, to: .custom("ml")).count == nil)
    }

    @Test func conflictingPackageConversionsDoNotOfferAPackagePortion() {
        let raw: JSONValue = [
            "packageForm": "bag",
            "unitMappings": [
                ["a": ["value": 1, "unit": "bag"], "b": ["value": 90, "unit": "g"]],
                ["a": ["value": 1, "unit": "bag"], "b": ["value": 110, "unit": "g"]],
                ["a": ["value": 2, "unit": "package"], "b": ["value": 300, "unit": "g"]],
            ],
        ]
        let mappings = FoodIdentityPresentation.mappedPortions(raw, serving: nil)
        #expect(mappings["bag"] == nil)
        #expect(mappings["package"] == DiaryAmount(value: 150, unit: "g"))
    }

    @Test func directUsdaRecordsUseTheirVolumeBasis() {
        let context = FoodPortionContext(
            basisUnit: "ml", serving: .init(value: 250, unit: "ml"), allowsCustomUnits: false)
        let draft = FoodPortionContext.Draft(.init(value: 125, unit: "ml"))
        let serving = context.changing(draft, to: .custom("serving"))
        #expect(serving.count == 0.5)
        #expect(context.stored(serving) == .init(value: 125, unit: "ml"))
    }

    @Test func historyMustMatchBothTheSubjectAndTheDiner() {
        let requested = DiaryHistorySubjectInput.product(.init(productId: ProductCode(rawValue: "PRD-0001")))
        let other = DiaryHistorySubjectInput.product(.init(productId: ProductCode(rawValue: "PRD-0002")))
        let request = FoodPortionHistoryRequest(subject: requested, personIDs: ["person-a"], slot: .lunch)
        #expect(request.accepts(subject: requested, personID: "person-a"))
        #expect(!request.accepts(subject: requested, personID: "person-b"))
        #expect(!request.accepts(subject: other, personID: "person-a"))
    }
}
