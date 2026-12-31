import CubbyKit
import Foundation
import Testing

@testable import CubbyPhotoServices

@Suite("Photo meal shelf")
struct PhotoMealShelfTests {
    private static let calendar: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "America/Los_Angeles")!
        return calendar
    }()

    private static func photo(
        _ id: String, day: Int, hour: Int, minute: Int = 0, confidence: Double = 0.9
    ) -> PhotoMealShelf.Photo {
        let date = calendar.date(
            from: DateComponents(year: 2025, month: 10, day: day, hour: hour, minute: minute))
        return .init(
            item: .init(id: id, modificationStamp: 0, creationDate: date), foodConfidence: confidence)
    }

    private static func meal(_ id: String, day: Int, slot: String, hasPhotos: Bool = false)
        -> PhotoMealShelf.Meal
    {
        .init(id: id, title: id, day: "2025-10-\(day)", slot: slot, hasPhotos: hasPhotos)
    }

    private func cards(_ photos: [PhotoMealShelf.Photo], _ meals: [PhotoMealShelf.Meal]) -> [PhotoMealCard] {
        PhotoMealShelf.cards(photos: photos, meals: meals, calendar: Self.calendar)
    }

    @Test func photosOfOneMealShareACardAndRecordedMealsComeFirst() {
        let result = cards(
            [
                Self.photo("late", day: 12, hour: 19, minute: 20), Self.photo("early", day: 12, hour: 19),
                Self.photo("lunch", day: 14, hour: 12, minute: 30),
            ], [Self.meal("Soup", day: 12, slot: "dinner")])
        #expect(result.map(\.title) == ["Soup", "New lunch"])
        #expect(result.map { $0.photos.map(\.id) } == [["early", "late"], ["lunch"]])
    }

    /// Another shot of a photographed meal is neither missing nor a new meal.
    @Test func aMealThatAlreadyHasAPhotoIsLeftAlone() {
        #expect(
            cards(
                [Self.photo("p", day: 12, hour: 19)],
                [Self.meal("Soup", day: 12, slot: "dinner", hasPhotos: true)]
            ).isEmpty)
    }

    @Test func aDoubtfulFoodPhotoJoinsAMealButNeverStartsOne() {
        let doubtful = Self.photo("p", day: 12, hour: 19, confidence: 0.22)
        #expect(cards([doubtful], []).isEmpty)
        #expect(cards([doubtful], [Self.meal("Soup", day: 12, slot: "dinner")]).map(\.title) == ["Soup"])
    }
}
