import CubbyKit
import Foundation

/// The two ends of a known measurement. A single reported figure has equal ends.
nonisolated struct MeasuredBounds: Hashable, Sendable {
    let lower: Double
    let upper: Double
    /// Contributors whose label omits the nutrient, read as zero by the label rules.
    let inferredZeroCount: Int
    let supplementFdcIds: [Int]

    init(_ value: Double) {
        self.init(lower: value, upper: value)
    }

    init(lower: Double, upper: Double?, inferredZeroCount: Int = 0, supplementFdcIds: [Int] = []) {
        let upper = upper ?? lower
        self.lower = min(lower, upper)
        self.upper = max(lower, upper)
        self.inferredZeroCount = inferredZeroCount
        self.supplementFdcIds = supplementFdcIds
    }

    var isPoint: Bool { lower == upper }
    /// The distance between the ends: how much this figure alone can move a total.
    var spread: Double { upper - lower }

    static func + (lhs: Self, rhs: Self) -> Self {
        Self(
            lower: lhs.lower + rhs.lower, upper: lhs.upper + rhs.upper,
            inferredZeroCount: lhs.inferredZeroCount + rhs.inferredZeroCount,
            supplementFdcIds: Set(lhs.supplementFdcIds + rhs.supplementFdcIds).sorted())
    }

    func scaled(by factor: Double) -> Self {
        Self(
            lower: lower * factor, upper: upper * factor, inferredZeroCount: inferredZeroCount,
            supplementFdcIds: supplementFdcIds)
    }

    /// One share when the number of shares is itself a range: the low end is the small total over
    /// many shares. Nil when a share count could be zero.
    func divided(by shares: MeasuredBounds) -> Self? {
        guard shares.lower > 0, shares.upper.isFinite else { return nil }
        return Self(
            lower: lower / shares.upper, upper: upper / shares.lower, inferredZeroCount: inferredZeroCount,
            supplementFdcIds: supplementFdcIds)
    }
}

/// What a record knows about one measure: its bounds, and separately whether any contribution is
/// missing or still being calculated. A missing contribution is never added as zero. Each nutrient
/// carries its own, so missing fiber says nothing about calories.
nonisolated struct MeasuredAmount: Hashable, Sendable {
    private(set) var estimate: MeasureEstimate?
    private(set) var hasMissing: Bool
    private(set) var hasPending: Bool
    var covered: Int { coverage?.alternativesCovered ?? 0 }
    var alternatives: Int { coverage?.alternativesTotal ?? 0 }
    var hasProxy: Bool { covered < alternatives }
    var hasUnknownContribution: Bool { hasMissing || hasPending }

    var coverage: MeasureEstimateCoverage? {
        switch estimate {
        case .complete(let known): known.coverage
        case .partial(let known): known.coverage
        case .unavailable(let unavailable): unavailable.coverage
        default: nil
        }
    }

    var bounds: MeasuredBounds? {
        switch estimate {
        case .complete(let known):
            MeasuredBounds(
                lower: known.lower, upper: known.upper, inferredZeroCount: known.coverage.inferredZero ?? 0,
                supplementFdcIds: known.coverage.supplementFdcIds ?? [])
        case .partial(let known):
            MeasuredBounds(
                lower: known.lower, upper: known.upper, inferredZeroCount: known.coverage.inferredZero ?? 0,
                supplementFdcIds: known.coverage.supplementFdcIds ?? [])
        default: nil
        }
    }

    /// Nothing contributes yet: adding to it yields the other amount unchanged.
    static let empty = MeasuredAmount(estimate: nil)
    static let missing = MeasuredAmount(estimate: .unavailable(.init(reason: .noData)))
    static let pending = MeasuredAmount(estimate: .pending(.init(reason: .totalsMissing)))

    init(estimate: MeasureEstimate?) {
        self.estimate = estimate
        switch estimate {
        case .partial, .unrecognized: hasMissing = true
        case .unavailable(let unavailable): hasMissing = unavailable.reason != .notApplicable
        default: hasMissing = false
        }
        hasPending = if case .pending = estimate { true } else { false }
    }

    init(_ bounds: MeasuredBounds, isPartial: Bool = false, covered: Int? = nil, alternatives: Int? = nil) {
        let contributorCount = max(1, bounds.inferredZeroCount)
        let coverage = MeasureEstimateCoverage(
            covered: contributorCount, total: contributorCount,
            supplementFdcIds: bounds.supplementFdcIds.isEmpty ? nil : bounds.supplementFdcIds,
            inferredZero: bounds.inferredZeroCount == 0 ? nil : bounds.inferredZeroCount,
            alternativesCovered: covered, alternativesTotal: alternatives)
        let upper = bounds.isPoint ? nil : bounds.upper
        self.init(
            estimate: isPartial
                ? .partial(.init(lower: bounds.lower, upper: upper, coverage: coverage))
                : .complete(.init(lower: bounds.lower, upper: upper, coverage: coverage)))
    }

    /// A figure a person entered or a source stated; nil means nobody stated one.
    init(known value: Double?) {
        self = value.map { MeasuredAmount(MeasuredBounds($0)) } ?? .missing
    }

    var isEmpty: Bool { estimate == nil }
    /// Some of it is known and some is not, so the upper end is not a ceiling.
    var isPartial: Bool { bounds != nil && (hasUnknownContribution || hasProxy) }
    /// The known bounds, reading "nothing contributes" as an exact zero.
    var total: MeasuredBounds? { isEmpty ? MeasuredBounds(0) : bounds }

    static func + (lhs: Self, rhs: Self) -> Self {
        guard let left = lhs.estimate else { return rhs }
        guard let right = rhs.estimate else { return lhs }
        return Self(aggregated: RecipeScaling.aggregateEstimates([left, right]), sources: [lhs, rhs])
    }

    static func += (lhs: inout Self, rhs: Self) { lhs = lhs + rhs }

    /// The shared estimate carries the numeric coverage. The diary also explains whether the
    /// omitted contributions are missing, still calculating, or both.
    init(aggregated estimate: MeasureEstimate?, sources: some Sequence<Self>) {
        self.init(estimate: estimate)
        hasPending = sources.contains(where: \.hasPending) || hasPending
        hasMissing = sources.contains(where: \.hasMissing) || (hasMissing && !hasPending)
    }

    func scaled(by factor: Double, upperFactor: Double? = nil) -> Self {
        guard let estimate, bounds != nil, factor != 1 || (upperFactor ?? 1) != 1 else { return self }
        var scaled = self
        scaled.replaceScaledEstimate(
            RecipeScaling.scaleEstimate(estimate, by: factor, upperFactor: upperFactor))
        return scaled
    }

    /// Scaling preserves which contributions are missing or pending.
    mutating func replaceScaledEstimate(_ estimate: MeasureEstimate) {
        self.estimate = estimate
    }

    func divided(by shares: MeasuredBounds) -> Self {
        guard bounds != nil else { return self }
        guard shares.lower > 0, shares.upper.isFinite else { return .missing }
        return scaled(by: 1 / shares.upper, upperFactor: shares.isPoint ? nil : 1 / shares.lower)
    }
}

/// A daily target and which side of it counts as success.
nonisolated enum NutrientGoal: Hashable, Sendable {
    /// Reach at least this much (protein, fiber).
    case minimum(Double)
    /// Stay within this much (calories, carbohydrate, fat).
    case budget(Double)

    var target: Double {
        switch self {
        case .minimum(let value), .budget(let value): value
        }
    }
}

/// An intake against its goal, decided on unrounded amounts. Each case carries only the distance
/// the evidence supports: with contributions missing, intake can only be higher, so there is a
/// most that could remain and no least.
nonisolated enum GoalProgress: Hashable, Sendable {
    case unknown
    case pending
    /// A minimum the known amount already meets, whatever is missing.
    case reached
    /// Every possible intake is short by a distance in these bounds.
    case short(MeasuredBounds)
    /// The target lies inside the possible range.
    case mayHaveReached
    /// Short of a minimum so far, by at most this much.
    case shortAtMost(Double)
    case left(MeasuredBounds)
    case leftAtMost(Double)
    /// Between `left` under and `over` past the budget; `over` is nil when nothing caps it.
    case mayBeOver(left: Double, over: Double?)
    case over(MeasuredBounds)
    case overAtLeast(Double)

    init(intake: MeasuredAmount, goal: NutrientGoal) {
        // A proxy may overstate or understate the actual intake. It is not a lower bound.
        guard !intake.hasProxy, let total = intake.total, total.supplementFdcIds.isEmpty else {
            self = intake.hasPending ? .pending : .unknown
            return
        }
        let target = goal.target
        // Remaining flips the ends: the least remains after the highest possible intake.
        let remaining = MeasuredBounds(lower: target - total.upper, upper: target - total.lower)
        switch goal {
        case .minimum:
            if total.lower >= target {
                self = .reached
            } else if total.upper >= target {
                self = .mayHaveReached
            } else {
                self = intake.isPartial ? .shortAtMost(remaining.upper) : .short(remaining)
            }
        case .budget:
            if total.lower > target {
                self =
                    intake.isPartial
                    ? .overAtLeast(total.lower - target)
                    : .over(MeasuredBounds(lower: total.lower - target, upper: total.upper - target))
            } else if total.upper > target {
                self = .mayBeOver(
                    left: remaining.upper, over: intake.isPartial ? nil : total.upper - target)
            } else {
                self = intake.isPartial ? .leftAtMost(remaining.upper) : .left(remaining)
            }
        }
    }

    /// The budget is exceeded on any reading of the evidence.
    var isOver: Bool {
        switch self {
        case .over, .overAtLeast: true
        default: false
        }
    }

    /// The least and most that could remain when every contribution is known, never below zero. A plan
    /// may only be balanced against this.
    var supportedRemaining: MeasuredBounds? {
        switch self {
        case .left(let bounds): bounds
        case .mayBeOver(let left, .some): MeasuredBounds(lower: 0, upper: left)
        case .over: MeasuredBounds(0)
        default: nil
        }
    }
}

/// Which foods make up one nutrient's total, which could move it most, and which are missing.
nonisolated struct NutrientContributions<ID: Hashable & Sendable>: Sendable {
    struct Entry: Identifiable, Sendable {
        let id: ID
        let name: String
        let amount: MeasuredAmount
    }

    /// Every food with a known amount, largest first.
    let ranked: [Entry]
    /// Every food whose own range can move the total, widest first, however small its amount.
    let widest: [Entry]
    /// Foods with nothing known, or with part of their own nutrition missing. Never ranked as zero.
    let incomplete: [Entry]

    init(_ entries: [Entry]) {
        func byName(_ lhs: Entry, _ rhs: Entry) -> Bool {
            lhs.name.localizedStandardCompare(rhs.name) == .orderedAscending
        }
        let known = entries.compactMap { entry in entry.amount.bounds.map { (entry: entry, bounds: $0) } }
        ranked =
            known.sorted { lhs, rhs in
                if lhs.bounds.lower != rhs.bounds.lower { return lhs.bounds.lower > rhs.bounds.lower }
                if lhs.bounds.upper != rhs.bounds.upper { return lhs.bounds.upper > rhs.bounds.upper }
                return byName(lhs.entry, rhs.entry)
            }.map(\.entry)
        widest =
            known.filter { $0.bounds.spread > 0 }.sorted { lhs, rhs in
                lhs.bounds.spread != rhs.bounds.spread
                    ? lhs.bounds.spread > rhs.bounds.spread : byName(lhs.entry, rhs.entry)
            }.map(\.entry)
        incomplete = entries.filter { $0.amount.bounds == nil || $0.amount.isPartial }.sorted(by: byName)
    }

    /// The first `count` entries plus any tied with the last of them, so a cut never hides an equal.
    static func leading(_ entries: [Entry], count: Int, by measure: (MeasuredBounds) -> Double) -> [Entry] {
        guard entries.count > count, count > 0, let last = entries[count - 1].amount.bounds else {
            return entries
        }
        let cutoff = measure(last)
        return Array(
            entries.prefix(count)
                + entries.dropFirst(count).prefix { $0.amount.bounds.map(measure) == cutoff })
    }
}
