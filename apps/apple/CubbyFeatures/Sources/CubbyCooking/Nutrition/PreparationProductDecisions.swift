import CubbyKit
import Foundation

struct PreparationProductDecisions: Hashable {
    struct Line: Identifiable, Equatable {
        let id: String
        let ingredientID: String
        let section: String?
        let amounts: [JSONValue]

        var context: String {
            let labels = amounts.compactMap { amount -> String? in
                guard let value = amount["value"]?.doubleValue,
                    let unit = amount["unit"]?.stringValue
                else { return nil }
                if let upper = amount["upperValue"]?.doubleValue {
                    return "\(ValueFormat.number(value))–\(ValueFormat.amount(unit: unit, value: upper))"
                }
                return ValueFormat.amount(unit: unit, value: value)
            }
            return ([section].compactMap { $0 } + labels).joined(separator: " · ")
        }
    }

    let occurrenceID: String
    let recipeID: String
    let scale: Double
    let saved: [String: JSONValue]

    init(occurrenceID: String, recipeID: String, scale: Double, decisions: JSONValue) throws {
        guard decisions == .null || decisions.objectValue != nil else {
            throw PreparationProductError.invalidDecisions
        }
        self.occurrenceID = occurrenceID
        self.recipeID = recipeID
        self.scale = scale
        self.saved = decisions.objectValue ?? [:]
    }

    init(_ details: GetMealPreparationsOutPreparationsItem) throws {
        try self.init(
            occurrenceID: details.mealRecipeId, recipeID: details.recipe.id, scale: details.scale,
            decisions: JSONValue(encoding: details)["decisions"] ?? .null)
    }

    /// Only root lines whose ingredient target can be identified from this recipe record.
    func lines(in recipe: JSONValue) -> [Line] {
        (recipe["sections"]?.arrayValue ?? []).flatMap { section in
            (section["ingredients"]?.arrayValue ?? []).compactMap { line -> Line? in
                guard let path = line["id"]?.stringValue else { return nil }
                let decision = saved[path]
                guard !(decision?["excluded"]?.boolValue ?? line["optional"]?.boolValue ?? false)
                else { return nil }

                var target = line
                if let rawIndex = decision?["optionIndex"]?.doubleValue,
                    let index = Int(exactly: rawIndex), index > 0
                {
                    let options = line["options"]?.arrayValue ?? []
                    if options.indices.contains(index - 1) { target = options[index - 1] }
                }
                guard
                    let ingredientID =
                        decision?["substituteIngredientId"]?.stringValue
                        ?? target["ingredient"]?["id"]?.stringValue
                else { return nil }

                let amounts =
                    decision?["amountsOverride"]?.arrayValue
                    ?? (decision?["substituteIngredientId"] != nil ? line : target)["amounts"]?.arrayValue
                    ?? []
                return Line(
                    id: path, ingredientID: ingredientID, section: section["name"]?.stringValue,
                    amounts: amounts)
            }
        }
    }

    func replacingProduct(at path: String, with productID: String?) -> [String: JSONValue] {
        var decisions = saved
        var line = decisions[path]?.objectValue ?? [:]
        line["productId"] = productID.map(JSONValue.string)
        decisions[path] = line.isEmpty ? nil : .object(line)
        return decisions
    }

    func updateBody(current: Self?, decisions: [String: JSONValue]) throws -> JSONValue {
        guard current == self else { throw PreparationProductError.batchChanged }
        return .object(["id": .string(occurrenceID), "decisions": .object(decisions)])
    }

    func previewBody(decisions: [String: JSONValue]) -> JSONValue {
        .object(["id": .string(recipeID), "decisions": .object(decisions)])
    }

    func preview(from result: JSONValue) throws -> MacroRollup {
        guard let totals = result["computed"]?["totals"], totals.objectValue != nil else {
            throw PreparationProductError.missingPreview
        }
        return MacroRollup(json: totals).scaled(by: scale)
    }
}

enum PreparationProductError: LocalizedError {
    case invalidDecisions
    case recipeUnavailable
    case ingredientUnavailable
    case missingPreview
    case batchChanged

    var errorDescription: String? {
        switch self {
        case .invalidDecisions: "Could not read the saved batch choices."
        case .recipeUnavailable: "Could not load this batch’s recipe ingredients."
        case .ingredientUnavailable: "Could not load linked products for this batch."
        case .missingPreview: "Could not calculate the batch estimate."
        case .batchChanged: "This batch changed. Reopen it to review the latest choices before saving."
        }
    }
}
