import CubbyKit
import Testing

@testable import CubbyCooking

struct QuantityDisplayTests {
    @Test func hidesUnitsBelowTheirDisplayPrecision() throws {
        let grams = IngredientParser.Amount(unit: "g", value: 1, upperValue: 3)
        let kilograms = try #require(RecipePortion.convert(grams, to: "kg"))
        let pounds = try #require(RecipePortion.convert(grams, to: "lb"))
        let milliliters = IngredientParser.Amount(unit: "mL", value: 1, upperValue: 3)
        let liters = try #require(RecipePortion.convert(milliliters, to: "L"))
        #expect(QuantityDisplay.equivalentLabel(liters) == nil)
        #expect(QuantityDisplay.equivalentLabel(kilograms) == nil)
        #expect(QuantityDisplay.equivalentLabel(pounds) == nil)
        #expect(QuantityDisplay.equivalentLabel(grams) == "1 g – 3 g")
    }
}
