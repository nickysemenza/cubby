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
    private nonisolated final class Sent: Sendable {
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

    private nonisolated static func target(_ id: String) -> JSONValue {
        [
            "id": .string(id), "label": .string(id), "subtitle": nil, "date": "2026-12-01",
            "entityRef": .string(id), "entityKind": "product", "placeName": nil, "photoUrl": nil,
            "setType": nil, "seedRating": nil,
        ]
    }

    /// The matchup offered after `round` votes, each a new pair.
    private nonisolated static func matchup(_ round: Int) -> JSONValue {
        [
            "scope": "products", "ledgerPartyId": "LPT-2222", "revision": "r",
            "stats": [
                "totalItems": 3, "totalComparisons": .number(Double(round)), "activeComparisons": 0,
                "skips": .number(Double(round)), "uncomparedCount": 3, "minComparisons": 0,
                "medianComparisons": 0, "targetComparisonsPerItem": 6, "coverageRatio": 0,
            ],
            "match": [
                "pairKey": .string("pair-\(round)"), "targetA": target("PRD-2222"),
                "targetB": target("PRD-3333"), "isRecheck": false, "reason": "near-equal",
                "aScore": nil, "bScore": nil,
            ],
        ]
    }

    private nonisolated static func comparison(_ id: String) -> JSONValue {
        [
            "id": .string(id), "scope": "products", "ledgerPartyId": "LPT-2222",
            "targetAId": "PRD-2222", "targetBId": "PRD-3333", "outcome": "skip", "isRecheck": false,
            "idempotencyKey": .string(id), "createdAt": "2026-12-01T12:00:00.000Z", "voidedAt": nil,
        ]
    }

    private func model(
        _ sent: Sent, change: JSONValue = nil, categories: [String] = ["CAT-2222"],
        undoFailure: (status: Int, body: JSONValue)? = nil
    ) throws -> CategoryRatingsModel {
        RatingStub.handler.withLock {
            $0 = { request in
                let name = request.url?.lastPathComponent ?? ""
                sent.calls.withLock { $0.append((name, StubNetworking.operationInput(of: request) ?? nil)) }
                // The first undo fails; the next one is answered.
                if let undoFailure, name == "ranking.undoComparison", sent.inputs(name).count == 1 {
                    return (undoFailure.status, try! JSONEncoder().encode(undoFailure.body))
                }
                let answer: JSONValue =
                    switch name {
                    case "ranking.experiences":
                        ["ledgerPartyId": "LPT-2222", "items": [Self.original], "nextCursor": nil]
                    case "ranking.updateExperience": Self.original
                    case "entity.mutate": ["item": ["id": "PRD-2222"]]
                    case "ranking.nextMatch":
                        Self.matchup(sent.inputs("ranking.recordComparison").count)
                    case "ranking.recordComparison":
                        Self.comparison("vote-\(sent.inputs(name).count)")
                    case "ranking.undoComparison":
                        // Newest first, as the server finds them.
                        Self.comparison(
                            "vote-\(sent.inputs("ranking.recordComparison").count + 1 - sent.inputs(name).count)"
                        )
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
            "categoryId": "CAT-2222", "name": "Coffee", "emoji": nil,
            "assignableCategories": .array(
                categories.map { ["categoryId": .string($0), "name": .string($0), "emoji": nil] }),
            "defaultCategoryId": categories.count == 1 ? .string(categories[0]) : nil,
            "profileKey": nil, "profile": Self.profile, "experienceCount": 1,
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

    @Test("Undoing two skips in a row offers both pairs again")
    func undoSkips() async throws {
        defer { RatingStub.handler.withLock { $0 = nil } }
        let sent = Sent()
        let model = try model(sent)
        await model.loadMatch()
        await model.vote(.skip)
        await model.vote(.skip)
        #expect(sent.inputs("ranking.nextMatch").last?["excludePairKeys"] == ["pair-0", "pair-1"])

        await model.undoVote()
        #expect(sent.inputs("ranking.nextMatch").last?["excludePairKeys"] == ["pair-0"])
        await model.undoVote()
        #expect(!model.hasSkips)
        // Only the vote just cast is named; the server finds the one before it.
        #expect(sent.inputs("ranking.undoComparison").map { $0["comparisonId"] } == ["vote-2", nil])
    }

    /// Failure: a vote voided or uncounted elsewhere stayed pinned, so every later Undo failed too.
    @Test(
        "A refused vote is dropped for the next Undo; any other failure retries it",
        arguments: [
            (400, "BAD_REQUEST", "INVALID_INPUT", false),
            (400, "BAD_REQUEST", "CONSTRAINT_VIOLATION", false),
            (503, "SERVICE_UNAVAILABLE", "DATABASE_WRITE_BUSY", true),
            (500, "INTERNAL_SERVER_ERROR", nil, true),
            (403, "FORBIDDEN", "HOUSEHOLD_MEMBER_REQUIRED", true),
        ] as [(Int, String, String?, Bool)])
    func undoRefused(status: Int, code: String, reason: String?, retries: Bool) async throws {
        defer { RatingStub.handler.withLock { $0 = nil } }
        let sent = Sent()
        let model = try model(
            sent,
            undoFailure: (
                status,
                [
                    "code": .string(code), "message": "Synthetic refusal",
                    "reason": reason.map(JSONValue.string) ?? nil,
                ]
            ))
        await model.loadMatch()
        await model.vote(.a)

        await model.undoVote()
        // One tap sends one undo: the member sees why, and decides on the next.
        #expect(sent.inputs("ranking.undoComparison").map { $0["comparisonId"] } == ["vote-1"])
        #expect(model.actionError?.contains("Synthetic refusal") == true)
        #expect(model.canUndoVote)

        await model.undoVote()
        #expect(
            sent.inputs("ranking.undoComparison").map { $0["comparisonId"] }
                == ["vote-1", retries ? "vote-1" : nil])
        #expect(model.actionError == nil)
    }

    @Test("A new product goes in the ranking's one category, or waits for a choice")
    func filing() throws {
        defer { RatingStub.handler.withLock { $0 = nil } }
        let known = try Self.original.decoded(ProductExperience.self).product
        #expect(try model(Sent(), categories: ["CAT-4444"]).scope.filing(for: nil) == "CAT-4444")
        let several = try model(Sent(), categories: ["CAT-2222", "CAT-4444"]).scope
        #expect(several.filing(for: nil) == nil)
        #expect(several.filing(for: known) == "CAT-2222")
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
                "status": "choose", "experiences": [],
                "candidates": [Self.product("PRD-3333", [:]), Self.product("PRD-4444", [:])],
            ])

        guard
            case .choose(let candidates) = await model.log(
                .init(target: .init(facts: .init(categoryId: "CAT-2222", name: "Alder")), idempotencyKey: "a")
            )
        else {
            Issue.record("Expected candidates")
            return
        }
        #expect(candidates.map(\.id.rawValue) == ["PRD-3333", "PRD-4444"])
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
