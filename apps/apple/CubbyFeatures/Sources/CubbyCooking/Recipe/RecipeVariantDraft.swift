import CubbyKit
import Foundation

/// Recipe detail uses hydrated references. Variant input needs their public IDs and fresh
/// section, line and option identities, while keeping the source's quantities and provenance.
enum RecipeVariantDraft {
    static func make(name: String, from raw: JSONValue) throws -> RecipeSaveAsVariantInputRecipe {
        let sections = try (raw["sections"]?.arrayValue ?? []).map(section)
        return try .init(
            name: name, meta: field(raw["meta"]), yield: field(raw["yield"]),
            servings: field(raw.recordValue("servings")), tags: field(raw.recordValue("tags")),
            notes: field(raw["notes"]), sections: sections,
            defaultSubstituteIngredientId: field(raw["defaultSubstituteIngredientId"]),
            isStaple: raw["isStaple"]?.boolValue)
    }

    private static func section(_ raw: JSONValue) throws -> RecipeSectionInput {
        let lines = try (raw["ingredients"]?.arrayValue ?? []).map(line)
        let instructions = try (raw["instructions"]?.arrayValue ?? []).map { instruction in
            RecipeInstructionInput(instruction: try required(instruction["instruction"]))
        }
        return try .init(
            name: field(raw["name"]), ingredients: lines.isEmpty ? nil : lines,
            instructions: instructions.isEmpty ? nil : instructions)
    }

    private static func line(_ raw: JSONValue) throws -> RecipeIngredientInput {
        let amounts: [PositiveAmount] = try required(raw["amounts"])
        let options = try raw["options"]?.arrayValue?.map(option)
        switch raw["type"]?.stringValue {
        case "ingredient":
            return try .ingredient(
                .init(
                    ingredientId: target(raw, kind: "ingredient"), recipeId: JSONNull(), amounts: amounts,
                    options: options, rawLine: field(raw["rawLine"]), modifier: field(raw["modifier"]),
                    parserVersion: field(raw["parserVersion"]), optional: raw["optional"]?.boolValue,
                    usage: field(raw["usage"]), form: field(raw["form"]),
                    densityQualifier: field(raw["densityQualifier"]),
                    itemsRelation: field(raw["itemsRelation"]),
                    quantity: field(raw["quantity"]), parseQuality: parseQuality(raw["parseQuality"]),
                    retainedFraction: field(raw["retainedFraction"])))
        case "recipe":
            return try .recipe(
                .init(
                    recipeId: target(raw, kind: "recipe"), ingredientId: JSONNull(), amounts: amounts,
                    options: options, rawLine: field(raw["rawLine"]), modifier: field(raw["modifier"]),
                    parserVersion: field(raw["parserVersion"]), optional: raw["optional"]?.boolValue,
                    usage: field(raw["usage"]), form: field(raw["form"]),
                    densityQualifier: field(raw["densityQualifier"]),
                    itemsRelation: field(raw["itemsRelation"]),
                    quantity: field(raw["quantity"]), parseQuality: parseQuality(raw["parseQuality"]),
                    retainedFraction: field(raw["retainedFraction"])))
        default: throw InvalidDraft()
        }
    }

    private static func option(_ raw: JSONValue) throws -> RecipeLineOptionInput {
        let amounts = try raw["amounts"]?.decoded([PositiveAmount].self)
        switch raw["type"]?.stringValue {
        case "ingredient":
            return try .ingredient(
                .init(
                    ingredientId: target(raw, kind: "ingredient"), amounts: amounts,
                    quantity: field(raw["quantity"]), modifier: field(raw["modifier"])))
        case "recipe":
            return try .recipe(
                .init(
                    recipeId: target(raw, kind: "recipe"), amounts: amounts,
                    quantity: field(raw["quantity"]), modifier: field(raw["modifier"])))
        default: throw InvalidDraft()
        }
    }

    private static func parseQuality(_ raw: JSONValue?) throws -> NativeField<StoredParseQualityInput?> {
        guard let raw, raw != .null else { return .absent }
        return try .value(
            .init(
                confidence: required(raw["confidence"]), fell_back: required(raw["fell_back"]),
                unparsed_digit: required(raw["unparsed_digit"]),
                ambiguous_unit: raw["ambiguous_unit"]?.boolValue,
                compound_sum: raw["compound_sum"]?.boolValue,
                container_size: raw["container_size"]?.boolValue,
                alternate_items: raw["alternate_items"]?.boolValue))
    }

    private static func target(_ raw: JSONValue, kind: String) throws -> String {
        try required(raw[kind]?["id"] ?? raw["\(kind)Id"])
    }

    private static func required<Value: Decodable>(_ value: JSONValue?) throws -> Value {
        guard let value else { throw InvalidDraft() }
        return try value.decoded()
    }

    private static func field<Value: Decodable & Sendable>(_ value: JSONValue?) throws -> NativeField<Value?>
    {
        guard let value, value != .null else { return .absent }
        return .value(try value.decoded())
    }

    private struct InvalidDraft: LocalizedError {
        var errorDescription: String? {
            "The recipe has an incomplete ingredient or instruction. Reopen the recipe after fixing it."
        }
    }
}
