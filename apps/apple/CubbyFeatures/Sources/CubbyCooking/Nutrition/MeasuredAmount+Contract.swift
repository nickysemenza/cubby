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
                    lower: value.lower, upper: value.upper, inferredZeroCount: value.inferredZero ?? 0,
                    supplementFdcIds: value.supplementFdcIds ?? []),
                isPartial: value.partial, covered: value.alternativesCovered,
                alternatives: value.alternativesTotal)
        default: self = .missing
        }
    }

    /// The same estimate read from a record payload that has not been decoded.
    init(json: JSONValue?) {
        self.init(MeasureEstimate(recordJSON: json))
    }
}

extension MeasureEstimate {
    /// Older records can omit contributor counts, even for known estimates.
    nonisolated init(recordJSON json: JSONValue?) {
        guard var fields = json?.objectValue else {
            self = .unavailable(.init(reason: .noData))
            return
        }
        let status = fields["status"]?.stringValue
        if status == "pending" { fields["reason"] = fields["reason"] ?? "totals_missing" }
        if status == "unavailable" { fields["reason"] = fields["reason"] ?? "no_data" }
        let known = status == "complete" || status == "partial"
        if known { fields["upper"] = fields["upper"] ?? .null }
        if known || fields["coverage"]?.objectValue != nil {
            var coverage = fields["coverage"]?.objectValue ?? [:]
            let inferred = coverage["inferredZero"]?.doubleValue ?? 0
            let covered = coverage["covered"]?.doubleValue ?? (known ? max(1, inferred) : 0)
            coverage["covered"] = .number(covered)
            coverage["total"] = coverage["total"] ?? .number(max(1, covered))
            fields["coverage"] = .object(coverage)
        }
        self =
            (try? JSONValue.object(fields).decoded(MeasureEstimate.self))
            ?? .unavailable(.init(reason: .noData))
    }
}
