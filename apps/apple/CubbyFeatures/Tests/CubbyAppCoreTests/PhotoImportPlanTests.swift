import CoreGraphics
import CubbyKit
import Foundation
import Testing

@testable import CubbyPhotoServices

/// The Assign sheet's plan, driven by what the meal lookup and the food check found. No client:
/// these are the rules that decide which record a photo is written to.
@MainActor
@Suite("Photo import plan")
struct PhotoImportPlanTests {
    private func item(_ id: String, _ hour: Int?) throws -> PhotoSelectionItem {
        let image = try #require(
            CGContext(
                data: nil, width: 2, height: 2, bitsPerComponent: 8, bytesPerRow: 8,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)?.makeImage())
        let capturedAt = try hour.map { hour in
            let day = try #require(HouseholdDay.date(from: "2026-03-03"))
            return try #require(
                HouseholdDay.calendar.date(bySettingHour: hour, minute: 10, second: 0, of: day))
        }
        let file = try PhotoFile(
            url: URL(fileURLWithPath: "/unused-\(id)"), filename: "\(id).jpg", contentType: "image/jpeg",
            size: 1, width: 2, height: 2, capturedAt: capturedAt)
        return PhotoSelectionItem(file: file, preview: image, id: id)
    }

    private func meal(_ id: String, _ slot: String) -> EntityRow {
        EntityRow(
            id: id, title: "Synthetic \(slot)", subtitle: nil, imageURL: nil,
            raw: ["id": .string(id), "date": "2026-03-03", "mealType": .string(slot)])
    }

    private func manifest(
        _ items: [PhotoSelectionItem], meals: PhotoMealWindow, food: Set<String>? = nil
    ) throws -> PhotoImportManifest {
        let manifest = PhotoImportManifest(
            items: items, analysisStore: try PhotoAnalysisStore.make(inMemory: true))
        manifest.plansMeals = true
        manifest.mealWindow = meals
        for item in items where food?.contains(item.id) ?? true { manifest.foodConfidence[item.id] = 0.9 }
        manifest.placeMeals()
        return manifest
    }

    private func titles(_ manifest: PhotoImportManifest) -> [String: [String]] {
        Dictionary(uniqueKeysWithValues: manifest.planGroups.map { ($0.title, $0.photoIDs.sorted()) })
    }

    @Test func foodPhotosSplitAcrossTheirMealsAndOthersWait() throws {
        let manifest = try manifest(
            [item("lunch", 12), item("dinner", 19), item("dinner-2", 19), item("shelf", 19)],
            meals: .loaded([meal("MEL-A", "lunch"), meal("MEL-B", "dinner")]),
            food: ["lunch", "dinner", "dinner-2"])
        #expect(
            titles(manifest) == [
                "Synthetic lunch": ["lunch"], "Synthetic dinner": ["dinner", "dinner-2"],
            ])
        #expect(manifest.unplacedPhotoIDs == ["shelf"])
    }

    @Test func aFailedLookupProposesNothing() throws {
        let manifest = try manifest([item("dinner", 19)], meals: .failed)
        #expect(manifest.planGroups.isEmpty)
        #expect(manifest.unplacedPhotoIDs == ["dinner"])
    }

    @Test func oneSittingBecomesOneNewMealDatedByItsPhotos() throws {
        let manifest = try manifest([item("a", 19), item("b", 19)], meals: .loaded([]))
        let group = try #require(manifest.planGroups.first)
        #expect(manifest.planGroups.count == 1)
        #expect(group.isNew)
        #expect(group.target == .meal)
        #expect(group.newDay == "2026-03-03")
        #expect(group.photoIDs.count == 2)
    }

    @Test func aMembersPlacementSurvivesAnotherPlan() throws {
        let manifest = try manifest(
            [item("lunch", 12), item("dinner", 19)],
            meals: .loaded([meal("MEL-A", "lunch"), meal("MEL-B", "dinner")]))
        let dinner = try #require(manifest.planGroups.first { $0.title == "Synthetic dinner" })
        manifest.movePhotos(["lunch"], toGroup: dinner.id)
        manifest.placeMeals()
        #expect(titles(manifest) == ["Synthetic dinner": ["dinner", "lunch"]])

        manifest.removeFromPlan(["lunch"])
        manifest.placeMeals()
        #expect(manifest.unplacedPhotoIDs == ["lunch"])
    }

    @Test func aChosenTypeRulesOutEveryOther() throws {
        let manifest = try manifest([item("a", 19)], meals: .loaded([meal("MEL-B", "dinner")]))
        manifest.typeScopes["a"] = .type(.expense)
        #expect(manifest.allows(.expense, for: "a"))
        #expect(!manifest.allows(.meal, for: "a"))
        #expect(manifest.scopedSources == [.expense])
        manifest.placeMeals()
        #expect(manifest.planGroups.isEmpty)

        manifest.typeScopes["a"] = .any
        #expect(manifest.allows(.meal, for: "a"))
        #expect(manifest.scopedSources == nil)
    }

    @Test func saidToBeAMealWithoutLookingLikeFood() throws {
        let manifest = try manifest([item("menu", 19)], meals: .loaded([meal("MEL-B", "dinner")]), food: [])
        #expect(manifest.planGroups.isEmpty)
        manifest.typeScopes["menu"] = .type(.meal)
        manifest.placeMeals()
        #expect(titles(manifest) == ["Synthetic dinner": ["menu"]])
    }

    @Test func anUndatedPhotoNeedsADayBeforeItCanStartAMeal() throws {
        let manifest = try manifest([item("a", nil)], meals: .loaded([]))
        #expect(manifest.planGroups.isEmpty)
        #expect(!manifest.placeInNewMeal(["a"]))
        #expect(manifest.unplacedPhotoIDs == ["a"])
    }
}
