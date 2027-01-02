import CubbyFFI

/// Interval arithmetic, `certainLower` evidence filtering, goal progress evaluation, and
/// progress-bar fractions from the same Rust engine as the web diary (`crates/recipebridge/src/measured_amount.rs`).
public enum MeasuredAmountEngine {
    public struct Bounds: Hashable, Sendable {
        public let lower: Double
        public let upper: Double
        public let inferredZeroCount: Int
        public let supplementFdcIds: [Int]

        public init(
            lower: Double,
            upper: Double,
            inferredZeroCount: Int = 0,
            supplementFdcIds: [Int] = []
        ) {
            self.lower = lower
            self.upper = upper
            self.inferredZeroCount = inferredZeroCount
            self.supplementFdcIds = supplementFdcIds
        }

        fileprivate init(_ ffi: CubbyFFI.MeasuredBoundsRecord) {
            lower = ffi.lower
            upper = ffi.upper
            inferredZeroCount = Int(ffi.inferredZeroCount)
            supplementFdcIds = ffi.supplementFdcIds.map(Int.init)
        }

        fileprivate var ffi: CubbyFFI.MeasuredBoundsRecord {
            CubbyFFI.MeasuredBoundsRecord(
                lower: lower,
                upper: upper,
                inferredZeroCount: UInt32(clamping: inferredZeroCount),
                supplementFdcIds: supplementFdcIds.map { UInt32(clamping: $0) }
            )
        }
    }

    public enum Goal: Hashable, Sendable {
        case minimum(Double)
        case budget(Double)

        fileprivate var ffi: CubbyFFI.NutrientGoalRecord {
            switch self {
            case .minimum(let target): .minimum(target: target)
            case .budget(let target): .budget(target: target)
            }
        }
    }

    public enum Progress: Hashable, Sendable {
        case unknown
        case pending
        case reached
        case short(Bounds)
        case mayHaveReached
        case shortAtMost(Double)
        case left(Bounds)
        case leftAtMost(Double)
        case mayBeOver(left: Double, over: Double?)
        case over(Bounds)
        case overAtLeast(Double)

        fileprivate init(_ ffi: CubbyFFI.GoalProgressRecord) {
            switch ffi {
            case .unknown: self = .unknown
            case .pending: self = .pending
            case .reached: self = .reached
            case .short(let bounds): self = .short(Bounds(bounds))
            case .mayHaveReached: self = .mayHaveReached
            case .shortAtMost(let amount): self = .shortAtMost(amount)
            case .left(let bounds): self = .left(Bounds(bounds))
            case .leftAtMost(let amount): self = .leftAtMost(amount)
            case .mayBeOver(let left, let over): self = .mayBeOver(left: left, over: over)
            case .over(let bounds): self = .over(Bounds(bounds))
            case .overAtLeast(let amount): self = .overAtLeast(amount)
            }
        }
    }

    public struct BarProgress: Hashable, Sendable {
        public let solid: Double
        public let faded: Double
        public let over: Bool

        fileprivate init(_ ffi: CubbyFFI.NutritionProgressRecord) {
            solid = ffi.solid
            faded = ffi.faded
            over = ffi.over
        }
    }

    private static func ffiEstimate(_ estimate: MeasureEstimate?) -> CubbyFFI.MeasureEstimateRecord? {
        estimate.map { $0.ffiRecord ?? .unavailable(reason: .noData, coverage: nil) }
    }

    public static func add(_ lhs: Bounds, _ rhs: Bounds) -> Bounds {
        Bounds(CubbyFFI.measuredBoundsAdd(lhs: lhs.ffi, rhs: rhs.ffi))
    }

    public static func scale(_ bounds: Bounds, by factor: Double) -> Bounds {
        Bounds(CubbyFFI.measuredBoundsScale(bounds: bounds.ffi, factor: factor))
    }

    public static func divide(_ bounds: Bounds, by shares: Bounds) -> Bounds? {
        CubbyFFI.measuredBoundsDivide(bounds: bounds.ffi, shares: shares.ffi).map(Bounds.init)
    }

    public static func factualBounds(estimate: MeasureEstimate?) -> Bounds? {
        CubbyFFI.measuredFactualBounds(estimate: ffiEstimate(estimate)).map(Bounds.init)
    }

    public static func certainLower(estimate: MeasureEstimate?, rough: Bool, stale: Bool) -> Double? {
        CubbyFFI.measuredCertainLower(estimate: ffiEstimate(estimate), rough: rough, stale: stale)
    }

    public static func goalProgress(
        estimate: MeasureEstimate?,
        hasMissing: Bool,
        hasPending: Bool,
        goal: Goal
    ) -> Progress {
        Progress(
            CubbyFFI.evaluateGoalProgress(
                estimate: ffiEstimate(estimate),
                hasMissing: hasMissing,
                hasPending: hasPending,
                goal: goal.ffi
            )
        )
    }

    public static func nutritionProgress(
        certain: Double,
        possible: Double,
        target: Double,
        budget: Bool
    ) -> BarProgress {
        BarProgress(
            CubbyFFI.nutritionProgress(
                certain: certain,
                possible: possible,
                target: target,
                budget: budget
            )
        )
    }

    public static func estimateQualification(_ estimate: MeasureEstimate) -> String? {
        CubbyFFI.estimateQualification(
            estimate: estimate.ffiRecord ?? .unavailable(reason: .noData, coverage: nil)
        )
    }
}
