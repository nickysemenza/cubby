import CubbyDesignSystem
import CubbyKit

/// One check as `fieldExplanation.explain` sends it. The generated name is a structural hash, so
/// it is spelled only in this file.
package typealias ExplainedQualityCheck = Schemaebc1c8adItem

package extension ExplainedQualityCheck {
    typealias Receipt = Schemaebc1c8adItemException

    /// A diagnostic is reported but never counted.
    var counts: Bool { weight > 0 }

    /// The check's state on a score bar; nil for one the score never includes.
    var scoreState: ScoreSegment.State? {
        switch state {
        case .excepted: counts ? .exempt : nil
        case .gap: kind == .defect ? .defect : (counts ? .gap : nil)
        case .satisfied: counts ? .pass : nil
        case .unrecognized: nil
        }
    }

    /// Reading order: defects, missing data, exemptions, then what passed.
    var exceptionRank: Int {
        switch state {
        case .gap: kind == .defect ? 0 : 1
        case .unrecognized: 2
        case .excepted: 3
        case .satisfied: 4
        }
    }
}

/// A record's quality score with the counts it is made of. Every number is the server's; this only
/// arranges them, from the row's own projection or from the explained breakdown.
package struct QualityScore: Hashable {
    package let score: Double?
    package let passed: Int
    package let missing: Int
    package let exempt: Int
    package let status: String?
    package let segments: [ScoreSegment]

    /// The denominator: exempt checks and diagnostics are outside it.
    package var counted: Int { passed + missing }

    package var statusLabel: String? { status.map(FieldEnvelopePresentation.dataQualityLabel) }

    /// `83`, or a dash while nothing is counted.
    package var figure: String { score.map { ValueFormat.count($0.rounded()) } ?? "—" }

    /// `5 of 6`, nil for a record with no counted check.
    package var fraction: String? {
        counted > 0 ? "\(ValueFormat.count(passed)) of \(ValueFormat.count(counted))" : nil
    }

    package var exemptText: String? { exempt > 0 ? "\(ValueFormat.count(exempt)) exempt" : nil }

    /// The score in words for VoiceOver and a tooltip.
    package var spoken: String {
        let lead = score == nil ? (exempt > 0 ? "All exempt" : "Not assessed") : "Quality \(figure) of 100"
        return [lead, statusLabel, fraction.map { "\($0) checks passed" }, exemptText]
            .compactMap { $0 }.joined(separator: ", ")
    }

    package init(breakdown: QualityBreakdown) {
        score = breakdown.score.map(Double.init)
        passed = breakdown.passed
        missing = breakdown.missing
        exempt = breakdown.exempt
        status = breakdown.status.rawValue
        segments = breakdown.checks.compactMap { check in
            check.scoreState.map { ScoreSegment(id: check.check, label: check.label, state: $0) }
        }
    }

    /// The row's own `dataQuality`, before any explanation loads; nil when the row has none.
    package init?(row raw: JSONValue) {
        guard let value = raw.recordValue(DetailQualityModel.fieldKey), value.objectValue != nil else {
            return nil
        }
        let count = { (key: String) in value[key]?.doubleValue.map { Int($0) } ?? 0 }
        score = value["score"]?.doubleValue
        status = value["status"]?.stringValue
        passed = count("passed")
        missing = count("missing")
        exempt = count("exempt")
        let gaps = value["gaps"]?.arrayValue ?? []
        let exceptions = (value["exceptions"]?.arrayValue ?? []).filter {
            $0["state"]?.stringValue.map { $0 == "active" } ?? true
        }
        segments =
            Self.run(.pass, count: passed)
            + Self.named(gaps, count: missing, state: .gap)
            + Self.named(exceptions, count: exempt, state: .exempt)
    }

    /// One segment per named check when the row names exactly the counted ones. A row also lists
    /// gaps outside the score, so any disagreement draws the server's count as one run instead.
    private static func named(_ items: [JSONValue], count: Int, state: ScoreSegment.State)
        -> [ScoreSegment]
    {
        var seen: Set<String> = []
        let checks = items.compactMap { item -> ScoreSegment? in
            guard let check = item["check"]?.stringValue, seen.insert(check).inserted else { return nil }
            let defect = item["kind"]?.stringValue == "defect"
            return ScoreSegment(
                id: check, label: label(check), state: state == .gap && defect ? .defect : state)
        }
        return checks.count == count ? checks : run(state, count: count)
    }

    private static func run(_ state: ScoreSegment.State, count: Int) -> [ScoreSegment] {
        guard count > 0 else { return [] }
        return [
            ScoreSegment(
                id: "\(state)", label: count == 1 ? "1 check" : "\(ValueFormat.count(count)) checks",
                state: state, weight: Double(count))
        ]
    }

    /// The row sends a check's key without its label.
    private static func label(_ check: String) -> String {
        let words = FieldKeyWords.spaced(check)
        return words.prefix(1).uppercased() + words.dropFirst()
    }
}
