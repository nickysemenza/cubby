import CubbyKit

extension MeasuredAmount {
    /// A server estimate, where an absent `upper` is a single reported figure. An arm this build
    /// does not know reads as missing, never as zero.
    init(_ estimate: MeasureEstimate?) {
        switch estimate {
        case .complete(let known):
            self.init(
                MeasuredBounds(
                    lower: known.lower, upper: known.upper,
                    inferredZeroCount: known.coverage.inferredZero ?? 0),
                covered: known.coverage.alternativesCovered, alternatives: known.coverage.alternativesTotal)
        case .partial(let known):
            self.init(
                MeasuredBounds(
                    lower: known.lower, upper: known.upper,
                    inferredZeroCount: known.coverage.inferredZero ?? 0), isPartial: true,
                covered: known.coverage.alternativesCovered, alternatives: known.coverage.alternativesTotal)
        case .pending: self = .pending
        case .unavailable, .unrecognized, nil: self = .missing
        }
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
        guard let json, status == "complete" || status == "partial",
            let lower = json["lower"]?.doubleValue
        else {
            self = status == "pending" ? .pending : .missing
            return
        }
        self.init(
            MeasuredBounds(
                lower: lower, upper: json["upper"]?.doubleValue,
                inferredZeroCount: json["coverage"]?["inferredZero"]?.doubleValue.map { Int($0) } ?? 0),
            isPartial: status == "partial",
            covered: json["coverage"]?["alternativesCovered"]?.doubleValue.flatMap { Int(exactly: $0) },
            alternatives: json["coverage"]?["alternativesTotal"]?.doubleValue.flatMap { Int(exactly: $0) })
    }
}
