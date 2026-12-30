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

        let cases: [Vector]
    }

    @Test func usesSharedNutritionProgressVectors() throws {
        let root = URL(filePath: #filePath).deletingLastPathComponent()
            .appending(path: "../../../../../packages/schemas/golden-vectors")
        let data = try Data(contentsOf: root.appending(path: "nutrition-progress.json"))
        for vector in try JSONDecoder().decode(Fixture.self, from: data).cases {
            let result = NutrientProgressPresentation(
                certain: vector.certain, possible: vector.possible,
                goal: vector.budget ? .budget(vector.target) : .minimum(vector.target))
            let label = Comment(rawValue: vector.label)
            #expect(result.solid == vector.solid, label)
            #expect(result.faded == vector.faded, label)
            #expect(result.over == vector.over, label)
        }
    }
}
