import CubbyKit
import Foundation
import Testing

@testable import Cubby
@testable import CubbyAppCore
@testable import CubbyPhotoServices

@Suite("Photo record search")
struct PhotoRecordSearchTests {
    @Test func recognizedTextKeepsCombinedProductNameAndExactShortcode() {
        let analysis = PhotoLocalAnalysis(
            id: "photo", analyzedAt: .now, sha256: "hash", capturedAt: nil,
            contentType: "image/jpeg", width: 1, height: 1, classifications: [],
            recognizedText: [
                PhotoRecognizedText(text: "Hero Flour Tortillas", confidence: 0.9),
                PhotoRecognizedText(text: "PRD-2D6R", confidence: 0.8),
            ], featurePrint: PhotoFeaturePrint(revision: "test", data: Data()),
            provenance: PhotoAnalysisProvenance(source: .files, filename: "photo.jpg"))

        let queries = PhotoRecordSearch.queries(for: analysis)

        #expect(queries.contains("Hero Flour Tortillas PRD-2D6R"))
        #expect(queries.contains("Hero Flour Tortillas"))
        #expect(queries.contains("PRD-2D6R"))
    }

    @Test func recognizedTextDropsBlankAndTooShortTerms() {
        let analysis = PhotoLocalAnalysis(
            id: "photo", analyzedAt: .now, sha256: "hash", capturedAt: nil,
            contentType: "image/jpeg", width: 1, height: 1, classifications: [],
            recognizedText: [
                PhotoRecognizedText(text: "  ", confidence: 1),
                PhotoRecognizedText(text: "8", confidence: 1),
            ], featurePrint: PhotoFeaturePrint(revision: "test", data: Data()),
            provenance: PhotoAnalysisProvenance(source: .files, filename: "photo.jpg"))

        #expect(PhotoRecordSearch.queries(for: analysis).isEmpty)
    }

    @Test func barcodesAreSearchedFirstAndWithoutAnyRecognizedText() {
        func analysis(text: [String], barcodes: [String]) -> PhotoLocalAnalysis {
            PhotoLocalAnalysis(
                id: "photo", analyzedAt: .now, sha256: "hash", capturedAt: nil,
                contentType: "image/jpeg", width: 1, height: 1, classifications: [],
                recognizedText: text.map { PhotoRecognizedText(text: $0, confidence: 0.9) },
                barcodes: barcodes, featurePrint: PhotoFeaturePrint(revision: "test", data: Data()),
                provenance: PhotoAnalysisProvenance(source: .files, filename: "photo.jpg"))
        }

        #expect(
            PhotoRecordSearch.queries(for: analysis(text: [], barcodes: ["0012345678905"])) == [
                "0012345678905"
            ])
        let mixed = PhotoRecordSearch.queries(
            for: analysis(text: ["Sample Oat Bar"], barcodes: ["0012345678905", "12345"]))
        #expect(mixed.first == "0012345678905")
        #expect(!mixed.contains("12345"))
        #expect(mixed.contains("Sample Oat Bar"))
    }

    /// One photo's strong hit for a record must not stand in for another photo's weaker hit on
    /// the same record: each photo is credited only with what its own queries found.
    @Test @MainActor func serverHitsAreAttributedOnlyToThePhotosWhoseQueryFoundThem() throws {
        func hit(_ matchKind: String) throws -> SearchHit {
            let json = """
                {"id": "PRD-0001", "entityKind": "product", "title": "Sample Oat Bar",
                 "subtitle": null, "facts": [], "typeHint": null, "imageUrl": null,
                 "matchKind": "\(matchKind)", "matchField": "title",
                 "matchReason": "synthetic", "matchTerms": ["sample"]}
                """
            return try JSONDecoder().decode(SearchHit.self, from: Data(json.utf8))
        }
        let strong = try hit("exact")
        let weak = try hit("fuzzy")
        let row = EntityRow(
            id: "PRD-0001", title: "Sample Oat Bar", subtitle: nil, imageURL: nil, raw: ["id": "PRD-0001"])
        let match = PhotoRecordSearch.Match(
            key: .product, row: row, hit: strong, queries: ["Sample Oat Bar", "oat"],
            hitsByQuery: ["sample oat bar": strong, "oat": weak])
        func evidence(_ id: String) -> PhotoSuggestionEngine.PhotoEvidence {
            PhotoSuggestionEngine.PhotoEvidence(
                analysis: PhotoLocalAnalysis(
                    id: id, analyzedAt: .now, sha256: "sha-\(id)", capturedAt: nil,
                    contentType: "image/jpeg", width: 1, height: 1, classifications: [],
                    recognizedText: [], featurePrint: PhotoFeaturePrint(revision: "test", data: Data()),
                    provenance: PhotoAnalysisProvenance(source: .files, filename: "\(id).jpg")))
        }
        var photos = ["label": evidence("label"), "crumb": evidence("crumb"), "blank": evidence("blank")]

        PhotoImportManifest.attributeServerHits(
            match, candidateID: "product-self:PRD-0001",
            queryPhotos: [
                PhotoRecordSearch.normalizedQuery("  Sample Oat BAR "): ["label"],
                PhotoRecordSearch.normalizedQuery("Oat"): ["crumb"],
            ],
            to: &photos)

        let strongText = PhotoEvidenceScorer.ServerTextHit(matchKind: strong.matchKind, scores: strong.scores)
        let weakText = PhotoEvidenceScorer.ServerTextHit(matchKind: weak.matchKind, scores: weak.scores)
        #expect(photos["label"]?.serverHits["product-self:PRD-0001"] == strongText)
        #expect(photos["crumb"]?.serverHits["product-self:PRD-0001"] == weakText)
        #expect(photos["blank"]?.serverHits.isEmpty == true)
        #expect(match.serverText(forQuery: "OAT ") == weakText)
        #expect(match.serverText(forQuery: "unrelated") == nil)
    }
}
