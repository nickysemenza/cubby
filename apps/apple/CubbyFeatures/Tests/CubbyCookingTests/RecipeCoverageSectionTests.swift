import CubbyAppCore
import CubbyKit
import Testing

@testable import CubbyCooking

@MainActor
@Suite("Recipe coverage section")
struct RecipeCoverageSectionTests {
    @Test func resolveModelReusesSameRecipeAndReplacesOnRecipeChange() {
        let client = AppModel.preview(signedIn: true).client

        let first = RecipeCoverageSection.resolveModel(
            current: nil, recipeID: "RCP-0001", service: client)
        #expect(first.id == "RCP-0001")
        #expect(first.slot == .recipeCostingCoverage)

        let reused = RecipeCoverageSection.resolveModel(
            current: first, recipeID: "RCP-0001", service: client)
        #expect(reused === first)

        let replaced = RecipeCoverageSection.resolveModel(
            current: first, recipeID: "RCP-0002", service: client)
        #expect(replaced !== first)
        #expect(replaced.id == "RCP-0002")
        #expect(replaced.slot == .recipeCostingCoverage)
    }
}
