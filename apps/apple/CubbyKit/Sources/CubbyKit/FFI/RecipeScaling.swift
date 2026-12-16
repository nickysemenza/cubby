import CubbyFFI
import Foundation

/// Recipe scaling arithmetic from the Rust the web runs as WASM (`crates/recipebridge/src/scaling.rs` and
/// `scale_amount`). Swift never multiplies an amount: which units scale (not a pan size, oven
/// temperature or rest time), how an anchor resolves to a factor, and how a scaled count rounds
/// are Rust's call.
public enum RecipeScaling {
    /// Resolve the USDA basis and serving from the raw record, including offline.
    public static func foodBasis(size: Double?, unit: String?, portions: [(Double, String?, Double)]) -> (
        unit: String, serving: Double?
    ) {
        let result = CubbyFFI.foodBasis(
            size: size, unit: unit,
            portions: portions.map {
                CubbyFFI.FoodPortion(amount: $0.0, modifier: $0.1, gramWeight: $0.2)
            })
        return (result.unit, result.serving?.unit == result.unit ? result.serving?.value : nil)
    }

    public static func servingAmount(_ size: Double, unit: String, count: Double) -> Double {
        scale(.init(value: size, upperValue: nil, unit: unit), by: count).value
    }

    /// A single label or USDA row supplies exact numbers only for the reported keys.
    public static func foodNutrients(_ values: [String: Double], by factor: Double) -> [String: Double] {
        let estimates: [String: MeasureEstimate] = values.mapValues {
            .complete(.init(lower: $0, upper: nil, coverage: .init(covered: 1, total: 1)))
        }
        let result = scaleNutritionTotals(
            cost: .unavailable(.init(reason: .notApplicable)), nutrition: estimates, by: factor)
        return result.nutrition.compactMapValues {
            guard case .complete(let known) = $0 else { return nil }
            return known.lower
        }
    }

    /// A usable factor: finite, positive, floored at 0.01; anything else is 1.
    public static func clamp(_ factor: Double) -> Double {
        CubbyFFI.clampScaleFactor(factor: factor)
    }

    /// The factor that turns an ingredient's `original` amount into `newValue`.
    public static func factor(original: Double, setTo newValue: Double) -> Double {
        CubbyFFI.scaleFactorForIngredient(originalValue: original, newValue: newValue)
    }

    /// The factor that makes the recipe weigh `target` grams. `scaledWeight` is the weight as
    /// shown (the unscaled weight times `currentFactor`), so the target never compounds on it.
    public static func factor(forTotalWeight target: Double, scaledWeight: Double, currentFactor: Double)
        -> Double
    {
        CubbyFFI.scaleFactorForTotalWeight(
            targetGrams: target, scaledWeight: scaledWeight, currentFactor: currentFactor)
    }

    /// A yield or serving count at `factor`, rounded to two decimals.
    public static func count(_ value: Double, factor: Double) -> Double {
        CubbyFFI.scaleDisplayCount(value: value, factor: factor)
    }

    /// The amount at `factor`, with its authored unit spelling kept.
    public static func scale(_ amount: IngredientParser.Amount, by factor: Double) -> IngredientParser.Amount
    {
        IngredientParser.Amount(CubbyFFI.scaleAmount(amount: amount.ffi, factor: factor))
    }

    /// Scale and format a list of amounts in one FFI crossing.
    public static func scaleAndFormat(_ amounts: [IngredientParser.Amount], by factor: Double) -> [String] {
        guard !amounts.isEmpty else { return [] }
        return CubbyFFI.scaleAndFormatAmounts(amounts: amounts.map(\.ffi), factor: factor)
    }

    /// Scale and format every line's amounts in one FFI crossing.
    public static func scaleAndFormatGroups(
        _ groups: [[IngredientParser.Amount]], by factor: Double
    ) -> [[String]] {
        guard !groups.isEmpty else { return [] }
        return CubbyFFI.scaleAndFormatAmountGroups(
            groups: groups.map { $0.map(\.ffi) }, factor: factor)
    }

    /// Scale a single nutrition/cost estimate by `factor` (or `[factor, upperFactor]`) via Rust
    /// (`recipebridge::scale_estimate`).
    public static func scaleEstimate(
        _ estimate: MeasureEstimate, by factor: Double, upperFactor: Double? = nil
    ) -> MeasureEstimate {
        guard let record = estimate.ffiRecord else { return estimate }
        return MeasureEstimate(
            ffiRecord: CubbyFFI.scaleEstimate(
                estimate: record, lowerFactor: factor, upperFactor: upperFactor))
    }

    /// Scale a cost + nutrition totals map by `factor` (or `[factor, upperFactor]`) in one FFI
    /// crossing (`recipebridge::scale_nutrition_totals`).
    public static func scaleNutritionTotals(
        cost: MeasureEstimate,
        nutrition: [String: MeasureEstimate],
        by factor: Double,
        upperFactor: Double? = nil
    ) -> (cost: MeasureEstimate, nutrition: [String: MeasureEstimate]) {
        guard let costRecord = cost.ffiRecord else { return (cost, nutrition) }
        let scaled = CubbyFFI.scaleNutritionTotals(
            totals: totalsRecord(cost: costRecord, nutrition: nutrition),
            lowerFactor: factor,
            upperFactor: upperFactor)
        var result = decodedTotals(scaled)
        result.nutrition.merge(nutrition) { scaled, _ in scaled }
        return result
    }

    public static func aggregateEstimates(_ entries: [MeasureEstimate]) -> MeasureEstimate {
        MeasureEstimate(ffiRecord: CubbyFFI.aggregateEstimates(entries: entries.map(aggregationRecord)))
    }

    /// Aggregate cost and all supplied nutrient codes in one FFI crossing. A code omitted by a
    /// contributor is skipped. Pass `.unavailable` explicitly for a missing contribution.
    public static func aggregateNutritionTotals(
        _ entries: [(cost: MeasureEstimate, nutrition: [String: MeasureEstimate])]
    ) -> (cost: MeasureEstimate, nutrition: [String: MeasureEstimate]) {
        decodedTotals(
            CubbyFFI.aggregateNutritionTotals(
                entries: entries.map {
                    totalsRecord(cost: aggregationRecord($0.cost), nutrition: $0.nutrition, aggregating: true)
                }))
    }

    private static func aggregationRecord(_ estimate: MeasureEstimate) -> MeasureEstimateRecord {
        estimate.ffiRecord ?? .unavailable(reason: .noData, coverage: nil)
    }

    private static func totalsRecord(
        cost: MeasureEstimateRecord, nutrition: [String: MeasureEstimate], aggregating: Bool = false
    ) -> NutritionTotalsRecord {
        let named = nutrition.compactMap { code, estimate in
            let record = aggregating ? aggregationRecord(estimate) : estimate.ffiRecord
            return record.map { NamedEstimateRecord(code: code, estimate: $0) }
        }
        return NutritionTotalsRecord(cost: cost, nutrition: named)
    }

    private static func decodedTotals(_ totals: NutritionTotalsRecord) -> (
        cost: MeasureEstimate, nutrition: [String: MeasureEstimate]
    ) {
        (
            MeasureEstimate(ffiRecord: totals.cost),
            Dictionary(
                uniqueKeysWithValues: totals.nutrition.map {
                    ($0.code, MeasureEstimate(ffiRecord: $0.estimate))
                })
        )
    }
}

extension MeasureEstimate {
    var ffiRecord: MeasureEstimateRecord? {
        switch self {
        case .complete(let known):
            .complete(
                lower: known.lower,
                upper: known.upper,
                coverage: EstimateCoverage(
                    covered: UInt32(clamping: known.coverage.covered),
                    total: UInt32(clamping: known.coverage.total),
                    inferredZero: UInt32(clamping: known.coverage.inferredZero ?? 0),
                    alternativesCovered: known.coverage.alternativesCovered.map { UInt32(clamping: $0) },
                    alternativesTotal: known.coverage.alternativesTotal.map { UInt32(clamping: $0) },
                    mean: known.coverage.mean, lowerProductId: known.coverage.lowerProductId,
                    upperProductId: known.coverage.upperProductId))
        case .partial(let known):
            .partial(
                lower: known.lower,
                upper: known.upper,
                coverage: EstimateCoverage(
                    covered: UInt32(clamping: known.coverage.covered),
                    total: UInt32(clamping: known.coverage.total),
                    inferredZero: UInt32(clamping: known.coverage.inferredZero ?? 0),
                    alternativesCovered: known.coverage.alternativesCovered.map { UInt32(clamping: $0) },
                    alternativesTotal: known.coverage.alternativesTotal.map { UInt32(clamping: $0) },
                    mean: known.coverage.mean, lowerProductId: known.coverage.lowerProductId,
                    upperProductId: known.coverage.upperProductId))
        case .unavailable(let unavailable):
            .unavailable(
                reason: {
                    switch unavailable.reason {
                    case .noData: .noData
                    case .yieldMissing: .yieldMissing
                    case .empty: .empty
                    case .notApplicable: .notApplicable
                    case .unrecognized: .noData
                    }
                }(),
                coverage: unavailable.coverage.map {
                    EstimateCoverage(
                        covered: UInt32(clamping: $0.covered),
                        total: UInt32(clamping: $0.total),
                        inferredZero: UInt32(clamping: $0.inferredZero ?? 0),
                        alternativesCovered: $0.alternativesCovered.map { UInt32(clamping: $0) },
                        alternativesTotal: $0.alternativesTotal.map { UInt32(clamping: $0) },
                        mean: $0.mean, lowerProductId: $0.lowerProductId, upperProductId: $0.upperProductId)
                })
        case .pending(let pending):
            .pending(reason: pending.reason == .totalsStale ? .totalsStale : .totalsMissing)
        case .unrecognized:
            nil
        }
    }

    init(ffiRecord: MeasureEstimateRecord) {
        switch ffiRecord {
        case .complete(let lower, let upper, let cov):
            self = .complete(
                .init(
                    lower: lower,
                    upper: upper,
                    coverage: .init(
                        covered: Int(cov.covered),
                        total: Int(cov.total),
                        inferredZero: cov.inferredZero == 0 ? nil : Int(cov.inferredZero),
                        alternativesCovered: cov.alternativesCovered.map { Int($0) },
                        alternativesTotal: cov.alternativesTotal.map { Int($0) },
                        mean: cov.mean, lowerProductId: cov.lowerProductId, upperProductId: cov.upperProductId
                    )))
        case .partial(let lower, let upper, let cov):
            self = .partial(
                .init(
                    lower: lower,
                    upper: upper,
                    coverage: .init(
                        covered: Int(cov.covered),
                        total: Int(cov.total),
                        inferredZero: cov.inferredZero == 0 ? nil : Int(cov.inferredZero),
                        alternativesCovered: cov.alternativesCovered.map { Int($0) },
                        alternativesTotal: cov.alternativesTotal.map { Int($0) },
                        mean: cov.mean, lowerProductId: cov.lowerProductId, upperProductId: cov.upperProductId
                    )))
        case .unavailable(let reason, let cov):
            let mappedReason: MeasureEstimateUnavailableReason =
                switch reason {
                case .noData: .noData
                case .yieldMissing: .yieldMissing
                case .empty: .empty
                case .notApplicable: .notApplicable
                }
            self = .unavailable(
                .init(
                    reason: mappedReason,
                    coverage: cov.map {
                        .init(
                            covered: Int($0.covered),
                            total: Int($0.total),
                            inferredZero: $0.inferredZero == 0 ? nil : Int($0.inferredZero),
                            alternativesCovered: $0.alternativesCovered.map { Int($0) },
                            alternativesTotal: $0.alternativesTotal.map { Int($0) },
                            mean: $0.mean, lowerProductId: $0.lowerProductId,
                            upperProductId: $0.upperProductId)
                    }))
        case .pending(let reason):
            self = .pending(
                .init(
                    reason: reason == .totalsStale ? .totalsStale : .totalsMissing))
        }
    }
}

/// A recipe detail row read for cooking: ingredient lines per section and the instructions as one
/// ordered list of steps. Pure value; scaling and printing go through `RecipeScaling` and
/// `ValueFormat`, so a line reads the same as on web at any factor.
public struct RecipeCookPlan: Sendable, Equatable {
    public struct IngredientLine: Sendable, Equatable, Identifiable {
        public let id: Int
        public let name: String
        public let modifier: String?
        public let amounts: [IngredientParser.Amount]
    }

    public struct Section: Sendable, Equatable, Identifiable {
        public let id: Int
        public let name: String?
        public let ingredients: [IngredientLine]
    }

    public struct Step: Sendable, Equatable, Identifiable {
        public let id: Int
        public let sectionIndex: Int
        public let sectionName: String?
        /// 1-based within its section, the way the method is numbered on the recipe.
        public let numberInSection: Int
        public let text: String
    }

    public let title: String
    public let sections: [Section]
    public let steps: [Step]
    private let yieldValue: Double?
    private let yieldUpperValue: Double?
    private let yieldUnit: String?
    private let servingsValue: Double?

    /// `nil` when the row carries no `sections` array (a list row, not the detail payload).
    public init?(recipe: JSONValue) {
        guard let rawSections = recipe["sections"]?.arrayValue else { return nil }
        title = recipe["name"]?.stringValue ?? ""
        var lineID = 0
        var sections: [Section] = []
        var steps: [Step] = []
        for (sectionIndex, rawSection) in rawSections.enumerated() {
            let name = rawSection["name"]?.stringValue.flatMap { $0.isEmpty ? nil : $0 }
            let lines: [IngredientLine] = (rawSection["ingredients"]?.arrayValue ?? []).map { raw in
                defer { lineID += 1 }
                // A sub-recipe row names its recipe; an ingredient row names its ingredient.
                let target = raw["ingredient"] ?? raw["recipe"]
                return IngredientLine(
                    id: lineID,
                    name: target?["name"]?.stringValue ?? raw["rawLine"]?.stringValue ?? "",
                    modifier: raw["modifier"]?.stringValue.flatMap { $0.isEmpty ? nil : $0 },
                    amounts: (raw["amounts"]?.arrayValue ?? []).compactMap { amount in
                        guard let value = amount["value"]?.doubleValue, let unit = amount["unit"]?.stringValue
                        else { return nil }
                        return IngredientParser.Amount(
                            value: value, upperValue: amount["upperValue"]?.doubleValue, unit: unit)
                    })
            }
            sections.append(Section(id: sectionIndex, name: name, ingredients: lines))
            for (index, instruction) in (rawSection["instructions"]?.arrayValue ?? []).enumerated() {
                guard let text = instruction["instruction"]?.stringValue else { continue }
                steps.append(
                    Step(
                        id: steps.count, sectionIndex: sectionIndex, sectionName: name,
                        numberInSection: index + 1, text: text))
            }
        }
        self.sections = sections
        self.steps = steps
        yieldValue = recipe["yield"]?["value"]?.doubleValue
        yieldUpperValue = recipe["yield"]?["upperValue"]?.doubleValue
        yieldUnit = recipe["yield"]?["unit"]?.stringValue
        servingsValue = recipe.recordValue("servings")?.doubleValue
    }

    /// One ingredient line at `factor`: `4 cup (500 g) flour, sifted`.
    public func line(_ line: IngredientLine, factor: Double) -> String {
        Self.formatLine(line, printedAmounts: RecipeScaling.scaleAndFormat(line.amounts, by: factor))
    }

    /// Format every ingredient line in `section` in ONE FFI crossing.
    public func lines(for section: Section, factor: Double) -> [String] {
        let printedGroups = RecipeScaling.scaleAndFormatGroups(
            section.ingredients.map(\.amounts), by: factor)
        return zip(section.ingredients, printedGroups).map { line, printed in
            Self.formatLine(line, printedAmounts: printed)
        }
    }

    /// Format every ingredient line across all sections in ONE FFI crossing, keyed by `line.id`.
    public func allLines(factor: Double) -> [Int: String] {
        let allIngredients = sections.flatMap(\.ingredients)
        let printedGroups = RecipeScaling.scaleAndFormatGroups(
            allIngredients.map(\.amounts), by: factor)
        var out: [Int: String] = [:]
        out.reserveCapacity(allIngredients.count)
        for (line, printed) in zip(allIngredients, printedGroups) {
            out[line.id] = Self.formatLine(line, printedAmounts: printed)
        }
        return out
    }

    private static func formatLine(_ line: IngredientLine, printedAmounts printed: [String]) -> String {
        var parts: [String] = []
        if let primary = printed.first { parts.append(primary) }
        if printed.count > 1 { parts.append("(\(printed.dropFirst().joined(separator: ", ")))") }
        parts.append(line.name)
        let text = parts.joined(separator: " ")
        return line.modifier.map { "\(text), \($0)" } ?? text
    }

    /// `6 servings` at 1.5×, `4 - 6 servings` for a range, or `nil` for a recipe with no yield.
    public func yieldLabel(factor: Double) -> String? {
        yieldValue.map {
            ValueFormat.amount(
                unit: yieldUnit, value: RecipeScaling.count($0, factor: factor),
                upperValue: yieldUpperValue.map { RecipeScaling.count($0, factor: factor) })
        }
    }

    public func servings(factor: Double) -> Double? {
        servingsValue.map { RecipeScaling.count($0, factor: factor) }
    }
}
