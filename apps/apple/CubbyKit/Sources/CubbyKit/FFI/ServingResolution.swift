import CubbyFFI

/// Translate raw meal recipes and effective recipe field envelopes to the same Rust inputs.
public enum ServingResolution {
    private static func amount(_ value: JSONValue?) -> CubbyFFI.Amount? {
        guard let unit = value?["unit"]?.stringValue, let count = value?["value"]?.doubleValue else {
            return nil
        }
        return .init(unit: unit, value: count, upperValue: value?["upperValue"]?.doubleValue)
    }

    public static func recipe(_ raw: JSONValue) -> IngredientParser.Amount? {
        let field = raw["fields"]?["servings"]
        let count = raw.recordValue("servings")?.doubleValue
        // A missing effective result must stay missing even when a yield is available.
        if field != nil && count == nil { return nil }
        let assignment = field?["current"]?["assignment"]?["kind"]?.stringValue
        let inherited = field != nil && (assignment == nil || assignment == "inherit")
        let yield = raw["yield"]
        let declared = yield?["servings"]
        let amounts =
            [yield].compactMap(amount) + (yield?["equivalents"]?.arrayValue ?? []).compactMap { amount($0) }
        return CubbyFFI.recipeServingBounds(
            effective: count, inherited: inherited,
            declaredMin: declared?["min"]?.doubleValue, declaredMax: declared?["max"]?.doubleValue,
            yields: amounts
        ).map(IngredientParser.Amount.init)
    }

    public static func productGrams(_ raw: JSONValue) -> Double? {
        let food = raw.recordValue("food")
        let serving = food?["brandedFoodInfo"]?["serving"]
        let edges: [ServingEdge] = (raw.recordValue("unitMappings")?.arrayValue ?? []).compactMap { row in
            guard let a = amount(row["a"]), let b = amount(row["b"]) else { return nil }
            return .init(a: a, b: b)
        }
        return CubbyFFI.productServingGrams(
            labelGrams: raw.recordValue("labelNutrition")?["servingGrams"]?.doubleValue,
            edges: edges, size: serving?["serving_size"]?.doubleValue,
            unit: serving?["serving_size_unit"]?.stringValue,
            household: serving?["household_serving_fulltext"]?.stringValue,
            portions: (food?["portionInfoRaw"]?.arrayValue ?? []).compactMap { row in
                guard let amount = row["amount"]?.doubleValue, let grams = row["gram_weight"]?.doubleValue
                else { return nil }
                return .init(amount: amount, modifier: row["modifier"]?.stringValue, gramWeight: grams)
            })
    }
}
