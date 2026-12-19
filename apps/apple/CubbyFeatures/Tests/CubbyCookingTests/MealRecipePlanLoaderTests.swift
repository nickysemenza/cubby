import CubbyKit
import Dispatch
import Foundation
import Synchronization
import Testing

@testable import CubbyCooking

private nonisolated final class MealTestGate: Sendable {
    private struct Parked {
        let id: Int
        let continuation: CheckedContinuation<Void, any Error>
    }
    private struct Watcher {
        let id: Int
        let count: Int
        let continuation: CheckedContinuation<Void, Never>
    }
    private struct State {
        var isOpen = false
        var arrived = 0
        var nextID = 0
        var parked: [Parked] = []
        var watchers: [Watcher] = []

        mutating func arrive() -> [CheckedContinuation<Void, Never>] {
            arrived += 1
            let ready = watchers.filter { $0.count <= arrived }.map(\.continuation)
            watchers.removeAll { $0.count <= arrived }
            return ready
        }
    }

    private let state = Mutex(State())

    func hold() async {
        let id = state.withLock { state -> Int in
            state.nextID += 1
            return state.nextID
        }
        try? await withCheckedThrowingContinuation {
            (continuation: CheckedContinuation<Void, any Error>) in
            let (ready, immediate) = state.withLock {
                state -> ([CheckedContinuation<Void, Never>], Bool) in
                let ready = state.arrive()
                if state.isOpen { return (ready, true) }
                state.parked.append(Parked(id: id, continuation: continuation))
                return (ready, false)
            }
            for watcher in ready { watcher.resume() }
            if immediate { continuation.resume() }
        }
    }

    func holdBlocking() {
        let semaphore = DispatchSemaphore(value: 0)
        Task {
            await hold()
            semaphore.signal()
        }
        semaphore.wait()
    }

    func arrivals(_ count: Int) async {
        let id = state.withLock { state -> Int in
            state.nextID += 1
            return state.nextID
        }
        await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                let reached = state.withLock { state in
                    guard state.arrived < count, !Task.isCancelled else { return true }
                    state.watchers.append(Watcher(id: id, count: count, continuation: continuation))
                    return false
                }
                if reached { continuation.resume() }
            }
        } onCancel: {
            let watcher = state.withLock { state in
                state.watchers.firstIndex { $0.id == id }.map { state.watchers.remove(at: $0) }
            }
            watcher?.continuation.resume()
        }
    }

    func open() {
        let released = state.withLock { state in
            state.isOpen = true
            defer { state.parked = [] }
            return state.parked
        }
        for parked in released { parked.continuation.resume() }
    }
}

private nonisolated final class MealRecipeStubProtocol: URLProtocol, @unchecked Sendable {
    typealias Handler = @Sendable (URLRequest) -> (Int, Data)

    static let handler = Mutex<Handler?>(nil)

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.handler.withLock({ $0 }) else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        let target = self
        DispatchQueue.global().async {
            let (status, payload) = handler(target.request)
            let wrapped = Self.wrapOperation(status: status, payload: payload)
            let response = HTTPURLResponse(
                url: target.request.url!, statusCode: status, httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json"]
            )!
            target.client?.urlProtocol(target, didReceive: response, cacheStoragePolicy: .notAllowed)
            target.client?.urlProtocol(target, didLoad: wrapped)
            target.client?.urlProtocolDidFinishLoading(target)
        }
    }

    override func stopLoading() {}

    static func session() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [self]
        return URLSession(configuration: configuration)
    }

    static func operationInput(_ request: URLRequest) -> JSONValue? {
        let data: Data?
        if let body = request.httpBody {
            data = body
        } else if let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var buffer = [UInt8](repeating: 0, count: 4096)
            var collected = Data()
            while true {
                let count = stream.read(&buffer, maxLength: buffer.count)
                if count <= 0 { break }
                collected.append(contentsOf: buffer.prefix(count))
            }
            data = collected
        } else {
            data = nil
        }
        guard let data, let envelope = try? JSONDecoder().decode(JSONValue.self, from: data) else {
            return nil
        }
        return envelope["input"]
    }

    private static func wrapOperation(status: Int, payload: Data) -> Data {
        guard (200..<300).contains(status),
            let object = try? JSONSerialization.jsonObject(with: payload, options: [.fragmentsAllowed])
        else { return payload }
        return
            (try? JSONSerialization.data(
                withJSONObject: ["ok": true, "data": object], options: [.fragmentsAllowed])) ?? payload
    }
}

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
            session: MealRecipeStubProtocol.session())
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
        defer { MealRecipeStubProtocol.handler.withLock { $0 = nil } }

        let ids = ["RCP-2001", "RCP-2002", "RCP-2003", "RCP-2004"]
        let ingredientsByID: [String: String] = [
            "RCP-2001": "Oats",
            "RCP-2002": "Lentils",
            "RCP-2003": "Carrots",
            "RCP-2004": "Broth",
        ]
        let gate = MealTestGate()

        MealRecipeStubProtocol.handler.withLock { handler in
            handler = { request in
                let shortcode =
                    MealRecipeStubProtocol.operationInput(request)?["shortcode"]?.stringValue ?? ""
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
        let gates: [String: MealTestGate] = [
            "RCP-A": MealTestGate(),
            "RCP-B": MealTestGate(),
            "RCP-C": MealTestGate(),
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
        let firstWave = MealTestGate()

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
