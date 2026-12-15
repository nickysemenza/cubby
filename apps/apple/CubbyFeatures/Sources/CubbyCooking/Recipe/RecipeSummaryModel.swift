import CubbyKit
import Foundation

/// A recipe as the Summary reads it: every ingredient line with its canonical mass (from a
/// mass amount the line already carries), its volume amount, whether it is a sub-recipe, and the
/// recipe-level cost and energy estimates. Scaling % is mass over the anchor line's mass, so it
/// is the same at every scale. Nothing here estimates a mass a line does not state; a line
/// without one is a data gap (◐) and makes the total a floor.
struct RecipeSummaryModel {
    struct RelatedRecipe: Identifiable {
        let id: String
        let name: String?
    }

    static func forkSource(in raw: JSONValue) -> RelatedRecipe? {
        guard let id = raw.recordValue("forkedFromRecipeId")?.stringValue else { return nil }
        return .init(id: id, name: raw.recordValue("forkedFromRecipeName")?.stringValue)
    }

    static func variants(in raw: JSONValue, adding saved: RelatedRecipe?) -> [RelatedRecipe] {
        let variants = (raw["variants"]?.arrayValue ?? []).compactMap { value -> RelatedRecipe? in
            guard let id = value["id"]?.stringValue else { return nil }
            return .init(id: id, name: value["name"]?.stringValue)
        }
        if let saved, !variants.contains(where: { $0.id == saved.id }) { return variants + [saved] }
        return variants
    }

    static func yieldGrams(in raw: JSONValue?) -> Double? {
        guard let yield = raw?["yield"], yield != .null else { return nil }
        for amount in [yield] + (yield["equivalents"]?.arrayValue ?? []) {
            guard let value = amount["value"]?.doubleValue,
                let unit = amount["unit"]?.stringValue,
                let factor = massUnits[unit.lowercased()]
            else { continue }
            return amount["upperValue"]?.doubleValue == nil ? value * factor : nil
        }
        return nil
    }

    static func warningMessages(in raw: JSONValue?) -> [String] {
        if let warnings = raw?["warnings"]?.arrayValue {
            return warnings.compactMap { $0["message"]?.stringValue }
        }
        // Native recipe detail does not expose the nutrition capability. Use the authored
        // serving and yield when both are known; preparation detail supplies server warnings.
        guard
            let servings = raw?.recordValue("servings")?.doubleValue
                ?? raw?["yield"]?["servings"]?["min"]?.doubleValue,
            servings > 0, let grams = yieldGrams(in: raw)
        else { return [] }
        let perServing = grams / servings
        guard perServing < 10 || perServing > 2000 else { return [] }
        let amount = ValueFormat.amount(unit: "g", value: perServing)
        return ["One serving works out to \(amount). Check the servings and yield."]
    }

    struct Line: Identifiable, Hashable {
        let id: Int
        let sectionID: Int
        let name: String
        let modifier: String?
        let amounts: [IngredientParser.Amount]
        /// Grams at 1×, from a mass amount on the line; nil when the line states none.
        let grams: Double?
        /// The first volume amount on the line, as written.
        let volume: IngredientParser.Amount?
        /// The sub-recipe this line makes, when it is one.
        let subRecipeID: String?
    }

    struct Section: Identifiable, Hashable {
        let id: Int
        let name: String?
        let lines: [Line]
        var grams: Double { lines.compactMap(\.grams).reduce(0, +) }
        var isPartial: Bool { lines.contains { $0.grams == nil } }
    }

    let plan: RecipeCookPlan
    let sections: [Section]
    let cost: SummaryEstimate?
    let calories: SummaryEstimate?
    let headnote: String?

    init(plan: RecipeCookPlan, raw: JSONValue) {
        self.plan = plan
        let rawSections = raw["sections"]?.arrayValue ?? []
        sections = plan.sections.map { section in
            let rawLines =
                section.id < rawSections.count
                ? rawSections[section.id]["ingredients"]?.arrayValue ?? [] : []
            let lines = section.ingredients.enumerated().map { index, line in
                let rawLine: JSONValue = index < rawLines.count ? rawLines[index] : .null
                let isRecipe = rawLine["type"]?.stringValue == "recipe"
                return Line(
                    id: line.id, sectionID: section.id, name: line.name, modifier: line.modifier,
                    amounts: line.amounts,
                    grams: line.amounts.lazy.compactMap(Self.grams).first,
                    volume: line.amounts.first { Self.volumeUnits.contains($0.unit.lowercased()) },
                    subRecipeID: isRecipe ? rawLine["recipe"]?["id"]?.stringValue : nil)
            }
            return Section(id: section.id, name: section.name, lines: lines)
        }
        cost = SummaryEstimate(raw["totals"]?["cost"])
        calories = SummaryEstimate(raw["totals"]?["macros"]?["calories"])
        headnote = (raw.recordValue("description") ?? raw["description"])?.stringValue
            .flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
    }

    var lines: [Line] { sections.flatMap(\.lines) }
    var totalGrams: Double { sections.reduce(0) { $0 + $1.grams } }
    var massIsPartial: Bool { lines.contains { $0.grams == nil } }
    var subRecipes: [Line] { lines.filter { $0.subRecipeID != nil } }

    /// The default 100% line: the heaviest line, as a baker's formula anchors on its flour.
    var defaultAnchorID: Int? {
        lines.filter { ($0.grams ?? 0) > 0 }.max { ($0.grams ?? 0) < ($1.grams ?? 0) }?.id
    }

    /// A line's share of the anchor's mass, independent of scale.
    func scalingPercent(_ line: Line, anchorID: Int?) -> Double? {
        guard let grams = line.grams, let anchorID,
            let anchor = lines.first(where: { $0.id == anchorID })?.grams, anchor > 0
        else { return nil }
        return grams / anchor
    }

    private static let massUnits: [String: Double] = [
        "g": 1, "gram": 1, "grams": 1, "kg": 1000, "kilogram": 1000, "kilograms": 1000,
        "oz": 28.349523125, "ounce": 28.349523125, "ounces": 28.349523125,
        "lb": 453.59237, "lbs": 453.59237, "pound": 453.59237, "pounds": 453.59237,
    ]

    static let volumeUnits: Set<String> = [
        "ml", "l", "tsp", "teaspoon", "teaspoons", "tbsp", "tablespoon", "tablespoons", "cup",
        "cups", "fl oz", "floz", "pint", "pints", "quart", "quarts",
    ]

    private static func grams(_ amount: IngredientParser.Amount) -> Double? {
        massUnits[amount.unit.lowercased()].map { amount.value * $0 }
    }
}

/// A server cost or energy estimate read from a record payload: its lower bound and whether some
/// contributors are missing, so the Summary can print the floor with ◐ instead of a sentence.
struct SummaryEstimate: Hashable {
    let lower: Double
    let isPartial: Bool

    init?(_ value: JSONValue?) {
        guard let value, let status = value["status"]?.stringValue,
            status == "complete" || status == "partial", let lower = value["lower"]?.doubleValue
        else { return nil }
        self.lower = lower
        isPartial = status == "partial"
    }
}

/// Step durations named in method text (`simmer 20 minutes`, `rest 1–2 hours`), for countdown
/// chips. The upper end of a range is the timer; nothing is guessed from text without a unit.
enum RecipeStepTimers {
    struct Timer: Hashable, Identifiable {
        let id: Int
        let label: String
        let seconds: Int
    }

    static func timers(in text: String) -> [Timer] {
        let pattern =
            #"(\d+(?:\.\d+)?)(?:\s*(?:-|–|to)\s*(\d+(?:\.\d+)?))?\s*(hours?|hrs?|minutes?|mins?|seconds?|secs?)\b"#
        guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) else {
            return []
        }
        let range = NSRange(text.startIndex..., in: text)
        return regex.matches(in: text, range: range).enumerated().compactMap { index, match in
            func group(_ number: Int) -> String? {
                Range(match.range(at: number), in: text).map { String(text[$0]) }
            }
            guard let low = group(1).flatMap(Double.init), let unit = group(3)?.lowercased(),
                let whole = Range(match.range, in: text)
            else { return nil }
            let value = group(2).flatMap(Double.init) ?? low
            let multiplier = unit.hasPrefix("h") ? 3600.0 : unit.hasPrefix("m") ? 60.0 : 1.0
            let seconds = Int(value * multiplier)
            guard seconds > 0 else { return nil }
            return Timer(id: index, label: String(text[whole]), seconds: seconds)
        }
    }
}
