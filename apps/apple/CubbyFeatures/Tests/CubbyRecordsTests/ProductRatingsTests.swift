import CubbyAPI
import CubbyKit
import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyRecordWorkflows

private typealias RatingStub = StubURLProtocol<ProductRatingsTests>

/// Undo sends the exact inverse, and a photo never overwrites what a member typed.
@Suite("Product ratings", .timeLimit(.minutes(1)), .serialized)
@MainActor
struct ProductRatingsTests {
    private final class Sent: Sendable {
        let calls = Mutex<[(name: String, input: JSONValue)]>([])

        func inputs(_ name: String) -> [JSONValue] {
            calls.withLock { $0.filter { $0.name == name }.map(\.input) }
        }
    }

    private nonisolated static let profile: JSONValue = [
        "labels": [
            "product": "Coffee", "brand": "Roaster", "size": "Bag size", "experience": "cup",
            "experiences": "cups", "log": "Log cup",
        ],
        "fields": [["key": "harvest", "label": "Harvest", "kind": "text"]],
        "sameRank": ["name", "harvest"],
    ]

    private nonisolated static func product(_ id: String, _ attributes: JSONValue) -> JSONValue {
        [
            "id": .string(id), "name": "Alder", "brand": nil, "size": nil, "categoryId": "CAT-2222",
            "attributes": attributes, "photoUrl": nil,
        ]
    }

    private nonisolated static func experience(_ product: JSONValue) -> JSONValue {
        [
            "id": "00000000-0000-4000-8000-000000000001", "date": "2026-12-01",
            "targetId": product["id"] ?? nil, "product": product, "place": nil, "photo": nil,
            "participants": [["ledgerPartyId": "LPT-2222", "name": "Ada", "score": 8.5, "note": nil]],
            "movedFrom": nil,
        ]
    }

    private nonisolated static let original = experience(product("PRD-2222", ["roast": "light"]))
    private nonisolated static let moved = experience(product("PRD-3333", ["harvest": "2025"]))

    private func model(_ sent: Sent, change: JSONValue = nil) throws -> CategoryRatingsModel {
        RatingStub.handler.withLock {
            $0 = { request in
                let name = request.url?.lastPathComponent ?? ""
                sent.calls.withLock { $0.append((name, StubNetworking.operationInput(of: request) ?? nil)) }
                let answer: JSONValue =
                    switch name {
                    case "ranking.experiences":
                        ["ledgerPartyId": "LPT-2222", "items": [Self.original], "nextCursor": nil]
                    case "ranking.updateExperience": Self.original
                    case "entity.mutate": ["item": ["id": "PRD-2222"]]
                    default: change
                    }
                return (200, try! JSONEncoder().encode(answer))
            }
        }
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("tok"), for: "localhost:3000")
        let client = CubbyClient(
            baseURL: URL(string: "http://localhost:3000")!,
            credentials: CredentialProvider(host: "localhost:3000", store: store),
            session: RatingStub.session(parking: true))
        let scope: JSONValue = [
            "categoryId": "CAT-2222", "name": "Coffee", "emoji": nil, "profileKey": nil,
            "profile": Self.profile, "experienceCount": 1,
        ]
        return CategoryRatingsModel(scope: try scope.decoded(RatingScope.self), client: client)
    }

    @Test("Undoing a one-experience correction swaps the two products")
    func moveUndo() async throws {
        defer { RatingStub.handler.withLock { $0 = nil } }
        let sent = Sent()
        let model = try model(
            sent, change: ["status": "saved", "experiences": [Self.moved], "candidates": []])
        let experience = try Self.original.decoded(ProductExperience.self)

        guard case .saved = await model.move(experience, to: .init(productId: ProductCode("PRD-3333"))) else {
            Issue.record("The move was not saved")
            return
        }
        await model.runUndo()

        let calls = sent.inputs("ranking.moveExperiences")
        #expect(calls.map { $0["fromProductId"] } == ["PRD-2222", "PRD-3333"])
        #expect(calls.map { $0["target"]?["productId"] } == ["PRD-3333", "PRD-2222"])
        #expect(model.undo == nil)
    }

    @Test("Undoing a product correction restores every previous attribute")
    func correctionUndo() async throws {
        defer { RatingStub.handler.withLock { $0 = nil } }
        let sent = Sent()
        let model = try model(sent)
        let product = try Self.original.decoded(ProductExperience.self).product

        _ = await model.correctAll(product, attributes: ["roast": "light", "harvest": "2025"])
        await model.runUndo()

        #expect(
            sent.inputs("entity.mutate").map { $0["data"]?["attributes"] } == [
                ["roast": "light", "harvest": "2025"], ["roast": "light"],
            ])
    }

    @Test("Several matches save nothing and offer no undo")
    func chooseLeavesNoUndo() async throws {
        defer { RatingStub.handler.withLock { $0 = nil } }
        let model = try model(
            Sent(),
            change: [
                "status": "choose", "experiences": [], "candidates": [Self.product("PRD-3333", [:])],
            ])

        guard
            case .choose(let candidates) = await model.log(
                .init(target: .init(facts: .init(categoryId: "CAT-2222", name: "Alder")), idempotencyKey: "a")
            )
        else {
            Issue.record("Expected candidates")
            return
        }
        #expect(candidates.map(\.id.rawValue) == ["PRD-3333"])
        #expect(model.undo == nil)
        #expect(model.identity(try #require(candidates.first)) == ["Unknown harvest"])
    }

    @Test("A photo fills blanks and replaces its own earlier reading, never typed text")
    func photoFill() {
        var first = ProductFactsDraft()
        (first.name, first.brand, first.attributes) = ("Alder", "North", ["harvest": "2024"])
        var second = ProductFactsDraft()
        (second.name, second.attributes) = ("Birch", ["harvest": "2025"])

        var draft = ProductFactsDraft()
        draft.name = "Typed"
        draft.fill(from: first, replacing: ProductFactsDraft())
        #expect((draft.name, draft.brand, draft.attributes["harvest"]) == ("Typed", "North", "2024"))

        draft.fill(from: second, replacing: first)
        #expect((draft.name, draft.brand, draft.attributes["harvest"]) == ("Typed", "", "2025"))
        #expect(draft.normalized.attributes == ["harvest": "2025"])
    }
}
