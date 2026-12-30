import CubbyAPI
import CubbyDesignSystem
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

    /// The cooked weight the recipe states, both ends when it states a range.
    static func yieldGrams(in raw: JSONValue?) -> MeasuredBounds? {
        yieldAmounts(in: raw).lazy.compactMap(Self.grams).first
    }

    static func yieldAmounts(in raw: JSONValue?) -> [IngredientParser.Amount] {
        guard let yield = raw?["yield"], yield != .null else { return [] }
        return ([yield] + (yield["equivalents"]?.arrayValue ?? [])).compactMap { amount in
            guard let value = amount["value"]?.doubleValue, let unit = amount["unit"]?.stringValue
            else { return nil }
            return .init(unit: unit, value: value, upperValue: amount["upperValue"]?.doubleValue)
        }
    }

    static func servings(in raw: JSONValue?) -> MeasuredBounds? {
        guard let raw, let amount = ServingResolution.recipe(raw) else { return nil }
        return MeasuredBounds(lower: amount.value, upper: amount.upperValue)
    }

    static func warningMessages(in raw: JSONValue?) -> [String] {
        if let warnings = raw?["warnings"]?.arrayValue {
            return warnings.compactMap { $0["message"]?.stringValue }
        }
        // Native recipe detail does not expose the nutrition capability. Use the authored
        // serving and yield when both are known; preparation detail supplies server warnings.
        guard let servings = servings(in: raw), let perServing = yieldGrams(in: raw)?.divided(by: servings)
        else { return [] }
        // A range is implausible only when all of it is.
        guard perServing.upper < 10 || perServing.lower > 2000 else { return [] }
        let amount = MeasuredText.label(MeasuredAmount(perServing), style: .grams)
        return ["One serving works out to \(amount). Check the servings and yield."]
    }

    struct Line: Identifiable, Hashable {
        enum TargetKey: Hashable {
            case ingredient(String)
            case recipe(String)
            case raw(String)
        }

        let id: Int
        let sectionID: Int
        /// The server's ingredient line id, used as the key in `ReportSetting.decisions`.
        let lineID: String?
        let targetKey: TargetKey
        let name: String
        let modifier: String?
        let amounts: [IngredientParser.Amount]
        /// Grams at 1×, from a mass amount on the line; nil when the line states none.
        let grams: MeasuredBounds?
        /// The first volume amount on the line, as written.
        let volume: IngredientParser.Amount?
        /// The sub-recipe this line makes, when it is one.
        let subRecipeID: String?
    }

    struct Section: Identifiable, Hashable {
        let id: Int
        let name: String?
        let lines: [Line]
        var grams: MeasuredBounds { RecipeSummaryModel.sum(lines.map(\.grams)) }
        var isPartial: Bool { lines.contains { $0.grams == nil } }
    }

    let plan: RecipeCookPlan
    let sections: [Section]
    let cost: MeasuredAmount
    let calories: MeasuredAmount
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
                let kind = rawLine["type"]?.stringValue
                let recipeID =
                    kind == "recipe" ? (rawLine["recipe"]?["id"] ?? rawLine["recipeId"])?.stringValue : nil
                let ingredientID =
                    kind == "ingredient"
                    ? (rawLine["ingredient"]?["id"] ?? rawLine["ingredientId"])?.stringValue : nil
                let targetKey: Line.TargetKey =
                    if let recipeID, !recipeID.isEmpty {
                        .recipe(recipeID)
                    } else if let ingredientID, !ingredientID.isEmpty {
                        .ingredient(ingredientID)
                    } else {
                        .raw(line.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
                    }
                return Line(
                    id: line.id, sectionID: section.id, lineID: rawLine["id"]?.stringValue,
                    targetKey: targetKey,
                    name: line.name, modifier: line.modifier,
                    amounts: line.amounts,
                    grams: line.amounts.lazy.compactMap(Self.grams).first,
                    volume: line.amounts.first { RecipePortion.unitKind($0.unit) == "volume" },
                    subRecipeID: recipeID)
            }
            return Section(id: section.id, name: section.name, lines: lines)
        }
        cost = MeasuredAmount(json: raw["totals"]?["cost"])
        calories = MeasuredAmount(json: raw["totals"]?["macros"]?["calories"])
        headnote = (raw.recordValue("description") ?? raw["description"])?.stringValue
            .flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
    }

    var lines: [Line] { sections.flatMap(\.lines) }
    var totalGrams: MeasuredBounds { Self.sum(sections.map(\.grams)) }
    var massIsPartial: Bool { lines.contains { $0.grams == nil } }
    var subRecipes: [Line] { lines.filter { $0.subRecipeID != nil } }

    /// The default 100% line: the heaviest line, as a baker's formula anchors on its flour.
    var defaultAnchorID: Int? {
        lines.filter { ($0.grams?.lower ?? 0) > 0 }
            .max { ($0.grams?.lower ?? 0) < ($1.grams?.lower ?? 0) }?.id
    }

    /// A line's share of the anchor's mass, independent of scale.
    func scalingPercent(_ line: Line, anchorID: Int?) -> MeasuredBounds? {
        guard let grams = line.grams, let anchorID,
            let anchor = lines.first(where: { $0.id == anchorID })?.grams, anchor.lower > 0
        else { return nil }
        // The anchor is 100% of itself even when its own mass is a range.
        return line.id == anchorID ? MeasuredBounds(1) : grams.divided(by: anchor)
    }

    /// The known masses added end to end; a line without one is reported separately as partial.
    static func sum(_ grams: [MeasuredBounds?]) -> MeasuredBounds {
        grams.compactMap { $0 }.reduce(MeasuredBounds(0), +)
    }

    /// `500 g`, or `500–650 g` for a stated range.
    static func massLabel(_ grams: MeasuredBounds, factor: Double = 1) -> String {
        let scaled = grams.scaled(by: factor)
        return scaled.isPoint
            ? ValueFormat.displayQuantity(value: scaled.lower, unit: "g")
            : MeasuredText.label(MeasuredAmount(scaled), style: .grams)
    }

    private static func grams(_ amount: IngredientParser.Amount) -> MeasuredBounds? {
        RecipePortion.convert(amount, to: "g").map {
            MeasuredBounds(lower: $0.value, upper: $0.upperValue)
        }
    }
}

extension SummaryFigure {
    /// A cost or nutrient total with both ends, marked ◐ when inputs are missing. Nil when nothing is
    /// known, so a Summary never leads with a dash.
    init?(_ label: String, amount: MeasuredAmount, style: MeasureStyle, icon: CubbyIcon) {
        guard !amount.isEmpty else { return nil }
        guard let bounds = amount.bounds else {
            guard amount.hasPending else { return nil }
            self.init(label, value: MeasuredText.pending, spokenValue: "still calculating", icon: icon)
            return
        }
        self.init(
            label, value: MeasuredText.label(MeasuredAmount(bounds), style: style),
            isFloor: amount.isPartial, spokenValue: MeasuredText.spoken(amount, style: style), icon: icon)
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

    private static let regex: NSRegularExpression? = {
        let duration = #"(?:\d+\s+)?\d+\s*[/⁄]\s*\d+|\d+(?:\.\d+)?"#
        let pattern =
            #"(?<![\d./⁄])(\#(duration))(?:\s*(?:-|–|to)\s*(\#(duration)))?\s*(hours?|hrs?|minutes?|mins?|seconds?|secs?)\b"#
        return try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive])
    }()

    static func timers(in text: String) -> [Timer] {
        guard let regex else { return [] }
        let range = NSRange(text.startIndex..., in: text)
        return regex.matches(in: text, range: range).enumerated().compactMap { index, match in
            func group(_ number: Int) -> String? {
                Range(match.range(at: number), in: text).map { String(text[$0]) }
            }
            guard let low = group(1).flatMap(durationValue), let unit = group(3)?.lowercased(),
                let whole = Range(match.range, in: text)
            else { return nil }
            let value: Double
            if let upper = group(2) {
                guard let high = durationValue(upper) else { return nil }
                value = high
            } else {
                value = low
            }
            let multiplier = unit.hasPrefix("h") ? 3600.0 : unit.hasPrefix("m") ? 60.0 : 1.0
            guard let seconds = Int(exactly: (value * multiplier).rounded(.down)), seconds > 0
            else { return nil }
            return Timer(id: index, label: String(text[whole]), seconds: seconds)
        }
    }

    private static func durationValue(_ text: String) -> Double? {
        if let value = Double(text) { return value.isFinite ? value : nil }
        let fraction = text.split(whereSeparator: { $0 == "/" || $0 == "⁄" })
        guard fraction.count == 2,
            let denominator = Double(fraction[1].trimmingCharacters(in: .whitespaces)),
            denominator.isFinite, denominator > 0
        else { return nil }
        let digits = fraction[0].split(whereSeparator: \.isWhitespace)
        guard let numeratorText = digits.last, let numerator = Double(numeratorText) else { return nil }
        let whole = digits.count == 2 ? Double(digits[0]) ?? 0 : 0
        let value = whole + numerator / denominator
        return value.isFinite ? value : nil
    }
}

/// Builds the server `ReportSetting` (scale + sub-recipe decisions) from the recipe workflow's
/// current state so `recipe.availability`, `recipe.costing-coverage`, and Totals figures follow
/// the member's picked scale and Make / Already made choices.
package enum RecipeWorkflowSetting {
    package static func make(
        factor: Double,
        alreadyMade: Set<Int>,
        raw: JSONValue
    ) -> ReportSetting? {
        guard let plan = RecipeCookPlan(recipe: raw) else {
            return abs(factor - 1.0) > 0.0001 ? ReportSetting(scale: factor, decisions: nil) : nil
        }
        return make(factor: factor, alreadyMade: alreadyMade, model: RecipeSummaryModel(plan: plan, raw: raw))
    }

    static func make(
        factor: Double,
        alreadyMade: Set<Int>,
        model: RecipeSummaryModel
    ) -> ReportSetting? {
        let scale: Double? = abs(factor - 1.0) > 0.0001 ? factor : nil
        var decisions: RecipeDecisionsInput = [:]
        for line in model.subRecipes where alreadyMade.contains(line.id) {
            if let key = line.lineID, !key.isEmpty {
                decisions[key] = RecipeDecisionsInputValue(subRecipeMode: .onHand)
            }
        }
        if scale == nil && decisions.isEmpty { return nil }
        return ReportSetting(scale: scale, decisions: decisions.isEmpty ? nil : decisions)
    }
}
