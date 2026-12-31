import Foundation
import Testing

@testable import CubbyCooking

struct NutritionProgressTests {
    private struct Fixture: Decodable {
        struct Vector: Decodable {
            let label: String
            let certain: Double
            let possible: Double
            let target: Double
            let budget: Bool
            let solid: Double
            let faded: Double
            let over: Bool
        }

        struct Evidence: Decodable {
            struct Entry: Decodable {
                let lower: Double
                let upper: Double?
                let rough: Bool?
                let stale: Bool?
                let alternativesCovered: Int?
                let alternativesTotal: Int?
                let supplemented: Bool?
            }

            let label: String
            let entries: [Entry]
            let certain: Double
        }

        let cases: [Vector]
        let evidenceCases: [Evidence]
    }

    private func fixture() throws -> Fixture {
        let root = URL(filePath: #filePath).deletingLastPathComponent()
            .appending(path: "../../../../../packages/schemas/golden-vectors")
        let data = try Data(contentsOf: root.appending(path: "nutrition-progress.json"))
        return try JSONDecoder().decode(Fixture.self, from: data)
    }

    @Test func usesSharedNutritionProgressVectors() throws {
        for vector in try fixture().cases {
            let result = NutrientProgressPresentation(
                certain: vector.certain, possible: vector.possible,
                goal: vector.budget ? .budget(vector.target) : .minimum(vector.target))
            let label = Comment(rawValue: vector.label)
            #expect(result.solid == vector.solid, label)
            #expect(result.faded == vector.faded, label)
            #expect(result.over == vector.over, label)
        }
    }

    @Test func usesSharedFoodEvidenceVectors() throws {
        for vector in try fixture().evidenceCases {
            let supported = vector.entries.reduce(0.0) { sum, entry in
                let amount = MeasuredAmount(
                    MeasuredBounds(
                        lower: entry.lower, upper: entry.upper,
                        supplementFdcIds: entry.supplemented == true ? [1] : []),
                    covered: entry.alternativesCovered, alternatives: entry.alternativesTotal)
                return sum
                    + (amount.certainLower(rough: entry.rough ?? false, stale: entry.stale ?? false) ?? 0)
            }
            #expect(supported == vector.certain, Comment(rawValue: vector.label))
        }
    }
}
