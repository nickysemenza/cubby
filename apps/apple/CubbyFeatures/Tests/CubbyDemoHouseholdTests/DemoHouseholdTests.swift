import CoreLocation
import CubbyKit
import Foundation
import Testing

@testable import CubbyPhotoServices

@Suite("Demo household")
struct DemoHouseholdTests {
    private struct Story: Decodable {
        struct Photo: Decodable {
            struct Coordinate: Decodable {
                let latitude: Double
                let longitude: Double
            }

            let file: String
            let capturedAt: Date
            let offset: String
            let gps: Coordinate?
            let labels: [PhotoLabelScore]
            let screenshot: Bool

            func evidence() throws -> PhotoMealShelf.Evidence {
                let parts = offset.dropFirst().split(separator: ":")
                let hours = try #require(Int(parts[0]))
                let minutes = try #require(Int(parts[1]))
                let direction = offset.hasPrefix("-") ? -1 : 1
                let zone = try #require(TimeZone(secondsFromGMT: direction * (hours * 3600 + minutes * 60)))
                let location = gps.map { CLLocation(latitude: $0.latitude, longitude: $0.longitude) }
                return .init(
                    reading: .init(
                        item: .init(id: file, modificationStamp: 0, creationDate: capturedAt),
                        capture: .init(id: file, date: capturedAt, location: location),
                        isScreenshot: screenshot),
                    labels: labels, membership: .init(candidates: [file: []]), handedOff: [],
                    timeZone: zone)
            }
        }

        struct Meal: Decodable {
            struct Answer: Decodable {
                let picked: [String]
                let leftOut: [Excluded]
            }

            struct Excluded: Decodable {
                enum Kind: String, Decodable {
                    case elsewhere, apart, otherMeal, doubtful, notFood, screenshot, inCubby, unchecked
                }

                let file: String
                let kind: Kind
                let meters: Int?
                let minutes: Int?
                let title: String?

                func reason() throws -> PhotoMealDetail.Reason {
                    switch kind {
                    case .elsewhere: .elsewhere(meters: try #require(meters))
                    case .apart: .apart(minutes: try #require(minutes))
                    case .otherMeal: .otherMeal(title: try #require(title))
                    case .doubtful: .doubtful
                    case .notFood: .notFood
                    case .screenshot: .screenshot
                    case .inCubby: .inCubby
                    case .unchecked: .unchecked
                    }
                }
            }

            let id: String
            let name: String
            let day: String
            let slot: String
            let expected: Answer
        }

        let photos: [Photo]
        let meals: [Meal]
    }

    @Test func shelfAndDetailMatchStory() throws {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appending(path: "fixtures/demo-household/story.json")
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        let story = try decoder.decode(Story.self, from: Data(contentsOf: url))
        let readings = try story.photos.map { try $0.evidence() }
        let evidence = Dictionary(uniqueKeysWithValues: readings.map { ($0.reading.item.id, $0) })
        let assessment = PhotoMealShelf.assess(
            photos: readings.compactMap(\.photo),
            meals: story.meals.map {
                .init(id: $0.id, title: $0.name, day: $0.day, slot: $0.slot, hasPhotos: false)
            })
        #expect(Set(assessment.cards.map(\.id)) == Set(story.meals.map(\.id)))
        for meal in story.meals {
            let card = try #require(assessment.cards.first { $0.id == meal.id })
            let detail = PhotoMealDetail.build(for: card, evidence: evidence, assessment: assessment)
            #expect(card.day == meal.day)
            #expect(card.slot == meal.slot)
            #expect(detail.picked.map(\.id) == meal.expected.picked, "Picked for \(meal.name)")
            #expect(
                detail.leftOut.map(\.id) == meal.expected.leftOut.map(\.file), "Left out for \(meal.name)")
            let expected = try meal.expected.leftOut.map { try $0.reason() }
            #expect(detail.leftOut.map(\.reason) == expected, "Reasons for \(meal.name)")
        }
    }
}
