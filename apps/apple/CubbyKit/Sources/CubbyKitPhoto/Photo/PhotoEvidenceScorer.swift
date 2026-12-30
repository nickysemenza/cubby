import CubbyAPISupport
import CubbyKitCore
import Foundation

/// Evidence scoring for one photo's local analysis against one catalog row. Candidate ranking (a
/// manually chosen catalog), deterministic routing (automatic assignment), the unified cross-type
/// "Suggested" list and type suggestion (the "Suggested: …" chip) all walk this one formula, so a
/// weight tuning change cannot drift between call sites.
///
/// Signals are grouped into independent families — identity, text, time and batch — that are
/// combined with a noisy-OR *within one photo*. A batch aggregates per-photo scores afterwards
/// (`aggregate(_:)`), so one photo's OCR never combines with another photo's capture date.
/// Correlated signals (server lexical tier and local OCR; a perceptual-hash owner and visual
/// similarity) share a family and take the max instead of compounding.
public enum PhotoEvidenceScorer {
    // Recognized OCR text that covers a record's title scores near 1:1 with its own Vision
    // confidence.
    static let textWeight = 0.96
    // Notes and AI descriptions are long and generic: they can break a tie but never carry a
    // match on their own.
    static let secondaryTextWeight = 0.3
    // A same-day temporal-field match is slightly less certain than exact recognized text.
    static let temporalWeight = 0.88
    // An untouched record whose active span merely contains the capture day stays below
    // auto-routing thresholds while still ranking ahead of unrelated records.
    static let activeSpanWeight = 0.52
    // A record edited today says little about a photo also taken today.
    static let editedTodayWeight = 0.45
    // The Vision classifier only nudges an otherwise-supported score; it never carries a match by
    // itself.
    static let classifierWeight = 0.08
    /// The Vision confidence a classification needs before it counts toward a type — the same bar
    /// the library grid's category filters use (`PhotoCategoryHit.minimumCategoryConfidence`).
    public static let classifierMinimumConfidence = 0.3
    // Below this length, a single recognized token is noise.
    static let minimumSingleTokenLength = 4

    // MARK: - Score

    public enum Family: String, Codable, Sendable, Hashable, CaseIterable {
        case identity
        case text
        case time
        case batch
    }

    /// Why a suggestion ranks where it does, as one short human label.
    public enum Reason: String, Codable, Sendable, Hashable {
        case barcode
        case alreadyAttached
        case looksLike
        case labelText
        case matchingMealSlot
        case sameDayMeal
        case sameDay
        case nearCaptureDate
        case boughtRecently
        case sameBatch
        case related
        case typeOnly

        public var label: String {
            switch self {
            case .barcode: "Barcode match"
            case .alreadyAttached: "Already attached"
            case .looksLike: "Looks like"
            case .labelText: "Label text"
            case .matchingMealSlot: "Matching meal time"
            case .sameDayMeal: "Same-day meal"
            case .sameDay: "Same day"
            case .nearCaptureDate: "Near capture date"
            case .boughtRecently: "Bought around then"
            case .sameBatch: "Same batch"
            case .related: "Related record"
            case .typeOnly: "Looks like this type"
            }
        }
    }

    public struct Score: Codable, Sendable, Hashable {
        /// The text family: max of local OCR coverage and the normalized server lexical score.
        public let text: Double
        public let classifier: Double
        /// The time family (continuous capture-date proximity).
        public let date: Double
        /// The identity family: strong hash owner, exact barcode, strong or continuous visual.
        public let identity: Double
        /// Batch/burst proximity and related-record evidence.
        public let batch: Double
        /// `true` when identity evidence is decisive (strong hash owner, exact barcode or GTIN,
        /// strong visual match). Ranking compares this tier before `combined`, so text and date
        /// scores near 0.9 can never outrank it.
        public let isIdentityTier: Bool
        /// Whole calendar days between capture and the record's closest date, when known.
        public let dayDistance: Int?
        public let reason: Reason?
        /// Photos in the batch whose own score supports this row (`aggregate(_:)`).
        public let supportingPhotos: Int

        public init(
            text: Double, classifier: Double, date: Double, identity: Double, batch: Double = 0,
            isIdentityTier: Bool? = nil, dayDistance: Int? = nil, reason: Reason? = nil,
            supportingPhotos: Int = 1
        ) {
            self.text = text
            self.classifier = classifier
            self.date = date
            self.identity = identity
            self.batch = batch
            self.isIdentityTier = isIdentityTier ?? (identity >= 1)
            self.dayDistance = dayDistance
            self.reason = reason
            self.supportingPhotos = supportingPhotos
        }

        /// Noisy-OR of the independent families, then the classifier nudge.
        public var combined: Double {
            min(
                1,
                PhotoEvidenceScorer.noisyOR([identity, text, date, batch])
                    + classifier * PhotoEvidenceScorer.classifierWeight)
        }

        /// Families contributing meaningful evidence (≥ 0.2) — the first tiebreaker after
        /// `combined`.
        public var familyCount: Int {
            [identity, text, date, batch].filter { $0 >= 0.2 }.count
        }

        /// No evidence at all — `rankRows`' fallback when nothing has been prepared yet to score
        /// against (developer overlays still need *a* score to render, even a zero one).
        public static let zero = Score(text: 0, classifier: 0, date: 0, identity: 0)
    }

    /// `1 - Π(1 - sᵢ)` over values clamped to `0...1`.
    public static func noisyOR(_ values: [Double]) -> Double {
        1 - values.reduce(1) { $0 * (1 - min(1, max(0, $1))) }
    }

    // MARK: - Inputs

    /// The server search hit for a row, normalized into the text family.
    public struct ServerTextHit: Sendable, Hashable {
        public let matchKind: SearchMatchKind
        public let scores: SearchHitScores?

        public init(matchKind: SearchMatchKind, scores: SearchHitScores?) {
            self.matchKind = matchKind
            self.scores = scores
        }

        /// One bounded `0...1` lexical score. Unbounded finite scores (`tier`, `textRank`,
        /// `rerankScore`) squash through `x / (1 + x)`; similarities clamp. Exact and prefix
        /// matches carry a floor because the server already proved the identifier matched.
        public var normalized: Double {
            let floor: Double =
                switch matchKind {
                case .exact: 0.85
                case .prefix: 0.6
                case .text: 0.35
                case .fuzzy: 0.25
                case .semantic, .unrecognized: 0.15
                }
            func squash(_ value: Double?) -> Double {
                guard let value, value.isFinite, value > 0 else { return 0 }
                return value / (1 + value)
            }
            func clamp(_ value: Double?) -> Double {
                guard let value, value.isFinite else { return 0 }
                return min(1, max(0, value))
            }
            let measured = max(
                squash(scores?.tier) * 0.9, squash(scores?.textRank), clamp(scores?.trigramSimilarity),
                clamp(scores?.vectorSimilarity) * 0.7, squash(scores?.rerankScore))
            return min(0.9, max(floor, measured))
        }

        public var tier: Double? {
            guard let tier = scores?.tier, tier.isFinite else { return nil }
            return tier
        }
    }

    /// Non-text, non-time signals for one photo × one row, gathered by the caller.
    public struct Signals: Sendable, Hashable {
        public var strongHashOwner: Bool
        public var possibleHashOwner: Bool
        /// Continuous feature-print similarity in `0...1` (`PhotoVisualEvidenceMatcher`).
        public var visualSimilarity: Double
        public var strongVisualMatch: Bool
        public var server: ServerTextHit?
        /// Burst/batch proximity in `0...1`: a nearby capture already assigned to this row.
        public var batch: Double
        /// `findRelated` or "already assigned in this batch" evidence in `0...1`.
        public var related: Double

        public init(
            strongHashOwner: Bool = false, possibleHashOwner: Bool = false, visualSimilarity: Double = 0,
            strongVisualMatch: Bool = false, server: ServerTextHit? = nil, batch: Double = 0,
            related: Double = 0
        ) {
            self.strongHashOwner = strongHashOwner
            self.possibleHashOwner = possibleHashOwner
            self.visualSimilarity = visualSimilarity
            self.strongVisualMatch = strongVisualMatch
            self.server = server
            self.batch = batch
            self.related = related
        }

        public static let none = Signals()
    }

    /// Calendar, clock and text corpus shared by every score in one ranking pass.
    public struct Context: Sendable {
        public var calendar: Calendar
        public var now: Date
        public var corpus: PhotoTextCorpus?

        public init(calendar: Calendar = .current, now: Date = .now, corpus: PhotoTextCorpus? = nil) {
            self.calendar = calendar
            self.now = now
            self.corpus = corpus
        }
    }

    // MARK: - Classifier

    public struct PolicyMatch: Codable, Sendable {
        public let classifierIdentifier: String?
        public let classifierConfidence: Double?
        public let meetsMinimumScore: Bool
        public let minimumScore: Double
    }

    /// The best of `analysis`'s classifications whose identifier *is* one of `policy`'s labels
    /// (exact, case-insensitive — the grid's category semantics), ties broken by identifier.
    public static func classifierMatch(
        _ analysis: PhotoLocalAnalysis, policy: PhotoRoutingPolicy
    ) -> (identifier: String, confidence: Double)? {
        let labels = Set(policy.classifierLabels.map { $0.lowercased() })
        return analysis.classifications.lazy
            .filter { labels.contains($0.identifier.lowercased()) }
            .min { lhs, rhs in
                lhs.confidence == rhs.confidence
                    ? lhs.identifier < rhs.identifier : lhs.confidence > rhs.confidence
            }
            .map { (identifier: $0.identifier, confidence: $0.confidence) }
    }

    /// Per-entity-type classifier verdicts — what the CLI's `photo analyze --json` dumps under
    /// `routing`.
    public static func policyMatches(_ analysis: PhotoLocalAnalysis) -> [EntityKey: PolicyMatch] {
        PhotoImportCatalog.routingPolicies.mapValues { policy in
            let match = classifierMatch(analysis, policy: policy)
            return PolicyMatch(
                classifierIdentifier: match?.identifier,
                classifierConfidence: match?.confidence,
                meetsMinimumScore: (match?.confidence ?? 0) >= classifierMinimumConfidence,
                minimumScore: classifierMinimumConfidence)
        }
    }

    static func rankedQualifyingMatches(
        from matches: [EntityKey: PolicyMatch], allowed: Set<EntityKey>? = nil
    ) -> [(entity: EntityKey, identifier: String, confidence: Double)] {
        matches
            .compactMap { key, match -> (entity: EntityKey, identifier: String, confidence: Double)? in
                guard allowed?.contains(key) ?? true, match.meetsMinimumScore,
                    let identifier = match.classifierIdentifier, let confidence = match.classifierConfidence
                else { return nil }
                return (entity: key, identifier: identifier, confidence: confidence)
            }
            .sorted { lhs, rhs in
                lhs.confidence == rhs.confidence
                    ? lhs.entity.rawValue < rhs.entity.rawValue : lhs.confidence > rhs.confidence
            }
    }

    /// The type suggestion for one analysis among `allowed` types: highest classifier confidence
    /// at or above `classifierMinimumConfidence`, ties broken by entity key — never by dictionary
    /// iteration order.
    public static func suggestedType(
        for analysis: PhotoLocalAnalysis, allowed: Set<EntityKey>? = nil
    ) -> (entity: EntityKey, identifier: String, confidence: Double)? {
        rankedQualifyingMatches(from: policyMatches(analysis), allowed: allowed).first
    }

    // MARK: - Fields

    /// Long free-text fields: secondary text evidence only.
    static let secondaryFields: Set<String> = ["notes", "aiDescription"]
    /// Identifier-like fields compared as whole normalized values, not tokens.
    static let identifierFields = ["model", "orderId", "barcode", "primaryGtin", "website"]
    /// The Product field holding its primary barcode payload (GTIN/UPC/EAN), a field envelope
    /// read through `recordValue`.
    static let barcodeField = "primaryGtin"
    /// The `externalIds[].kind` (`ExternalIdKind.gtin14`) whose `externalId` is a barcode payload.
    /// Other kinds (ASINs, retailer item numbers) are numeric too but never printed as barcodes.
    static let barcodeExternalIDKind = "gtin14"

    /// A policy's declared candidate fields, read off `row.raw` — the one place `candidateFields`
    /// is read for display.
    public static func candidateFieldValues(_ row: EntityRow, policy: PhotoRoutingPolicy?) -> [String] {
        policy?.candidateFields.compactMap { row.raw.recordValue($0)?.stringValue } ?? []
    }

    /// Title, aliases and non-secondary candidate fields: the text a label would print.
    static func primaryText(_ row: EntityRow, policy: PhotoRoutingPolicy?) -> [String] {
        let aliases = row.raw.recordValue("aliases")?.arrayValue?.compactMap(\.stringValue) ?? []
        let fields =
            policy?.candidateFields
            .filter { !secondaryFields.contains($0) }
            .compactMap { row.raw.recordValue($0)?.stringValue } ?? []
        return [row.title] + aliases + fields
    }

    static func secondaryText(_ row: EntityRow, policy: PhotoRoutingPolicy?) -> [String] {
        policy?.candidateFields
            .filter { secondaryFields.contains($0) }
            .compactMap { row.raw.recordValue($0)?.stringValue } ?? []
    }

    // MARK: - Scoring

    /// Compatibility entry point: `identity` is 1 when the caller already knows the row is the
    /// right one by some non-text signal (a visual match, an authoritative owner).
    public static func score(
        analysis: PhotoLocalAnalysis, row: EntityRow, policy: PhotoRoutingPolicy?, identity: Double
    ) -> Score {
        score(
            analysis: analysis, row: row, entity: entity(for: policy), policy: policy,
            signals: Signals(strongHashOwner: identity >= 1), context: Context())
    }

    /// One photo × one row: every family scored, then combined with a noisy-OR.
    public static func score(
        analysis: PhotoLocalAnalysis, row: EntityRow, entity: EntityKey?, policy: PhotoRoutingPolicy?,
        signals: Signals, context: Context
    ) -> Score {
        let barcode = barcodeMatches(analysis, row: row)
        let localText = textScore(analysis: analysis, row: row, policy: policy, corpus: context.corpus)
        let serverText = (signals.server?.normalized ?? 0) * 0.85
        let text = max(localText, serverText)
        let visual = min(0.8, max(0, signals.visualSimilarity) * 0.8)
        let identity = max(
            signals.strongHashOwner || barcode ? 1 : 0,
            signals.strongVisualMatch ? 0.97 : 0,
            signals.possibleHashOwner ? 0.6 : 0,
            visual)
        let isIdentityTier = signals.strongHashOwner || barcode || signals.strongVisualMatch
        let time = timeScore(analysis: analysis, row: row, entity: entity, policy: policy, context: context)
        let batch = max(signals.batch, signals.related * 0.5)
        let classifier = policy.flatMap { classifierMatch(analysis, policy: $0)?.confidence } ?? 0
        let reason: Reason? = {
            if barcode { return .barcode }
            if signals.strongHashOwner { return .alreadyAttached }
            if signals.strongVisualMatch { return .looksLike }
            let families: [(Double, Reason)] = [
                (identity, signals.possibleHashOwner && visual <= 0.6 ? .alreadyAttached : .looksLike),
                (text, .labelText),
                (time.score, time.reason ?? .sameDay),
                (signals.batch, .sameBatch),
                (signals.related * 0.5, .related),
            ]
            guard let best = families.filter({ $0.0 >= 0.2 }).max(by: { $0.0 < $1.0 }) else {
                return classifier >= classifierMinimumConfidence ? .typeOnly : nil
            }
            return best.1
        }()
        return Score(
            text: text, classifier: classifier, date: time.score, identity: identity, batch: batch,
            isIdentityTier: isIdentityTier, dayDistance: time.days, reason: reason)
    }

    /// The batch score for one row from its per-photo scores: the strongest photo's own score
    /// (identity tier first), never a cross-photo combination, plus how many photos support it.
    public static func aggregate(_ scores: [Score]) -> Score {
        guard
            let best = scores.min(by: { lhs, rhs in
                if let ranked = PhotoSuggestionRankKey.evidencePrecedes(lhs, rhs) { return ranked }
                if lhs.reason != rhs.reason {
                    return (lhs.reason?.rawValue ?? "") < (rhs.reason?.rawValue ?? "")
                }
                return [lhs.identity, lhs.text, lhs.date, lhs.batch, lhs.classifier]
                    .lexicographicallyPrecedes(
                        [rhs.identity, rhs.text, rhs.date, rhs.batch, rhs.classifier], by: >)
            })
        else { return .zero }
        let support = scores.filter { $0.combined >= 0.5 || $0.isIdentityTier }.count
        return Score(
            text: best.text, classifier: best.classifier, date: best.date, identity: best.identity,
            batch: best.batch, isIdentityTier: best.isIdentityTier, dayDistance: best.dayDistance,
            reason: best.reason, supportingPhotos: max(1, support))
    }

    /// `true` when `lhs` outranks `rhs` on evidence alone (tier, then combined); `nil` on a tie.
    static func ranks(_ lhs: Score, above rhs: Score) -> Bool? {
        if lhs.isIdentityTier != rhs.isIdentityTier { return lhs.isIdentityTier }
        if lhs.combined != rhs.combined { return lhs.combined > rhs.combined }
        return nil
    }

    private static func entity(for policy: PhotoRoutingPolicy?) -> EntityKey? {
        guard let policy else { return nil }
        return PhotoImportCatalog.routingPolicies
            .filter { $0.value == policy }
            .map(\.key)
            .sorted { $0.rawValue < $1.rawValue }
            .first
    }

    // MARK: Identity

    /// An exact barcode payload equal to one of the row's GTINs, compared as digits with leading
    /// zeros dropped (UPC-A, EAN-13 and GTIN-14 spell one item).
    static func barcodeMatches(_ analysis: PhotoLocalAnalysis, row: EntityRow) -> Bool {
        let detected = Set(analysis.barcodes.compactMap(normalizedGTIN))
        guard !detected.isEmpty else { return false }
        return barcodeIdentifiers(row).compactMap(normalizedGTIN).contains { detected.contains($0) }
    }

    /// The row's barcode payloads as the Product schema stores them: the `primaryGtin` field
    /// (`fields.primaryGtin` envelope) and every `gtin14` entry in `externalIds`.
    static func barcodeIdentifiers(_ row: EntityRow) -> [String] {
        var identifiers = [row.raw.recordValue(barcodeField)?.stringValue].compactMap(\.self)
        identifiers +=
            row.raw.recordValue("externalIds")?.arrayValue?.compactMap { external in
                guard external["kind"]?.stringValue == barcodeExternalIDKind else { return nil }
                return external["externalId"]?.stringValue
            } ?? []
        return identifiers
    }

    static func normalizedGTIN(_ value: String) -> String? {
        let digits = value.filter(\.isASCII).filter(\.isNumber)
        guard digits.count >= 8, digits.count == value.filter({ !$0.isWhitespace && $0 != "-" }).count
        else { return nil }
        let trimmed = digits.drop { $0 == "0" }
        return trimmed.isEmpty ? nil : String(trimmed)
    }

    // MARK: Text

    /// Token coverage of the record's primary text (title, aliases, identifiers) by the photo's
    /// recognized text, weighted by inverse document frequency across the candidate pool. A match
    /// needs at least two tokens or 60 % weighted coverage; notes and AI descriptions contribute
    /// at most `secondaryTextWeight`.
    static func textScore(
        analysis: PhotoLocalAnalysis, row: EntityRow, policy: PhotoRoutingPolicy?, corpus: PhotoTextCorpus?
    ) -> Double {
        guard !analysis.recognizedText.isEmpty else { return 0 }
        var ocrConfidence: [String: Double] = [:]
        for text in analysis.recognizedText {
            for token in PhotoTextTokens.tokens(text.text) {
                ocrConfidence[token] = max(ocrConfidence[token] ?? 0, text.confidence)
            }
        }

        // Identifier fields (model numbers, order ids, shortcodes) match as whole values.
        let identifiers =
            identifierFields.compactMap { row.raw.recordValue($0)?.stringValue } + [row.id]
        var identifierScore = 0.0
        for identifier in identifiers {
            guard let pattern = PhotoTextTokens.identifierPattern(identifier) else { continue }
            for text in analysis.recognizedText
            where PhotoTextTokens.folded(text.text).range(
                of: pattern, options: .regularExpression
            ) != nil {
                identifierScore = max(identifierScore, textWeight * text.confidence)
            }
        }

        let primary = coverage(
            of: primaryText(row, policy: policy), ocr: ocrConfidence, corpus: corpus,
            allowSingleToken: true)
        let primaryScore = primary.map { textWeight * $0.confidence * (0.55 + 0.45 * $0.coverage) } ?? 0
        let secondary = coverage(
            of: secondaryText(row, policy: policy), ocr: ocrConfidence, corpus: corpus,
            allowSingleToken: false)
        let secondaryScore = secondary.map { secondaryTextWeight * $0.confidence * $0.coverage } ?? 0
        return max(identifierScore, primaryScore, secondaryScore)
    }

    private static func coverage(
        of texts: [String], ocr: [String: Double], corpus: PhotoTextCorpus?, allowSingleToken: Bool
    ) -> (coverage: Double, confidence: Double)? {
        let tokens = Set(texts.flatMap(PhotoTextTokens.tokens))
        let matched = tokens.filter { ocr[$0] != nil }
        guard !matched.isEmpty else { return nil }
        let weight = { (token: String) in corpus?.idf(token) ?? 1 }
        let total = tokens.reduce(0) { $0 + weight($1) }
        let covered = matched.reduce(0) { $0 + weight($1) }
        let coverage = total > 0 ? covered / total : 0
        if matched.count < 2 {
            guard allowSingleToken, coverage >= 0.6,
                let token = matched.first,
                token.count >= minimumSingleTokenLength || token.allSatisfy(\.isNumber)
            else { return nil }
        }
        let confidence = matched.reduce(0) { $0 + (ocr[$1] ?? 0) } / Double(matched.count)
        return (coverage, confidence)
    }

    // MARK: Time

    private struct TimeScore {
        var score: Double
        var days: Int?
        var reason: Reason?
    }

    /// Continuous capture-date proximity for the row's kind: Meals by day and meal slot, Garden
    /// Entries and Expenses decaying over three days, Purchases up to a week before capture,
    /// Products bought within a month, interval records by touch or active span.
    private static func timeScore(
        analysis: PhotoLocalAnalysis, row: EntityRow, entity: EntityKey?, policy: PhotoRoutingPolicy?,
        context: Context
    ) -> TimeScore {
        guard let capturedAt = analysis.capturedAt else { return TimeScore(score: 0) }
        let calendar = context.calendar
        let captureDay = PhotoCalendarDay(capturedAt, calendar: calendar)
        func days(_ field: String) -> Int? {
            guard let raw = row.raw.pathText(field), let day = PhotoCalendarDay(raw, calendar: calendar)
            else { return nil }
            return day.days(until: captureDay, calendar: calendar)
        }
        func decay(_ delta: Int, over window: Int) -> Double {
            max(0, 1 - Double(abs(delta)) / Double(window))
        }

        switch entity {
        case .meal?:
            let delta = days("date")
            guard delta == 0 else {
                return TimeScore(score: 0, days: delta)
            }
            let slot = PhotoMealSlot(hour: calendar.component(.hour, from: capturedAt))
            let recorded = row.raw.recordValue("mealType")?.stringValue.flatMap(PhotoMealSlot.init(mealType:))
            let factor: Double =
                switch recorded {
                case nil: 0.9
                case slot?: 1
                default: 0.62
                }
            return TimeScore(
                score: temporalWeight * factor, days: 0,
                reason: recorded == slot ? .matchingMealSlot : .sameDayMeal)
        case .gardenEntry?, .expense?:
            let field = entity == .gardenEntry ? "observedOn" : "date"
            guard let delta = days(field) else { return TimeScore(score: 0) }
            return TimeScore(
                score: temporalWeight * decay(delta, over: 3), days: abs(delta),
                reason: delta == 0 ? .sameDay : .nearCaptureDate)
        case .purchase?:
            guard let delta = days("date") else { return TimeScore(score: 0) }
            // A purchase precedes the photo of its receipt or goods by up to a week.
            guard (0...7).contains(delta) else { return TimeScore(score: 0, days: abs(delta)) }
            return TimeScore(
                score: temporalWeight * (1 - Double(delta) / 8), days: delta,
                reason: delta == 0 ? .sameDay : .boughtRecently)
        case .product?:
            guard let delta = days("purchaseDate"), (0...30).contains(delta) else {
                return TimeScore(score: 0)
            }
            return TimeScore(score: 0.5 * (1 - Double(delta) / 31), days: delta, reason: .boughtRecently)
        default:
            break
        }

        guard let policy else { return TimeScore(score: 0) }
        if policy.captureDayFilter == nil {
            let deltas = policy.temporalFields.compactMap(days)
            guard let delta = deltas.min(by: { abs($0) < abs($1) }) else { return TimeScore(score: 0) }
            return TimeScore(
                score: temporalWeight * decay(delta, over: 3), days: abs(delta),
                reason: delta == 0 ? .sameDay : .nearCaptureDate)
        }
        // Interval records (Planting, Project, Task): a same-day observation, a same-day edit, or
        // an active span containing the capture day.
        if days("observedOn") == 0 || days("lastObservedOn") == 0
            || policy.temporalFields.contains(where: { days($0) == 0 })
        {
            return TimeScore(score: temporalWeight, days: 0, reason: .sameDay)
        }
        if days("updatedAt") == 0 {
            let today = PhotoCalendarDay(context.now, calendar: calendar)
            let weight = today == captureDay ? editedTodayWeight : temporalWeight
            return TimeScore(score: weight, days: 0, reason: .sameDay)
        }
        if isActiveSpanContaining(captureDay, row: row, policy: policy, calendar: calendar) {
            return TimeScore(score: activeSpanWeight, days: 0, reason: .nearCaptureDate)
        }
        return TimeScore(score: 0)
    }

    /// Whether `day` falls within an interval record's declared span (`temporalFields` start/end
    /// dates). Open-ended active records (start ≤ day, no end) count as active.
    private static func isActiveSpanContaining(
        _ day: PhotoCalendarDay, row: EntityRow, policy: PhotoRoutingPolicy, calendar: Calendar
    ) -> Bool {
        let dates = policy.temporalFields.compactMap { field -> (field: String, day: PhotoCalendarDay)? in
            guard let text = row.raw.pathText(field), let parsed = PhotoCalendarDay(text, calendar: calendar)
            else { return nil }
            return (field, parsed)
        }
        guard !dates.isEmpty else { return false }
        let earliestStart = dates.filter { !$0.field.hasSuffix(".end") }.map(\.day).min()
        let latestEnd = dates.filter { $0.field.hasSuffix(".end") }.map(\.day).max()
        if let earliestStart, day < earliestStart { return false }
        if let latestEnd, day > latestEnd { return false }
        return true
    }
}

// MARK: - Ranking

/// The deterministic order of one ranked suggestion: identity tier, combined score, signal family
/// count, time closeness, recent photo attachment, server tier, `updatedAt`, then shortcode.
/// Never alphabetical by title, never insertion order.
public struct PhotoSuggestionRankKey: Sendable, Hashable {
    public let score: PhotoEvidenceScorer.Score
    public let recentAttachmentAt: Date?
    public let serverTier: Double?
    public let updatedAt: Date?
    public let shortcode: String

    public init(
        score: PhotoEvidenceScorer.Score, recentAttachmentAt: Date? = nil, serverTier: Double? = nil,
        updatedAt: Date? = nil, shortcode: String
    ) {
        self.score = score
        self.recentAttachmentAt = recentAttachmentAt
        self.serverTier = serverTier
        self.updatedAt = updatedAt
        self.shortcode = shortcode
    }

    public static func precedes(_ lhs: Self, _ rhs: Self) -> Bool {
        if let ranked = evidencePrecedes(lhs.score, rhs.score) { return ranked }
        if let ordered = descending(lhs.recentAttachmentAt, rhs.recentAttachmentAt) { return ordered }
        if let ordered = descending(lhs.serverTier, rhs.serverTier) { return ordered }
        if let ordered = descending(lhs.updatedAt, rhs.updatedAt) { return ordered }
        return lhs.shortcode < rhs.shortcode
    }

    static func evidencePrecedes(_ lhs: PhotoEvidenceScorer.Score, _ rhs: PhotoEvidenceScorer.Score) -> Bool?
    {
        if let ranked = PhotoEvidenceScorer.ranks(lhs, above: rhs) { return ranked }
        if lhs.familyCount != rhs.familyCount {
            return lhs.familyCount > rhs.familyCount
        }
        if let ordered = descending(
            lhs.dayDistance.map { -$0 }, rhs.dayDistance.map { -$0 })
        {
            return ordered
        }
        // A slot narrows the match within the day. Break date ties without increasing
        // confidence or widening the margin used to automatically route a photo.
        let lhsSlot = lhs.reason == .matchingMealSlot
        let rhsSlot = rhs.reason == .matchingMealSlot
        if lhsSlot != rhsSlot { return lhsSlot }
        return nil
    }

    /// Present beats absent; larger beats smaller; `nil` on a tie.
    private static func descending<T: Comparable>(_ lhs: T?, _ rhs: T?) -> Bool? {
        switch (lhs, rhs) {
        case (nil, nil): nil
        case (_?, nil): true
        case (nil, _?): false
        case (let lhs?, let rhs?): lhs == rhs ? nil : lhs > rhs
        }
    }
}

// MARK: - Text

/// Normalized word tokens for OCR and record text: case- and diacritic-folded, split on
/// non-alphanumerics, stopwords and stray single letters dropped.
public enum PhotoTextTokens {
    static let stopwords: Set<String> = [
        "a", "an", "and", "at", "by", "de", "for", "from", "in", "is", "it", "la", "of", "on", "or",
        "the", "to", "with",
    ]

    fileprivate static func folded(_ text: String) -> String {
        text.folding(
            options: [.caseInsensitive, .diacriticInsensitive], locale: Locale(identifier: "en_US_POSIX"))
    }

    public static func tokens(_ text: String) -> [String] {
        folded(text).split { !$0.isLetter && !$0.isNumber }
            .map(String.init)
            .filter { token in
                !stopwords.contains(token) && (token.count >= 2 || token.allSatisfy(\.isNumber))
            }
    }

    /// Lowercased alphanumerics only, for whole-identifier comparison (`PRD-0001` → `prd0001`).
    public static func compact(_ text: String) -> String {
        String(folded(text).filter { $0.isLetter || $0.isNumber })
    }

    fileprivate static func identifierPattern(_ identifier: String) -> String? {
        let needle = compact(identifier)
        guard needle.count >= 5 else { return nil }
        var parts: [String] = []
        for token in folded(identifier).split(whereSeparator: { !$0.isLetter && !$0.isNumber }) {
            var previousWasNumber: Bool?
            for character in token {
                if character.isNumber != previousWasNumber { parts.append("") }
                parts[parts.count - 1].append(character)
                previousWasNumber = character.isNumber
            }
        }
        let joined = parts.map(NSRegularExpression.escapedPattern(for:)).joined(separator: #"[\s_\-]*"#)
        return #"(?<![\p{L}\p{N}])"# + joined + #"(?![\p{L}\p{N}])"#
    }

}

/// Document frequencies over one candidate pool, so a token shared by every candidate ("organic",
/// a store name) weighs less than one that singles a record out.
public struct PhotoTextCorpus: Sendable, Hashable {
    public let documentCount: Int
    public let documentFrequency: [String: Int]

    public init(documents: [[String]]) {
        documentCount = documents.count
        var frequency: [String: Int] = [:]
        for document in documents {
            for token in Set(document.flatMap(PhotoTextTokens.tokens)) { frequency[token, default: 0] += 1 }
        }
        documentFrequency = frequency
    }

    /// The pool built from each row's primary text under its own policy.
    public init(rows: [(row: EntityRow, policy: PhotoRoutingPolicy?)]) {
        self.init(documents: rows.map { PhotoEvidenceScorer.primaryText($0.row, policy: $0.policy) })
    }

    public func idf(_ token: String) -> Double {
        log(1 + Double(documentCount + 1) / Double(1 + (documentFrequency[token] ?? 0)))
    }
}

// MARK: - Calendar days

/// One local calendar day. A plain `yyyy-MM-dd` value is taken as written; a full ISO-8601
/// timestamp converts into the supplied calendar's time zone first, so a 9 p.m. Pacific capture
/// stored as the next UTC day still lands on the member's day.
public struct PhotoCalendarDay: Sendable, Hashable, Comparable {
    public let year: Int
    public let month: Int
    public let day: Int

    public init(_ date: Date, calendar: Calendar) {
        let parts = calendar.dateComponents([.year, .month, .day], from: date)
        year = parts.year ?? 0
        month = parts.month ?? 0
        day = parts.day ?? 0
    }

    public init?(_ text: String, calendar: Calendar) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.count == 10, let parsed = Self.plain(trimmed) {
            self = parsed
            return
        }
        guard
            trimmed.range(
                of:
                    #"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:?[0-9]{2})$"#,
                options: .regularExpression
            ) != nil, Self.plain(String(trimmed.prefix(10))) != nil
        else { return nil }
        for options in [
            ISO8601DateFormatter.Options([.withInternetDateTime, .withFractionalSeconds]),
            [.withInternetDateTime],
        ] {
            let formatter = ISO8601DateFormatter()
            formatter.formatOptions = options
            if let date = formatter.date(from: trimmed) {
                self.init(date, calendar: calendar)
                return
            }
        }
        return nil
    }

    private init(year: Int, month: Int, day: Int) {
        self.year = year
        self.month = month
        self.day = day
    }

    private static func plain(_ text: String) -> Self? {
        let parts = text.split(separator: "-")
        guard parts.map(\.count) == [4, 2, 2], let year = Int(parts[0]),
            let month = Int(parts[1]), let day = Int(parts[2]), year > 0
        else { return nil }
        var gregorian = Calendar(identifier: .gregorian)
        gregorian.timeZone = TimeZone(secondsFromGMT: 0)!
        let components = DateComponents(year: year, month: month, day: day)
        guard components.isValidDate(in: gregorian) else { return nil }
        return Self(year: year, month: month, day: day)
    }

    public var rawValue: String { String(format: "%04d-%02d-%02d", year, month, day) }

    /// Signed whole days from `self` to `other` (positive when `other` is later).
    public func days(until other: Self, calendar: Calendar) -> Int {
        var utc = Calendar(identifier: .gregorian)
        utc.timeZone = TimeZone(identifier: "UTC") ?? calendar.timeZone
        guard let start = utc.date(from: DateComponents(year: year, month: month, day: day)),
            let end = utc.date(from: DateComponents(year: other.year, month: other.month, day: other.day))
        else { return 0 }
        return utc.dateComponents([.day], from: start, to: end).day ?? 0
    }

    public static func < (lhs: Self, rhs: Self) -> Bool {
        (lhs.year, lhs.month, lhs.day) < (rhs.year, rhs.month, rhs.day)
    }
}

/// The meal a capture hour most likely belongs to.
public enum PhotoMealSlot: String, Sendable, Hashable {
    case breakfast
    case lunch
    case dinner
    case snack

    public init(hour: Int) {
        switch hour {
        case 5..<11: self = .breakfast
        case 11..<15: self = .lunch
        case 17..<22: self = .dinner
        default: self = .snack
        }
    }

    public init?(mealType: String) {
        switch mealType.lowercased() {
        case "breakfast": self = .breakfast
        case "brunch", "lunch": self = .lunch
        case "dinner", "supper": self = .dinner
        case "snack", "dessert": self = .snack
        default: return nil
        }
    }
}
