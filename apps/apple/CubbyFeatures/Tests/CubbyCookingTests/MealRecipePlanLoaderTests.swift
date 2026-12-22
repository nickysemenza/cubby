import CubbyKit
import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyCooking

private typealias MealRecipeStub = StubURLProtocol<MealRecipePlanLoaderTests>

@Suite("MealRecipePlanLoader", .timeLimit(.minutes(1)), .serialized)
@MainActor
struct MealRecipePlanLoaderTests {
    private func makeClient() throws -> CubbyClient {
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("tok"), for: "localhost:3000")
        let credentials = CredentialProvider(host: "localhost:3000", store: store)
        return CubbyClient(
            baseURL: URL(string: "http://localhost:3000")!,
            credentials: credentials,
            session: MealRecipeStub.session(parking: true))
    }

    private nonisolated static func recipePayload(id: String, name: String, ingredient: String) -> Data {
        Data(
            """
            {
              "id":"\(id)",
              "name":"\(name)",
              "sections":[
                {
                  "name":"Main",
                  "ingredients":[
                    {
                      "ingredient":{"name":"\(ingredient)"},
                      "amounts":[{"value":2,"unit":"cup"}]
                    }
                  ],
                  "instructions":[{"instruction":"Combine and serve."}]
                }
              ]
            }
            """.utf8)
    }

    @Test func missingRecipeIDsDeduplicatesInDeclarationOrder() throws {
        let existingPlan = try #require(
            RecipeCookPlan(
                recipe: [
                    "name": "Existing",
                    "sections": [],
                ]))
        let recipes: [MealSummaryFacts.Recipe] = [
            .init(
                id: "mr-1", recipeID: "RCP-1001", name: "Soup", scale: 1,
                cost: MeasuredAmount(json: nil), calories: MeasuredAmount(json: nil)),
            .init(
                id: "mr-2", recipeID: "RCP-1002", name: "Bread", scale: 1,
                cost: MeasuredAmount(json: nil), calories: MeasuredAmount(json: nil)),
            .init(
                id: "mr-3", recipeID: "RCP-1001", name: "Soup", scale: 2,
                cost: MeasuredAmount(json: nil), calories: MeasuredAmount(json: nil)),
            .init(
                id: "mr-4", recipeID: "RCP-1003", name: "Salad", scale: 1,
                cost: MeasuredAmount(json: nil), calories: MeasuredAmount(json: nil)),
        ]

        let missing = MealRecipePlanLoader.missingRecipeIDs(
            recipes: recipes, existing: ["RCP-1002": existingPlan])
        #expect(missing == ["RCP-1001", "RCP-1003"])
    }

    @Test func loadsRecipePlansConcurrentlyOverClientWhilePreservingDeterministicOrder()
        async throws
    {
        defer { MealRecipeStub.handler.withLock { $0 = nil } }

        let ids = ["RCP-2001", "RCP-2002", "RCP-2003", "RCP-2004"]
        let ingredientsByID: [String: String] = [
            "RCP-2001": "Oats",
            "RCP-2002": "Lentils",
            "RCP-2003": "Carrots",
            "RCP-2004": "Broth",
        ]
        let gate = Gate()

        MealRecipeStub.handler.withLock { handler in
            handler = { request in
                let shortcode =
                    StubNetworking.operationInput(of: request)?["shortcode"]?.stringValue ?? ""
                gate.holdBlocking()
                let ingredient = ingredientsByID[shortcode] ?? "Salt"
                return (
                    200,
                    Self.recipePayload(
                        id: shortcode, name: "Recipe \(shortcode)", ingredient: ingredient)
                )
            }
        }

        let client = try makeClient()
        let loadTask = Task {
            try await MealRecipePlanLoader.load(ids: ids, client: client)
        }

        // All 4 recipe detail RPCs must arrive simultaneously before any completes.
        await gate.arrivals(ids.count)
        gate.open()
        let loaded = try await loadTask.value

        #expect(loaded.map(\.id) == ids)
        #expect(
            loaded.map { $0.plan.sections.first?.ingredients.first?.name } == [
                "Oats", "Lentils", "Carrots", "Broth",
            ])

        // Matrix row generation matches the deterministic recipe order.
        let plans = Dictionary(uniqueKeysWithValues: loaded)
        let factsRecipes = ids.enumerated().map { index, id in
            MealSummaryFacts.Recipe(
                id: "mr-\(index)", recipeID: id, name: "Recipe \(id)", scale: 1,
                cost: MeasuredAmount(json: nil), calories: MeasuredAmount(json: nil))
        }
        let rows = MealMatrixRow.rows(recipes: factsRecipes, plans: plans)
        #expect(rows.map(\.name) == ["Oats", "Lentils", "Carrots", "Broth"])
    }

    @Test func preservesDeterministicOrderEvenWhenResponsesCompleteOutOfOrder() async throws {
        let ids = ["RCP-A", "RCP-B", "RCP-C"]
        let gates: [String: Gate] = [
            "RCP-A": Gate(),
            "RCP-B": Gate(),
            "RCP-C": Gate(),
        ]

        let loadTask = Task {
            try await MealRecipePlanLoader.load(ids: ids) { id in
                await gates[id]?.hold()
                return RecipeCookPlan(recipe: ["name": .string(id), "sections": []])
            }
        }

        // Wait until all 3 tasks are concurrently in flight, then release in reverse order.
        for id in ids {
            await gates[id]?.arrivals(1)
        }
        gates["RCP-C"]?.open()
        gates["RCP-B"]?.open()
        gates["RCP-A"]?.open()

        let loaded = try await loadTask.value
        #expect(loaded.map(\.id) == ids)
        #expect(loaded.map(\.plan.title) == ids)
    }

    @Test func boundsMaximumInFlightConcurrency() async throws {
        let ids = ["RCP-1", "RCP-2", "RCP-3", "RCP-4", "RCP-5"]
        let inFlight = Mutex(0)
        let peak = Mutex(0)
        let firstWave = Gate()

        let loadTask = Task {
            try await MealRecipePlanLoader.load(ids: ids, maxConcurrent: 2) { id in
                let current = inFlight.withLock { count -> Int in
                    count += 1
                    return count
                }
                peak.withLock { $0 = max($0, current) }
                await firstWave.hold()
                inFlight.withLock { $0 -= 1 }
                return RecipeCookPlan(recipe: ["name": .string(id), "sections": []])
            }
        }

        await firstWave.arrivals(2)
        #expect(peak.withLock { $0 } == 2)
        firstWave.open()

        let loaded = try await loadTask.value
        #expect(loaded.map(\.id) == ids)
        #expect(peak.withLock { $0 } <= 2)
    }
}
