import CubbyKit
import Testing

@testable import Cubby
@testable import CubbyAppCore
@testable import CubbyPhotoServices

/// `PhotoCategoryHit` is what `PhotoImportManifest.prepareIfNeeded`/Diagnostics (full analysis)
/// and `PhotoClassificationSweep` (classify-only) both call so a photo's categories never differ
/// depending on which path analysed it first.
@Suite("PhotoCategoryHit")
struct PhotoCategoryHitTests {
    @Test func matchedCategoriesRequiresTheConfidenceFloor() throws {
        let category = try #require(PhotoImportCatalog.categories.first { !$0.classifierLabels.isEmpty })
        let label = try #require(category.classifierLabels.first)
        let strongHit = [PhotoClassification(identifier: label, confidence: 0.9)]
        let weakHit = [PhotoClassification(identifier: label, confidence: 0.1)]
        #expect(PhotoCategoryHit.matchedCategories(for: strongHit).contains(category.key))
        #expect(!PhotoCategoryHit.matchedCategories(for: weakHit).contains(category.key))
        #expect(PhotoCategoryHit.matchedCategories(for: []).isEmpty)
    }

    @Test func topLabelsKeepsTheHighestConfidenceEntriesUpToTheLimit() {
        let classifications = (0..<8).map {
            PhotoClassification(identifier: "label-\($0)", confidence: Double($0) / 10)
        }
        let top = PhotoCategoryHit.topLabels(for: classifications, limit: 5)
        #expect(top.map(\.identifier) == ["label-7", "label-6", "label-5", "label-4", "label-3"])
    }

    @Test func storedLabelsJudgeFoodLikeTheFullList() throws {
        let broader = (0..<8).map { PhotoClassification(identifier: "label-\($0)", confidence: 0.9) }
        let meal = try #require(PhotoImportCatalog.routingPolicies[.meal]?.classifierLabels.first)
        let receipt = try #require(PhotoImportCatalog.routingPolicies[.purchase]?.classifierLabels.first)
        let plate = broader + [PhotoClassification(identifier: meal, confidence: 0.25)]
        let paper = plate + [PhotoClassification(identifier: receipt, confidence: 0.4)]
        for (full, expected) in [(plate, 0.25), (paper, nil)] {
            let stored = PhotoCategoryHit.topLabels(for: full).map {
                PhotoClassification(identifier: $0.identifier, confidence: $0.confidence)
            }
            #expect(PhotoFoodGuess.confidence(in: full) == expected)
            #expect(PhotoFoodGuess.confidence(in: stored) == expected)
        }
    }
}
