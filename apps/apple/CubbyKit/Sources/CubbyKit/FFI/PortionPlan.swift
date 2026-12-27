import CubbyFFI

/// Dividing one cooked batch between diners, from the same Rust planner as the web balancer.
/// Every amount in a request is in one display unit, which also sets the rounding step.
public struct PortionPlanRequest: Hashable, Sendable {
    public enum Intent: Hashable, Sendable {
        /// Give each diner at most their remaining calories and keep the rest.
        case fitBudgets
        /// Hand out the whole batch in proportion to remaining calories.
        case divideByBudget
        /// Hand out `entered`, or the whole batch without it, by relative share.
        case divideByShare([Double], entered: Double? = nil)
    }

    public enum Plan: Hashable, Sendable {
        /// One amount per diner in request order, and what stays in the batch when that is known.
        case planned([Double], leftover: Double?)
        case unsupported(message: String)
    }

    public var unit: String
    public var batch: RecipePortion.Bounds?
    /// Other portions and guests in a fixed amount. Nil when one of them has no amount or share.
    public var committed: RecipePortion.Bounds?
    /// Portions entered as a fraction of the batch, which grow and shrink with a ranged batch.
    public var committedShare: RecipePortion.Bounds?
    /// The whole batch's calories, only when every contributor is known.
    public var batchCalories: RecipePortion.Bounds?
    /// Per diner: the least that could remain without this portion, nil when unknown.
    public var remainingCalories: [Double?]

    public init(
        unit: String, batch: RecipePortion.Bounds?, committed: RecipePortion.Bounds?,
        committedShare: RecipePortion.Bounds? = nil, batchCalories: RecipePortion.Bounds?,
        remainingCalories: [Double?]
    ) {
        self.unit = unit
        self.batch = batch
        self.committed = committed
        self.committedShare = committedShare
        self.batchCalories = batchCalories
        self.remainingCalories = remainingCalories
    }

    public func plan(_ intent: Intent) -> Plan {
        var shares: [Double] = []
        var entered: Double?
        let ffiIntent: CubbyFFI.PortionIntent
        switch intent {
        case .fitBudgets: ffiIntent = .fitBudgets
        case .divideByBudget: ffiIntent = .divideByBudget
        case .divideByShare(let weights, let amount):
            ffiIntent = .divideByShare
            shares = weights
            entered = amount
        }
        let result = CubbyFFI.planPortions(
            input: .init(
                intent: ffiIntent, unit: unit, batch: batch?.portionPlan, committed: committed?.portionPlan,
                committedShare: committedShare?.portionPlan, batchKcal: batchCalories?.portionPlan,
                entered: entered,
                diners: remainingCalories.enumerated().map { index, remaining in
                    .init(
                        remainingKcal: remaining, share: shares.indices.contains(index) ? shares[index] : 0)
                }))
        return switch result {
        case .planned(let amounts, let leftover): .planned(amounts, leftover: leftover)
        case .unsupported(_, let message): .unsupported(message: message)
        }
    }

    /// What stays in the batch once `assigned` is served; negative when it is over the batch.
    public func leftover(assigned: Double) -> RecipePortion.Bounds? {
        CubbyFFI.portionLeftover(
            batch: batch?.portionPlan, committed: committed?.portionPlan,
            committedShare: committedShare?.portionPlan, assigned: assigned
        ).map { .init(lower: $0.lower, upper: $0.upper) }
    }
}

extension RecipePortion.Bounds {
    fileprivate var portionPlan: CubbyFFI.PortionBounds { .init(lower: lower, upper: upper) }
}
