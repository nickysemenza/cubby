import CubbyKit

extension MeasuredAmount {
    /// A server estimate, where an absent `upper` is a single reported figure. An arm this build
    /// does not know reads as missing, never as zero.
    init(_ estimate: MeasureEstimate?) {
        self.init(estimate: estimate ?? .unavailable(.init(reason: .noData)))
    }

    /// The diary's compact form: one number, bounds with a partial flag, pending, or none.
    init(_ estimate: CompactNutrientEstimate?) {
        switch estimate {
        case .value1(let value): self.init(MeasuredBounds(value))
        case .value2: self = .pending
        case .value3(let value):
            self.init(
                MeasuredBounds(
                    lower: value.lower, upper: value.upper, inferredZeroCount: value.inferredZero ?? 0),
                isPartial: value.partial, covered: value.alternativesCovered,
                alternatives: value.alternativesTotal)
        default: self = .missing
        }
    }

    /// The same estimate read from a record payload that has not been decoded.
    init(json: JSONValue?) {
        let status = json?["status"]?.stringValue
        let rawCoverage = json?["coverage"]
        func count(_ key: String) -> Int? {
            rawCoverage?[key]?.doubleValue.flatMap { Int(exactly: $0) }.flatMap { $0 >= 0 ? $0 : nil }
        }
        let inferredZero = count("inferredZero")
        let covered = count("covered") ?? (status == "unavailable" ? 0 : max(1, inferredZero ?? 0))
        let coverage = MeasureEstimateCoverage(
            covered: covered, total: count("total") ?? max(1, covered),
            inferredZero: inferredZero, alternativesCovered: count("alternativesCovered"),
            alternativesTotal: count("alternativesTotal"), mean: rawCoverage?["mean"]?.doubleValue,
            lowerProductId: rawCoverage?["lowerProductId"]?.stringValue,
            upperProductId: rawCoverage?["upperProductId"]?.stringValue)
        let upper = json?["upper"]?.doubleValue
        let estimate: MeasureEstimate =
            switch (status, json?["lower"]?.doubleValue) {
            case ("complete", let lower?): .complete(.init(lower: lower, upper: upper, coverage: coverage))
            case ("partial", let lower?): .partial(.init(lower: lower, upper: upper, coverage: coverage))
            case ("pending", _):
                .pending(
                    .init(
                        reason: json?["reason"]?.stringValue == "totals_stale" ? .totalsStale : .totalsMissing
                    ))
            case ("unavailable", _):
                .unavailable(
                    .init(
                        reason: .init(rawValue: json?["reason"]?.stringValue ?? "no_data"),
                        coverage: rawCoverage == nil || rawCoverage == .null ? nil : coverage))
            default: .unavailable(.init(reason: .noData))
            }
        self.init(estimate: estimate)
    }
}
