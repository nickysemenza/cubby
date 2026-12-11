import CubbyAPISupport
import CubbyKitCore
import Foundation

/// Text/date/classifier evidence scoring for one photo's local analysis against one catalog row.
/// Candidate ranking (a manually chosen catalog), deterministic routing (automatic assignment),
/// and type suggestion (the "Suggested: …" chip) all walk this same weighted-max formula; keeping
/// it here means a weight tuning change cannot drift between call sites.
public enum PhotoEvidenceScorer {
    // Recognized OCR text scores near 1:1 with its own Vision confidence — the least ambiguous of
    // the three signals.
    private static let textWeight = 0.96
    // A same-day temporal-field match (or same-day edit on an interval record) is slightly less
    // certain than exact recognized text.
    private static let temporalWeight = 0.88
    // An untouched record whose active span merely contains the capture day stays below
    // auto-routing thresholds while still ranking ahead of unrelated records and below same-day
    // edited or observed records.
    private static let activeSpanWeight = 0.52
    // The Vision classifier only nudges an otherwise-supported score; it never carries a match by
    // itself.
    private static let classifierWeight = 0.08
    // Below this length, recognized text is noise (stray glyphs, single characters).
    private static let minimumRecognizedTextLength = 3

    public struct Score: Codable, Sendable {
        public let text: Double
        public let classifier: Double
        public let date: Double
        public let identity: Double

        public init(text: Double, classifier: Double, date: Double, identity: Double) {
            self.text = text
            self.classifier = classifier
            self.date = date
            self.identity = identity
        }

        public var combined: Double {
            min(1, max(text, date, identity) + classifier * PhotoEvidenceScorer.classifierWeight)
        }

        /// No evidence at all — `rankRows`' fallback when nothing has been prepared yet to score
        /// against (developer overlays still needs *a* score to render, even a zero one).
        public static let zero = Score(text: 0, classifier: 0, date: 0, identity: 0)
    }

    /// Per-entity-type policy verdict for one analysis. The classifier match is modeled as two
    /// optional fields rather than a tuple so the type can be `Codable` (for the CLI's JSON dump).
    public struct PolicyMatch: Codable, Sendable {
        public let classifierIdentifier: String?
        public let classifierConfidence: Double?
        public let meetsMinimumScore: Bool
        public let minimumScore: Double

        public init(
            classifierIdentifier: String?, classifierConfidence: Double?, meetsMinimumScore: Bool,
            minimumScore: Double
        ) {
            self.classifierIdentifier = classifierIdentifier
            self.classifierConfidence = classifierConfidence
            self.meetsMinimumScore = meetsMinimumScore
            self.minimumScore = minimumScore
        }
    }

    /// The best of `analysis`'s classifications that names one of `policy`'s labels: the label
    /// that matched and its confidence.
    public static func classifierMatch(
        _ analysis: PhotoLocalAnalysis, policy: PhotoRoutingPolicy
    ) -> (identifier: String, confidence: Double)? {
        analysis.classifications
            .filter { classification in
                let identifier = classification.identifier.lowercased()
                return policy.classifierLabels.contains { identifier.contains($0.lowercased()) }
            }
            .max { $0.confidence < $1.confidence }
            .map { (identifier: $0.identifier, confidence: $0.confidence) }
    }

    /// A policy's declared candidate fields, read off `row.raw` — the one place `candidateFields`
    /// is read. Used both for text-evidence matching (`searchableText`, folded into one lowercased
    /// string) and for a candidate's display description (kept as separate values so the display
    /// format can differ from the matching format).
    public static func candidateFieldValues(_ row: EntityRow, policy: PhotoRoutingPolicy?) -> [String] {
        policy?.candidateFields.compactMap { row.raw[$0]?.stringValue } ?? []
    }

    /// Title plus the policy's declared candidate fields, space-joined. Case-preserving; callers
    /// lowercase it to match against already-lowercased recognized text.
    public static func searchableText(_ row: EntityRow, policy: PhotoRoutingPolicy?) -> String {
        ([row.title] + candidateFieldValues(row, policy: policy)).joined(separator: " ")
    }

    /// Weighted evidence score for one row against one analysis. `identity` is 1 when the caller
    /// already knows the row is the right one by some non-text signal (a visual match, an
    /// authoritative owner) and 0 otherwise — callers compute it themselves since what counts as
    /// "identity" differs between candidate ranking and deterministic routing.
    public static func score(
        analysis: PhotoLocalAnalysis, row: EntityRow, policy: PhotoRoutingPolicy?, identity: Double
    ) -> Score {
        let searchable = searchableText(row, policy: policy).lowercased()
        let textScore = analysis.recognizedText.reduce(0.0) { score, text in
            let recognized = text.text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard recognized.count >= minimumRecognizedTextLength, searchable.contains(recognized)
            else { return score }
            return max(score, textWeight * text.confidence)
        }
        let classifierScore =
            policy.flatMap { classifierMatch(analysis, policy: $0)?.confidence } ?? 0
        let dateScore: Double = {
            guard let policy, let day = analysis.capturedAt.map({ PlainDate($0).rawValue }) else {
                return 0
            }
            let exactTemporalMatch = policy.temporalFields.contains { field in
                row.raw.pathText(field)?.hasPrefix(day) == true
            }
            if exactTemporalMatch { return temporalWeight }
            if policy.captureDayFilter != nil {
                if row.raw["updatedAt"]?.stringValue?.hasPrefix(day) == true
                    || row.raw["observedOn"]?.stringValue?.hasPrefix(day) == true
                    || row.raw["lastObservedOn"]?.stringValue?.hasPrefix(day) == true
                {
                    return temporalWeight
                }
                if isActiveSpanContaining(day: day, row: row, policy: policy) {
                    return activeSpanWeight
                }
            }
            return 0
        }()
        return Score(text: textScore, classifier: classifierScore, date: dateScore, identity: identity)
    }

    /// Checks whether `day` (`yyyy-MM-dd`) falls within an interval record's declared span
    /// (`temporalFields` start/end dates). Open-ended active records (start <= day, end == nil)
    /// count as active on `day`.
    private static func isActiveSpanContaining(
        day: String, row: EntityRow, policy: PhotoRoutingPolicy
    ) -> Bool {
        let dates = policy.temporalFields.compactMap { field -> (field: String, day: String)? in
            guard let text = row.raw.pathText(field), text.count >= 10 else { return nil }
            return (field, String(text.prefix(10)))
        }
        guard !dates.isEmpty else { return false }
        let startDates = dates.filter { !$0.field.hasSuffix(".end") }.map(\.day)
        let endDates = dates.filter { $0.field.hasSuffix(".end") }.map(\.day)
        let earliestStart = startDates.min()
        let latestEnd = endDates.max()
        if let earliestStart, day < earliestStart { return false }
        if let latestEnd, day > latestEnd { return false }
        return earliestStart != nil || latestEnd != nil
    }

    /// Per-entity-type policy verdicts for one analysis — what `suggestedSource` picks the max of,
    /// and what the CLI's `photo analyze --json` dumps under `routing`.
    public static func policyMatches(_ analysis: PhotoLocalAnalysis) -> [EntityKey: PolicyMatch] {
        PhotoImportCatalog.routingPolicies.mapValues { policy in
            let match = classifierMatch(analysis, policy: policy)
            return PolicyMatch(
                classifierIdentifier: match?.identifier,
                classifierConfidence: match?.confidence,
                meetsMinimumScore: (match?.confidence ?? 0) >= policy.minimumScore,
                minimumScore: policy.minimumScore)
        }
    }
}
