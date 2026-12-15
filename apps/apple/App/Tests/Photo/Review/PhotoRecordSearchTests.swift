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
}
