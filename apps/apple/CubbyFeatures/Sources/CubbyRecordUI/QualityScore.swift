import CubbyDesignSystem
import CubbyKit
import Foundation

/// One check as `fieldExplanation.explain` sends it.
package typealias ExplainedQualityCheck = FieldExplanationQualityCheck

package extension ExplainedQualityCheck {
    typealias Receipt = FieldExplanationQualityException

    /// A defect gate or diagnostic never enters the weighted score denominator.
    var counts: Bool { weight > 0 }

    /// Essential checks carry weight 3 and halve the score while open.
    var isEssential: Bool { weight >= 3 }

    /// Server-computed score preview if this check were exempted.
    var previewScoreAfterExemption: Int? {
        if case .value(let value) = scoreAfterExemption { return value }
        return nil
    }

    /// 0 = essential (3x), 1 = core (2x), 2 = polish (1x), 3 = defect gate / diagnostic (0).
    var tierBucket: Int {
        if weight >= 3 { return 0 }
        if weight >= 2 { return 1 }
        if weight >= 1 { return 2 }
        return 3
    }

    /// The check's state on a score bar; nil for a clean defect gate or diagnostic.
    var scoreState: ScoreSegment.State? {
        switch state {
        case .excepted: .exempt
        case .gap:
            if kind == .defect {
                .defect
            } else if !counts {
                nil
            } else {
                isEssential ? .essentialGap : .gap
            }
        case .satisfied: counts ? .pass : nil
        case .unrecognized: nil
        }
    }

    /// Reading order: tier (essential -> core -> polish -> defect gate), then open gaps first.
    var exceptionRank: Int {
        let stateBucket: Int =
            switch state {
            case .gap: kind == .defect ? 0 : 1
            case .unrecognized: 2
            case .excepted: 3
            case .satisfied: 4
            }
        return tierBucket * 10 + stateBucket
    }
}

/// A record's quality score with the counts it is made of. Every number is the server's; this only
/// arranges them, from the row's own projection or from the explained breakdown.
package struct QualityScore: Hashable {
    package let score: Double?
    package let passed: Int
    package let missing: Int
    package let exempt: Int
    package let earnedWeight: Double
    package let totalWeight: Double
    package let halved: Bool
    package let scoreCap: Double?
    package let status: String?
    package let blankReasonCode: String?
    package let blankSummary: String?
    package let segments: [ScoreSegment]

    /// The denominator count: exempt checks and defect gates are outside it.
    package var counted: Int { passed + missing }

    /// Unhalved weighted percentage before any essential-check halving or cap.
    package var rawPct: Int? {
        totalWeight > 0 ? Int((100 * earnedWeight / totalWeight).rounded()) : nil
    }

    package var statusLabel: String? { status.map(FieldEnvelopePresentation.dataQualityLabel) }

    /// `83`, or a dash when the server leaves the score blank.
    package var figure: String { score.map { ValueFormat.count($0.rounded()) } ?? "—" }

    /// `5 of 6`, nil for a record with no counted check.
    package var fraction: String? {
        counted > 0 ? "\(ValueFormat.count(passed)) of \(ValueFormat.count(counted))" : nil
    }

    package var exemptText: String? { exempt > 0 ? "\(ValueFormat.count(exempt)) exempt" : nil }

    /// Canonical labels matching `dataQualityBlankReasonLabel` on web and server.
    package static func blankReasonLabel(for code: String) -> String? {
        switch code {
        case "not_checked": "Not checked"
        case "failed": "Failed"
        case "waiting": "Waiting"
        case "nothing_to_check": "Nothing to check"
        case "all_exempt": "All exempt"
        default: nil
        }
    }

    package var blankReason: String {
        if let blankSummary, !blankSummary.isEmpty {
            return blankSummary
        }
        if let blankReasonCode, let label = Self.blankReasonLabel(for: blankReasonCode) {
            return label
        }
        switch status {
        case "defect": return "Failed"
        case "complete_with_exceptions": return "All exempt"
        default:
            if exempt > 0 && counted == 0 {
                return "All exempt"
            }
            if status == "not_assessed" {
                return "Nothing to check"
            }
            return "Not checked"
        }
    }

    /// The score in words for VoiceOver and a tooltip.
    package var spoken: String {
        let lead = score == nil ? blankReason : "Quality \(figure) of 100"
        return [
            lead, statusLabel, fraction.map { "\($0) checks passed" },
            halved ? "halved by essential check" : nil, exemptText,
        ]
        .compactMap { $0 }.joined(separator: ", ")
    }

    package init(
        breakdown: QualityBreakdown, blankReasonCode: String? = nil, blankSummary: String? = nil
    ) {
        score = breakdown.score.map(Double.init)
        passed = breakdown.passed
        missing = breakdown.missing
        exempt = breakdown.exempt
        earnedWeight = breakdown.earnedWeight.map(Double.init) ?? breakdown.satisfiedWeight
        totalWeight = breakdown.totalWeight.map(Double.init) ?? breakdown.expectedWeight
        halved = breakdown.scoreHalved == true
        scoreCap = breakdown.scoreCap
        status = breakdown.status.rawValue
        self.blankReasonCode = blankReasonCode
        self.blankSummary = breakdown.score == nil ? Self.nonEmpty(blankSummary) : nil
        segments = breakdown.checks.compactMap { check in
            check.scoreState.map {
                ScoreSegment(
                    id: check.check, label: check.label, state: $0,
                    weight: check.weight > 0 ? check.weight : 2)
            }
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
        blankReasonCode = value["blankReason"]?.stringValue
        blankSummary = score == nil ? Self.nonEmpty(value["blankSummary"]?.stringValue) : nil
        passed = count("passed")
        missing = count("missing")
        exempt = count("exempt")
        earnedWeight = value["earnedWeight"]?.doubleValue ?? Double(passed)
        totalWeight = value["totalWeight"]?.doubleValue ?? Double(passed + missing)
        halved = value["halved"]?.boolValue ?? false
        scoreCap = nil
        let gaps = value["gaps"]?.arrayValue ?? []
        let exceptions = (value["exceptions"]?.arrayValue ?? []).filter {
            $0["state"]?.stringValue.map { $0 == "active" } ?? true
        }
        let missingWeight = max(0, totalWeight - earnedWeight)
        segments =
            Self.named(gaps, count: missing, missingWeight: missingWeight, halved: halved, state: .gap)
            + Self.run(.pass, count: passed, weight: earnedWeight)
            + Self.named(exceptions, count: exempt, missingWeight: 0, halved: false, state: .exempt)
    }

    /// One segment per named check when the row names exactly the counted ones. A row also lists
    /// gaps outside the score, so any disagreement draws the server's count as one run instead.
    private static func named(
        _ items: [JSONValue], count: Int, missingWeight: Double, halved: Bool,
        state: ScoreSegment.State
    )
        -> [ScoreSegment]
    {
        var seen: Set<String> = []
        let nonDefectCount = items.filter { $0["kind"]?.stringValue != "defect" }.count
        let perMissingWeight =
            state == .gap && nonDefectCount > 0 && missingWeight > 0
            ? missingWeight / Double(nonDefectCount) : 1
        let checks = items.compactMap { item -> ScoreSegment? in
            guard let check = item["check"]?.stringValue, seen.insert(check).inserted else { return nil }
            let defect = item["kind"]?.stringValue == "defect"
            let segState: ScoreSegment.State =
                state == .gap
                ? (defect ? .defect : (halved && nonDefectCount == 1 ? .essentialGap : .gap))
                : state
            return ScoreSegment(
                id: check, label: label(check), state: segState,
                weight: defect ? 2 : perMissingWeight)
        }
        if state == .gap && checks.contains(where: { $0.state == .defect }) {
            return checks
        }
        if checks.count == count { return checks }
        return run(
            state == .gap && halved ? .essentialGap : state, count: count,
            weight: state == .gap && missingWeight > 0 ? missingWeight : nil)
    }

    private static func run(_ state: ScoreSegment.State, count: Int, weight: Double? = nil)
        -> [ScoreSegment]
    {
        let w = weight ?? Double(count)
        guard count > 0 || w > 0 else { return [] }
        return [
            ScoreSegment(
                id: "\(state)", label: count == 1 ? "1 check" : "\(ValueFormat.count(count)) checks",
                state: state, weight: max(1, w), checkCount: count)
        ]
    }

    private static func nonEmpty(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty
        else { return nil }
        return trimmed
    }

    /// The row sends a check's key without its label.
    private static func label(_ check: String) -> String {
        let words = FieldKeyWords.spaced(check)
        return words.prefix(1).uppercased() + words.dropFirst()
    }
}
