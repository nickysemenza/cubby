import CubbyKit

/// What the portion sheet asks the shared planner, gathered from one batch and one day.
extension PortionPlanRequest {
    /// A portion the sheet is not editing: its amount as entered and its weight when known.
    struct CommittedPortion {
        let amount: DiaryAmount
        let weight: MeasuredBounds?
    }

    /// `committed` is nil until the batch's portions have loaded.
    init(
        unit: String, batch: BatchNutrition, committed: [CommittedPortion]?, sharedGrams: Double,
        isStale: Bool, remainingCalories: [Double?]
    ) {
        let calories = batch.totals.calories
        let hasCalories =
            !isStale && !calories.isPartial && calories.bounds?.supplementFdcIds.isEmpty == true
        let promised = committed.flatMap {
            Self.promised($0, sharedGrams: sharedGrams, batch: batch, unit: unit)
        }
        self.init(
            unit: unit,
            batch: Self.batchSize(batch, unit: unit)?.portionBounds,
            committed: promised?.amount.portionBounds,
            committedShare: promised?.share.portionBounds,
            batchCalories: hasCalories ? calories.bounds?.portionBounds : nil,
            remainingCalories: remainingCalories)
    }

    /// Weight units per gram; nil for a unit counted against the batch, such as servings.
    private static func perGram(_ unit: String) -> Double? {
        RecipePortion.convert(.init(unit: "g", value: 1), to: unit)?.value
    }

    private static func batchSize(_ batch: BatchNutrition, unit: String) -> MeasuredBounds? {
        if let perGram = perGram(unit) { return batch.yieldGrams?.scaled(by: perGram) }
        return unit == "serving" ? batch.servings : nil
    }

    /// Fixed amounts in `unit`, apart from fractions of the batch. A fraction must stay one: turned
    /// into an amount, it would take its own end of a ranged batch and invent an overdraw.
    private static func promised(
        _ portions: [CommittedPortion], sharedGrams: Double, batch: BatchNutrition, unit: String
    ) -> (amount: MeasuredBounds, share: MeasuredBounds)? {
        var portions = portions
        if sharedGrams > 0 {
            portions.append(.init(amount: .init(value: sharedGrams, unit: "g"), weight: nil))
        }
        var amount = MeasuredBounds(0)
        var share = MeasuredBounds(0)
        for portion in portions {
            if let fixed = portion.amount.converted(to: unit) {
                amount = amount + MeasuredBounds(fixed.value)
            } else if let part = batch.share(of: portion.amount) {
                share = share + part
            } else if let weight = portion.weight, let perGram = perGram(unit) {
                amount = amount + weight.scaled(by: perGram)
            } else {
                return nil
            }
        }
        return (amount, share)
    }
}

/// What stays in a batch once the portions on screen are served.
struct BatchBalance: Hashable {
    let unit: String
    let batch: RecipePortion.Bounds
    let left: RecipePortion.Bounds

    /// Counted in the unit being edited, or in grams or servings when the batch has no size in it.
    /// Nil when the batch or one of its portions cannot be measured, or before they load.
    init?(
        serving portions: [DiaryAmount], unit chosen: String, batch: BatchNutrition,
        committed: [PortionPlanRequest.CommittedPortion]?, sharedGrams: Double
    ) {
        guard let committed else { return nil }
        let served = committed + portions.map { PortionPlanRequest.CommittedPortion(amount: $0, weight: nil) }
        for unit in [chosen] + ["g", "serving"].filter({ $0 != chosen }) {
            let request = PortionPlanRequest(
                unit: unit, batch: batch, committed: served, sharedGrams: sharedGrams, isStale: false,
                remainingCalories: [])
            if let size = request.batch, let left = request.leftover(assigned: 0) {
                self.unit = unit
                self.batch = size
                self.left = left
                return
            }
        }
        return nil
    }
}
