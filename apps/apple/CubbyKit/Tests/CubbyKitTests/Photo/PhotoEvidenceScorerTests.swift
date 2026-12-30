import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitPhoto

/// Synthetic rows and analyses only: the scorer is pure, so every case pins one rule.
@Suite("Photo evidence scoring")
struct PhotoEvidenceScorerTests {
    private static let pacific: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "America/Los_Angeles")!
        return calendar
    }()

    private static func date(_ text: String) -> Date {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.date(from: text)!
    }

    private static func analysis(
        text: [String] = [], confidence: Double = 0.9, barcodes: [String] = [], capturedAt: Date? = nil,
        classifications: [PhotoClassification] = []
    ) -> PhotoLocalAnalysis {
        PhotoLocalAnalysis(
            id: "photo", analyzedAt: Date(timeIntervalSince1970: 0), sha256: "sha",
            capturedAt: capturedAt, contentType: "image/jpeg", width: 32, height: 24,
            classifications: classifications,
            recognizedText: text.map { PhotoRecognizedText(text: $0, confidence: confidence) },
            barcodes: barcodes,
            featurePrint: PhotoFeaturePrint(revision: "1", data: Data()),
            provenance: PhotoAnalysisProvenance(source: .files, filename: "photo.jpg"))
    }

    private static func row(_ id: String, title: String, _ fields: [String: JSONValue] = [:]) -> EntityRow {
        var raw = fields
        raw["name"] = raw["name"] ?? .string(title)
        return EntityRow(id: id, title: title, subtitle: nil, imageURL: nil, raw: .object(raw))
    }

    private static func score(
        _ analysis: PhotoLocalAnalysis, _ row: EntityRow, entity: EntityKey = .product,
        signals: PhotoEvidenceScorer.Signals = .none, corpus: PhotoTextCorpus? = nil,
        now: Date = date("2026-06-01T12:00:00Z")
    ) -> PhotoEvidenceScorer.Score {
        PhotoEvidenceScorer.score(
            analysis: analysis, row: row, entity: entity, policy: PhotoImportCatalog.routingPolicies[entity],
            signals: signals, context: .init(calendar: pacific, now: now, corpus: corpus))
    }

    // MARK: Text

    @Test func aSubstringIsNotATextMatch() {
        // Use a >= 4-char substring against a single-token title so substring matching would pass
        // every other coverage gate if admitted, plus an exact-token positive control.
        let grahams = Self.row("PRD-0001", title: "Grahams")
        #expect(Self.score(Self.analysis(text: ["Graham"]), grahams).text == 0)
        #expect(Self.score(Self.analysis(text: ["Grahams"]), grahams).text > 0.8)
    }

    @Test func twoMatchingTokensOrMostOfTheTitleQualify() {
        let row = Self.row("PRD-0001", title: "Sparkling Mineral Water Lime")
        let two = Self.score(Self.analysis(text: ["mineral water"]), row)
        let one = Self.score(Self.analysis(text: ["lime"]), row)
        #expect(two.text > 0.5)
        #expect(one.text == 0)
        #expect(two.reason == .labelText)

        let short = Self.row("PRD-0002", title: "Oat Milk")
        #expect(Self.score(Self.analysis(text: ["milk"]), short).text == 0)  // 1 of 2 tokens
        #expect(Self.score(Self.analysis(text: ["OAT MILK"]), short).text > 0.8)
    }

    @Test func notesNeverCarryAMatchAlone() {
        let row = Self.row(
            "LOC-0001", title: "Garage",
            ["notes": .string("Holds the camping stove and folding chairs")])
        let score = Self.score(
            Self.analysis(text: ["camping stove folding chairs"], confidence: 1), row, entity: .location)
        #expect(score.text > 0)
        #expect(score.text <= PhotoEvidenceScorer.secondaryTextWeight)
    }

    @Test func inverseDocumentFrequencyFavorsTheDistinctiveToken() {
        let rows = [
            Self.row("PRD-0001", title: "Organic Almond Butter"),
            Self.row("PRD-0002", title: "Organic Peanut Butter"),
            Self.row("PRD-0003", title: "Organic Cashew Butter"),
        ]
        let corpus = PhotoTextCorpus(
            rows: rows.map { ($0, PhotoImportCatalog.routingPolicies[.product]) })
        let photo = Self.analysis(text: ["almond butter"])
        let scores = rows.map { Self.score(photo, $0, corpus: corpus) }
        let uniform = Self.score(photo, rows[0], corpus: nil)
        #expect(scores[0].text > uniform.text)
        #expect(scores[0].text > scores[1].text)
        #expect(scores[1].text == scores[2].text)
    }

    @Test func aShortcodeOrModelNumberMatchesAsAWholeIdentifier() {
        let row = Self.row("PRD-0042", title: "Drill", ["model": .string("DCD771C2")])
        #expect(Self.score(Self.analysis(text: ["Model: DCD771C2"]), row).text > 0.8)
        #expect(Self.score(Self.analysis(text: ["PRD-0042"]), row).text > 0.8)
        let compactModel = Self.row("PRD-0043", title: "Drill", ["model": .string("ABC12")])
        #expect(Self.score(Self.analysis(text: ["Model ABC-12"]), compactModel).text > 0.8)
        #expect(Self.score(Self.analysis(text: ["XABC123", "ABC 123"]), compactModel).text == 0)
    }

    @Test func theServerLexicalScoreSharesTheTextFamily() {
        let row = Self.row("PRD-0001", title: "Sparkling Mineral Water")
        let server = PhotoEvidenceScorer.ServerTextHit(matchKind: .text, scores: nil)
        let both = Self.score(
            Self.analysis(text: ["sparkling mineral water"]), row, signals: .init(server: server))
        let local = Self.score(Self.analysis(text: ["sparkling mineral water"]), row)
        // Correlated evidence takes the max instead of compounding.
        #expect(both.text == local.text)
        #expect(both.combined == local.combined)
        // Server lexical evidence still scores on its own and beats non-qualifying local OCR.
        let serverOnly = Self.score(Self.analysis(text: []), row, signals: .init(server: server))
        #expect(serverOnly.text > 0)
        let weakLocalOnly = Self.score(Self.analysis(text: ["water"]), row)
        let weakLocalWithServer = Self.score(
            Self.analysis(text: ["water"]), row, signals: .init(server: server))
        #expect(weakLocalOnly.text == 0)
        #expect(weakLocalWithServer.text == serverOnly.text)
        #expect(weakLocalWithServer.text > weakLocalOnly.text)
    }

    // MARK: Identity

    @Test func aBarcodeMatchesTheGTINAcrossLeadingZeros() {
        let row = Self.row("PRD-0001", title: "Soup", ["primaryGtin": .string("00012345678905")])
        let score = Self.score(Self.analysis(barcodes: ["012345678905"]), row)
        #expect(score.isIdentityTier)
        #expect(score.reason == .barcode)
        #expect(score.reason?.label == "Barcode match")
        #expect(!Self.score(Self.analysis(barcodes: ["999"]), row).isIdentityTier)
    }

    /// A Product row shaped like the generated `ProductOut`: `primaryGtin` is a field envelope under
    /// `fields`, and GTINs also live in `externalIds` beside non-barcode kinds. Synthetic values.
    private static func productRow(primaryGtin: String?, externalIds: [(kind: String, id: String)])
        -> EntityRow
    {
        let envelope: JSONValue =
            primaryGtin.map { gtin in
                [
                    "result": [
                        "kind": "live",
                        "decision": ["outcome": ["kind": "value", "value": .string(gtin)]],
                    ]
                ]
            } ?? ["result": ["kind": "missing"]]
        return row(
            "PRD-0002", title: "Synthetic Crackers",
            [
                "externalIds": .array(
                    externalIds.map {
                        [
                            "id": "EXT-1", "source": "synthetic", "kind": .string($0.kind),
                            "externalId": .string($0.id), "url": .null, "isPrimary": false,
                        ]
                    }),
                "fields": ["primaryGtin": envelope, "brandName": ["result": ["kind": "missing"]]],
            ])
    }

    @Test func aBarcodeMatchesTheProductSchemaPrimaryGtinAndGtinExternalIDs() {
        let scanned = Self.analysis(barcodes: ["012345678905"])
        // `fields.primaryGtin` envelope.
        let primary = Self.score(scanned, Self.productRow(primaryGtin: "00012345678905", externalIds: []))
        #expect(primary.isIdentityTier)
        #expect(primary.reason == .barcode)
        // A `gtin14` external id, with no primary GTIN set.
        let external = Self.score(
            scanned,
            Self.productRow(
                primaryGtin: nil, externalIds: [("asin", "B0SYNTH001"), ("gtin14", "00012345678905")]))
        #expect(external.isIdentityTier)
        #expect(external.reason == .barcode)
        // A numeric non-barcode id (a retailer item number) never counts as a barcode match.
        let retailer = Self.score(
            scanned, Self.productRow(primaryGtin: nil, externalIds: [("item_number", "012345678905")]))
        #expect(!retailer.isIdentityTier)
    }

    @Test func theIdentityTierOutranksStrongTextAndDate() {
        let identity = PhotoSuggestionRankKey(
            score: .init(text: 0, classifier: 0, date: 0, identity: 1), shortcode: "PRD-0002")
        let textAndDate = PhotoSuggestionRankKey(
            score: .init(text: 0.95, classifier: 1, date: 0.9, identity: 0.7, isIdentityTier: false),
            shortcode: "PRD-0001")
        #expect(textAndDate.score.combined > 0.99)
        #expect(PhotoSuggestionRankKey.precedes(identity, textAndDate))
        #expect(!PhotoSuggestionRankKey.precedes(textAndDate, identity))
    }

    // MARK: Time

    @Test func expensesDecayOverThreeDays() {
        let capture = Self.date("2026-05-20T18:00:00Z")
        let photo = Self.analysis(capturedAt: capture)
        let sameDay = Self.score(
            photo, Self.row("EXP-0001", title: "Lumber", ["date": .string("2026-05-20")]), entity: .expense)
        let nextDay = Self.score(
            photo, Self.row("EXP-0002", title: "Lumber", ["date": .string("2026-05-19")]), entity: .expense)
        let farAway = Self.score(
            photo, Self.row("EXP-0003", title: "Lumber", ["date": .string("2026-05-16")]), entity: .expense)
        #expect(sameDay.date > nextDay.date)
        #expect(nextDay.date > 0)
        #expect(farAway.date == 0)
        #expect(sameDay.dayDistance == 0)
        #expect(nextDay.dayDistance == 1)
    }

    @Test func purchasesCountOnlyTheWeekBeforeTheCapture() {
        let photo = Self.analysis(capturedAt: Self.date("2026-05-20T18:00:00Z"))
        let before = Self.score(
            photo, Self.row("PUR-0001", title: "Order", ["date": .string("2026-05-15")]), entity: .purchase)
        let boundary = Self.score(
            photo, Self.row("PUR-0002", title: "Order", ["date": .string("2026-05-13")]), entity: .purchase)
        let tooOld = Self.score(
            photo, Self.row("PUR-0003", title: "Order", ["date": .string("2026-05-11")]), entity: .purchase)
        let after = Self.score(
            photo, Self.row("PUR-0004", title: "Order", ["date": .string("2026-05-22")]), entity: .purchase)
        #expect(before.date > 0)
        #expect(before.reason == .boughtRecently)
        #expect(boundary.date > 0)
        #expect(boundary.dayDistance == 7)
        #expect(boundary.date < before.date)
        #expect(tooOld.date == 0)
        #expect(after.date == 0)
    }

    @Test func mealsPreferTheMatchingMealSlot() {
        // 19:30 Pacific: dinner.
        let photo = Self.analysis(capturedAt: Self.date("2026-05-21T02:30:00Z"))
        let dinner = Self.score(
            photo,
            Self.row(
                "MEA-0001", title: "Tacos", ["date": .string("2026-05-20"), "mealType": .string("dinner")]),
            entity: .meal)
        let breakfast = Self.score(
            photo,
            Self.row(
                "MEA-0002", title: "Toast", ["date": .string("2026-05-20"), "mealType": .string("breakfast")]),
            entity: .meal)
        #expect(dinner.date > breakfast.date)
        #expect(dinner.reason?.label == "Matching meal time")
    }

    @Test func matchingMealSlotBeatsDateOnlyRowsEvenWhenTheyWereEditedLater() {
        let photo = Self.analysis(capturedAt: Self.date("2026-05-20T19:55:00Z"))
        let meal = Self.row(
            "MEL-0001", title: "Soup",
            [
                "date": "2026-05-20",
                "fields": [
                    "mealType": [
                        "result": [
                            "kind": "live",
                            "decision": ["outcome": ["kind": "value", "value": "lunch"]],
                        ]
                    ]
                ],
            ])
        let lunch = Self.score(photo, meal, entity: .meal)
        let expense = Self.score(
            photo, Self.row("EXP-0001", title: "Subscription", ["date": "2026-05-20"]), entity: .expense)
        #expect(lunch.date == expense.date)
        #expect(lunch.reason == .matchingMealSlot)
        let competitors = (1...5).map { index in
            PhotoSuggestionRankKey(
                score: expense, updatedAt: photo.capturedAt, shortcode: "EXP-000\(index)")
        }
        let candidates = competitors + [PhotoSuggestionRankKey(score: lunch, shortcode: meal.id)]
        let ranked = candidates.sorted(by: PhotoSuggestionRankKey.precedes)
        #expect(ranked.first?.shortcode == meal.id)
    }

    @Test func anEveningPacificCaptureMatchesAUTCTimestampOnTheSameLocalDay() {
        // 21:00 Pacific on May 20 is May 21 in UTC; a record stamped then is still "same day".
        let photo = Self.analysis(capturedAt: Self.date("2026-05-21T04:00:00Z"))
        let row = Self.row("GDE-0001", title: "Tomatoes", ["observedOn": .string("2026-05-21T03:30:00.000Z")])
        let score = Self.score(photo, row, entity: .gardenEntry)
        #expect(score.dayDistance == 0)
        #expect(
            PhotoCalendarDay("2026-05-21T03:30:00.000Z", calendar: Self.pacific)?.rawValue == "2026-05-20")
        #expect(PhotoCalendarDay("2026-05-21", calendar: Self.pacific)?.rawValue == "2026-05-21")
    }

    @Test func impossibleDatesAndBrokenTimestampsDoNotBecomeEvidence() {
        #expect(PhotoCalendarDay("2026-02-31", calendar: Self.pacific) == nil)
        #expect(PhotoCalendarDay("2026-02-31T12:00:00Z", calendar: Self.pacific) == nil)
        #expect(PhotoCalendarDay("2026-03-01Tinvalid", calendar: Self.pacific) == nil)
        #expect(PhotoCalendarDay("2028-02-29", calendar: Self.pacific)?.rawValue == "2028-02-29")
    }

    @Test func aRecordEditedTodayEarnsLessForAPhotoTakenToday() {
        let now = Self.date("2026-05-20T20:00:00Z")
        let photo = Self.analysis(capturedAt: Self.date("2026-05-20T19:00:00Z"))
        let row = Self.row("TSK-0001", title: "Fix fence", ["updatedAt": .string("2026-05-20T18:00:00.000Z")])
        let today = Self.score(photo, row, entity: .task, now: now)
        let later = Self.score(photo, row, entity: .task, now: Self.date("2026-05-25T20:00:00Z"))
        #expect(today.date < later.date)
        #expect(today.date == PhotoEvidenceScorer.editedTodayWeight)
    }

    // MARK: Combination

    @Test func familiesCombineWithNoisyOrWithinOnePhoto() {
        #expect(abs(PhotoEvidenceScorer.noisyOR([0.5, 0.5]) - 0.75) < 1e-9)
        let score = PhotoEvidenceScorer.Score(text: 0.6, classifier: 0, date: 0.5, identity: 0)
        #expect(abs(score.combined - 0.8) < 1e-9)
        #expect(score.familyCount == 2)
    }

    @Test func aggregationNeverCombinesOnePhotosTextWithAnothersDate() {
        let textOnly = PhotoEvidenceScorer.Score(text: 0.6, classifier: 0, date: 0, identity: 0)
        let dateOnly = PhotoEvidenceScorer.Score(text: 0, classifier: 0, date: 0.5, identity: 0)
        let batch = PhotoEvidenceScorer.aggregate([textOnly, dateOnly])
        #expect(batch.combined == textOnly.combined)
        #expect(batch.supportingPhotos == 2)
    }

    // MARK: Ranking and type

    @Test func rankTiesBreakByEvidenceThenShortcodeNeverByTitle() {
        let score = PhotoEvidenceScorer.Score(text: 0.5, classifier: 0, date: 0, identity: 0)
        let nearer = PhotoEvidenceScorer.Score(text: 0.5, classifier: 0, date: 0, identity: 0, dayDistance: 1)
        let a = PhotoSuggestionRankKey(score: score, shortcode: "PRD-0002")
        let b = PhotoSuggestionRankKey(score: score, shortcode: "PRD-0001")
        let c = PhotoSuggestionRankKey(score: nearer, shortcode: "PRD-0009")
        let attached = PhotoSuggestionRankKey(
            score: score, recentAttachmentAt: Self.date("2026-05-01T00:00:00Z"), shortcode: "PRD-0003")
        let sorted = [a, b, attached, c].sorted(by: PhotoSuggestionRankKey.precedes).map(\.shortcode)
        #expect(sorted == ["PRD-0009", "PRD-0003", "PRD-0001", "PRD-0002"])
    }

    @Test func typeSuggestionUsesTheGridBarAndBreaksTiesByEntity() {
        let photo = Self.analysis(classifications: [
            PhotoClassification(identifier: "receipt", confidence: 0.4),
            PhotoClassification(identifier: "receipts_extra", confidence: 0.9),
        ])
        let suggestion = PhotoEvidenceScorer.suggestedType(for: photo)
        // "receipt" is a label of several document types; the tie resolves by entity key, and the
        // substring label above never counts.
        #expect(suggestion?.identifier == "receipt")
        #expect(suggestion?.entity == .expense)
        let below = Self.analysis(classifications: [
            PhotoClassification(identifier: "receipt", confidence: 0.2)
        ])
        #expect(PhotoEvidenceScorer.suggestedType(for: below) == nil)
    }

    @Test func analysisDecodesWithoutBarcodesFromAnOlderCache() throws {
        let encoded = try JSONEncoder().encode(Self.analysis(text: ["x"]))
        var object = try #require(try JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        object.removeValue(forKey: "barcodes")
        let legacy = try JSONSerialization.data(withJSONObject: object)
        let decoded = try JSONDecoder().decode(PhotoLocalAnalysis.self, from: legacy)
        #expect(decoded.barcodes == [])
        #expect(decoded.analysisVersion == PhotoLocalAnalysis.currentVersion)
    }
}
