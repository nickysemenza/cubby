import CoreLocation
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
        PhotoMealShelf.cards(photos: photos, meals: meals)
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

    @Test func unresolvedLocatedPhotoWaitsAndNearbyCameraBorrowsItsZone() async throws {
        let date = try #require(ISO8601DateFormatter().date(from: "2026-04-06T18:00:00Z"))
        let milan = try #require(TimeZone(identifier: "Europe/Rome"))
        let readings = [
            Self.reading("located", at: date, latitude: 45.46),
            Self.reading("camera", at: date.addingTimeInterval(60)),
            Self.reading("farther", at: date.addingTimeInterval(13 * 60 * 60)),
        ]
        let captures = readings.map(\.capture)
        let labels = Dictionary(uniqueKeysWithValues: readings.map { ($0.item.id, [Self.food(0.9)]) })
        let matched = PhotoMatchMembership(
            candidates: Dictionary(uniqueKeysWithValues: readings.map { ($0.item.id, []) }))
        let resolver = PhotoTimeZoneResolver { _ in milan }
        let waiting = await PhotoMealShelfModel.prepare(
            readings, labels: labels, membership: matched, excluding: [], cachedZones: resolver.cachedZones())
        #expect(waiting.food.map { $0.item.id } == ["camera", "farther"])
        #expect(waiting.pending.count == 1)
        let offline = PhotoTimeZoneResolver { _ in nil }
        let fallback = await offline.resolve(captures)
        #expect(fallback["located"] == HouseholdDay.timeZone)
        #expect(await offline.cachedZones().isEmpty)

        let zones = await resolver.resolve(captures)
        #expect(zones["camera"] == milan)
        #expect(zones["farther"] == HouseholdDay.timeZone)
        let ready = await PhotoMealShelfModel.prepare(
            readings, labels: labels, membership: matched, excluding: [], cachedZones: resolver.cachedZones())
        let card = try #require(
            PhotoMealShelf.cards(photos: ready.food, meals: []).first {
                $0.photos.contains { $0.id == "located" }
            })
        #expect(card.timeZone == milan)
        #expect(card.day == "2026-04-06")
        #expect(card.slot == "dinner")
        #expect(card.photos.map(\.id) == ["located", "camera"])
    }

    @Test func detailUsesTheWinningSittingAndTheShelfEligibilityChecks() throws {
        let first = try #require(ISO8601DateFormatter().date(from: "2026-10-31T22:05:00Z"))
        let zone = try #require(TimeZone(identifier: "UTC"))
        let readings = [
            Self.reading("early", at: first.addingTimeInterval(-150 * 60), latitude: 45),
            Self.reading("first", at: first, latitude: 45),
            Self.reading("camera", at: first.addingTimeInterval(10 * 60)),
            Self.reading("away", at: first.addingTimeInterval(15 * 60), latitude: 45.036),
            Self.reading("screenshot", at: first.addingTimeInterval(80 * 60), isScreenshot: true),
            Self.reading("unchecked", at: first.addingTimeInterval(90 * 60)),
            Self.reading("inCubby", at: first.addingTimeInterval(100 * 60)),
            Self.reading("doubtful", at: first.addingTimeInterval(-175 * 60)),
            Self.reading("other", at: first.addingTimeInterval(70 * 60)),
            Self.reading("notFood", at: first.addingTimeInterval(120 * 60)),
            Self.reading("late", at: first.addingTimeInterval(125 * 60), latitude: 45.0004),
        ]
        let found = DedupCandidate(
            id: ImageCode("fixture"), basis: .content, confidence: .strong, distance: 0)
        let membership = PhotoMatchMembership(
            candidates: Dictionary(
                uniqueKeysWithValues: readings.map {
                    ($0.item.id, $0.item.id == "inCubby" ? [found] : [])
                }))
        let evidence = Dictionary(
            uniqueKeysWithValues: readings.map { reading in
                let id = reading.item.id
                let labels: [PhotoLabelScore]? =
                    switch id {
                    case "unchecked": nil
                    case "notFood": [.init(identifier: "sky", confidence: 0.99)]
                    case "away": [Self.food(0.99)]
                    case "doubtful": [Self.food(0.22)]
                    default: [Self.food(0.85)]
                    }
                return (
                    id,
                    PhotoMealShelf.Evidence(
                        reading: reading, labels: labels, membership: membership, handedOff: [],
                        timeZone: id == "doubtful" ? TimeZone(identifier: "America/Los_Angeles") : zone)
                )
            })
        let result = PhotoMealShelf.assess(
            photos: evidence.values.compactMap(\.photo),
            meals: [.init(id: "meal", title: "Soup", day: "2026-10-31", slot: "dinner", hasPhotos: false)])
        let card = try #require(result.cards.first)
        #expect(result.cards.count == 2)
        let detail = PhotoMealDetail.build(for: card, evidence: evidence, assessment: result)
        #expect(detail.picked.map(\.id) == ["first", "camera", "late"])
        #expect(
            detail.picked.map(\.reason) == [.picked(meters: 22), .picked(meters: nil), .picked(meters: 22)])
        #expect(detail.picked.first?.food == 0.85)
        #expect(detail.picked.first?.labels == [Self.food(0.85)])
        let reasons = Dictionary(uniqueKeysWithValues: detail.leftOut.map { ($0.id, $0.reason) })
        #expect(reasons["early"] == .apart(minutes: -150))
        if case .elsewhere(let meters) = reasons["away"] {
            #expect((3900...4100).contains(meters))
        } else {
            Issue.record("Expected the distant photo to be elsewhere")
        }
        #expect(reasons["screenshot"] == .screenshot)
        #expect(reasons["unchecked"] == .unchecked)
        #expect(reasons["inCubby"] == .inCubby)
        #expect(reasons["notFood"] == .notFood)
        #expect(reasons["doubtful"] == .doubtful)
        #expect(reasons["other"] == .otherMeal(title: "New snack"))
        #expect(result.placements["away"] == .apart(mealID: "meal"))
    }

    @Test func reviewOnlyDraftCandidatesStayEligibleForMealShelf() throws {
        let date = try #require(ISO8601DateFormatter().date(from: "2026-10-31T19:00:00Z"))
        let zone = try #require(TimeZone(identifier: "UTC"))
        let draftCandidate = DedupCandidate(
            id: ImageCode("draft:sibling"), basis: .content, confidence: .strong, distance: 0)
        let storedCandidate = DedupCandidate(
            id: ImageCode("IMG-STORED"), basis: .content, confidence: .strong, distance: 0)
        let membership = PhotoMatchMembership(
            candidates: [
                "draftOnly": [draftCandidate],
                "stored": [storedCandidate],
            ])

        let draftEvidence = PhotoMealShelf.Evidence(
            reading: Self.reading("draftOnly", at: date), labels: [Self.food(0.9)],
            membership: membership, handedOff: [], timeZone: zone)
        #expect(draftEvidence.excluded == nil)
        #expect(draftEvidence.photo != nil)

        let storedEvidence = PhotoMealShelf.Evidence(
            reading: Self.reading("stored", at: date), labels: [Self.food(0.9)],
            membership: membership, handedOff: [], timeZone: zone)
        #expect(storedEvidence.excluded == .inCubby)
        #expect(storedEvidence.photo == nil)
    }

    @Test func strongStoredImageIDSkipsDraftCandidates() {
        let draft = DedupCandidate(
            id: ImageCode("draft:sibling"), basis: .content, confidence: .strong, distance: 0)
        let stored = DedupCandidate(
            id: ImageCode("IMG-REAL"), basis: .content, confidence: .strong, distance: 0)
        let membership = PhotoMatchMembership(
            candidates: [
                "mixed": [draft, stored],
                "draftOnly": [draft],
            ])

        #expect(
            PhotoMealShelfModel.strongStoredImageID(for: "mixed", in: membership) == ImageCode("IMG-REAL"))
        #expect(PhotoMealShelfModel.strongStoredImageID(for: "draftOnly", in: membership) == nil)
    }

    private static func reading(
        _ id: String, at date: Date, latitude: Double? = nil, isScreenshot: Bool = false
    ) -> PhotoMealShelf.Reading {
        .init(
            item: .init(id: id, modificationStamp: 0, creationDate: date),
            capture: .init(
                id: id, date: date, location: latitude.map { CLLocation(latitude: $0, longitude: 9.18) }),
            isScreenshot: isScreenshot)
    }

    private static func food(_ confidence: Double) -> PhotoLabelScore {
        .init(identifier: "food", confidence: confidence)
    }
}
